import { readFileSync } from 'node:fs';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, type TrialEligibilityClosedReason } from '@prisma/client';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service';
import { newUuidV7Bin, uuidToBin } from '../common/utils/uuid.util';
import { stateOf } from '../entitlement/entitlement-rules';
import { trialFactsOf } from './trial/trial-rules';
import { TrialEndRoll } from './trial/trial-end-roll';
import { CTX as TB_CTX, makeTrialBillingWorld } from './__testing__/trial-billing-world';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';

/**
 * Approval, refusal and a corrected period (0075), against a subscription
 * that behaves like the row — including the optimistic `version` check that
 * turns two administrators into one winner and one refusal.
 *
 * And the renewal (D154 a, refined after review on 2026-10-09): the moment the
 * next paid period begins. An approval, a grant, or an extension or correction
 * of a business whose period has ENDED rolls at once — the downgrades scheduled
 * for it applied, the old period closed, the next opened at the new size. An
 * extension of a period still RUNNING only moves the end: the roll is due at the
 * old end (billing/renewal.ts applies it then), so a shop never loses an
 * activity it paid for before its month is over; a correction while running
 * re-dates the running period and renews nothing.
 */

const COMPANY = '018f0000-0000-7000-8000-00000000c001';
const ADMIN = { id: newUuidV7Bin(), email: 'ops@example.test', name: 'Ops' };
const CTX = { admin: ADMIN, ip: '127.0.0.1' };
const DAY = 24 * 60 * 60 * 1000;
const SERVICE = readFileSync('src/platform/subscription-lifecycle.service.ts', 'utf8');

type Status = 'pending_activation' | 'activated' | 'suspended' | 'cancelled' | 'rejected';

/** The body a client receives for this exception: the global filter, run as the application runs it. */
function answered(exception: unknown): Record<string, unknown> {
  let body: Record<string, unknown> = {};
  const response = { status: () => response, json: (b: Record<string, unknown>) => ((body = b), response) };
  const host = { switchToHttp: () => ({ getResponse: () => response, getRequest: () => ({ url: '/api/v1/platform/businesses/x/approve' }) }) };
  const quiet = { error: () => undefined, warn: () => undefined };
  new AllExceptionsFilter(quiet as never, { getId: () => 'req-1', get: () => 'req-1' } as never).catch(exception, host as never);
  return body;
}

interface BranchRow {
  id: Buffer;
  name: string;
  activity: 'electronics' | 'money_agent' | 'both';
  activityNext: 'electronics' | 'money_agent' | 'both' | null;
  activityChangedAt: Date | null;
}

/** The free trial's rows (0095), as the fence reads and closes them, and the clock it reads them by. */
interface TrialWorld {
  eligibility?: { closedAt: Date | null; closedReason: TrialEligibilityClosedReason | null } | null;
  claim?: { claimedAt: Date; startedAt: Date; endsAt: Date } | null;
  now?: Date;
  /** Never billed at all: a pending business suspended during its trial and reinstated is `activated` with no period. */
  unbilled?: boolean;
}

function makeWorld(status: Status, over: Record<string, unknown> = {}, branches: BranchRow[] = [], trial: TrialWorld = {}) {
  const sub: Record<string, any> = {
    id: newUuidV7Bin(),
    companyId: uuidToBin(COMPANY),
    status,
    currentPeriodEnd: null,
    isComplimentary: false,
    complimentaryReason: null,
    complimentaryUntil: null,
    subscribedBranchCount: 1,
    additionalSeats: 0,
    version: 3,
    company: { name: 'Shop', publicStoreId: 'ABCDEF1234' },
    ...over,
  };
  const events: any[] = [];
  const audits: any[] = [];
  const periods: (Date | null)[] = [];
  const closes: Date[] = [];
  const redates: Date[] = [];
  /** What happened in which order: a renewal must apply downgrades, close, then open. */
  const order: string[] = [];
  /** The fence's own steps, in order: every lock taken, the eligibility closed, the claim read, the transition. */
  const steps: string[] = [];
  /** Where each opened period starts (`openPeriod`'s `startsAt`). */
  const starts: (Date | null)[] = [];
  const eligibility = trial.eligibility ? { ...trial.eligibility } : null;
  const claim = trial.claim ? { ...trial.claim } : null;
  /** The recorded grace decisions (0099), and their audit rows. */
  const graces: any[] = [];
  const graceAudits: any[] = [];
  const clock = { now: () => trial.now ?? new Date() };
  const allocations: any[] = [];
  // A running business has a period, ending where its subscription ends; a pending one has nothing yet.
  let latest: { periodEnd: Date | null } | null =
    status === 'activated' && !trial.unbilled ? { periodEnd: (sub.currentPeriodEnd as Date | null) ?? null } : null;

  // 0132: each store's own entitlement and period, written beside the business's decision (`followCompanyTimelineTx`).
  const storeEntitlements: any[] = [];
  const storePeriods: any[] = [];
  const prisma: Record<string, any> = {
    branchEntitlement: {
      upsert: async ({ create }: any) => {
        storeEntitlements.push(create);
        return create;
      },
    },
    branchPeriod: {
      create: async ({ data }: any) => {
        storePeriods.push(data);
        return data;
      },
    },
    // 0141: a coverage change looks for seat purchases held for the store (R1); none here.
    applePurchaseIntent: { findMany: async () => [] },
    branch: {
      // The per-store timeline names the stores; the activity roll asks for the branches with a change pending.
      findMany: async ({ where }: any = {}) =>
        where?.type === 'store'
          ? branches.map((b) => ({ id: b.id, entitlement: null }))
          : branches.filter((b) => b.activityNext !== null).map((b) => ({ ...b })),
      update: async ({ where, data }: any) => {
        const b = branches.find((x) => x.id.equals(where.id))!;
        Object.assign(b, data);
        order.push(`branch.update:${b.name}`);
        return { ...b };
      },
    },
    seatAllocation: {
      updateMany: async ({ where, data }: any) => {
        const hits = allocations.filter(
          (a) =>
            a.kind === where.kind &&
            a.status === where.status &&
            a.branchId.equals(where.branchId) &&
            a.activityTo === where.activityTo &&
            a.confirmedAt === where.confirmedAt,
        );
        for (const a of hits) {
          const { version, ...rest } = data;
          Object.assign(a, rest, { version: a.version + (version?.increment ?? 0) });
        }
        return { count: hits.length };
      },
    },
    subscription: {
      findFirst: async () => ({ ...sub }),
      update: async ({ where, data }: any) => {
        steps.push('transition');
        if (where.version !== undefined && where.version !== sub.version) {
          throw new Prisma.PrismaClientKnownRequestError('gone', { code: 'P2025', clientVersion: 'test' });
        }
        const { version, ...rest } = data;
        void version;
        Object.assign(sub, rest, { version: sub.version + 1 });
        return { ...sub };
      },
    },
    subscriptionEvent: {
      create: async ({ data }: any) => {
        events.push(data);
        return data;
      },
    },
    // The fence closes an open eligibility, once, and reads the claim. Nothing here ever writes a claim.
    trialEligibility: {
      updateMany: async ({ where, data }: any) => {
        steps.push('eligibility');
        if (!eligibility || !where.companyId.equals(sub.companyId) || eligibility.closedAt !== where.closedAt) return { count: 0 };
        Object.assign(eligibility, data);
        return { count: 1 };
      },
    },
    trialClaim: {
      findUnique: async () => {
        steps.push('claim');
        return claim ? { endsAt: claim.endsAt } : null;
      },
    },
    // The grace decisions (0099): a passed period end is decided under the fence's lock, once.
    graceEpisode: {
      findFirst: async ({ where }: any) => graces.find((g) => g.periodEnd.getTime() === where.periodEnd.getTime()) ?? null,
      count: async () => graces.filter((g) => g.decision === 'granted').length,
      create: async ({ data }: any) => {
        steps.push('grace');
        graces.push(data);
        return data;
      },
    },
    // The decision's own audit row, written beside it (`grace-roll.ts`); the lifecycle's audits go through `audit.record`.
    platformAuditEvent: {
      create: async ({ data }: any) => {
        graceAudits.push(data);
        return data;
      },
    },
  };
  // One transaction at a time, all or nothing for the rows the fence decides on: a refusal inside it — a stale
  // version, an end inside the trial — leaves the subscription and the eligibility as they were.
  prisma.$transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
    const saved = { sub: { ...sub }, eligibility: eligibility ? { ...eligibility } : null };
    try {
      return await fn(prisma);
    } catch (e) {
      Object.assign(sub, saved.sub);
      if (eligibility && saved.eligibility) Object.assign(eligibility, saved.eligibility);
      throw e;
    }
  };
  prisma.$queryRaw = async () => {
    steps.push('lock');
    return [];
  };
  const audit = {
    record: async (e: unknown) => {
      audits.push(e);
    },
  };
  const billing = {
    latestPeriod: async () => (latest ? { ...latest } : null),
    openPeriod: async (_c: Buffer, _s: Buffer, end: Date | null, opts: { startsAt?: Date } = {}) => {
      periods.push(end);
      starts.push(opts.startsAt ?? null);
      order.push('open');
      latest = { periodEnd: end };
    },
    closeCurrentPeriod: async (_c: Buffer, at: Date) => {
      closes.push(at);
      order.push('close');
      const had = latest !== null;
      if (latest && (latest.periodEnd === null || latest.periodEnd.getTime() > at.getTime())) latest.periodEnd = at;
      return had;
    },
    redateRunningPeriod: async (_c: Buffer, end: Date) => {
      redates.push(end);
      order.push('redate');
      if (latest) latest.periodEnd = end;
      return true;
    },
  };
  const service = new SubscriptionLifecycleService(prisma as never, audit as never, billing as never, clock);
  return {
    service,
    sub,
    events,
    audits,
    periods,
    starts,
    closes,
    redates,
    order,
    steps,
    eligibility,
    claim,
    branches,
    allocations,
    graces,
    graceAudits,
    latest: () => latest,
  };
}

describe('approving a pending registration', () => {
  it('starts a paid period of the months given, and opens the billing period', async () => {
    const { service, sub, events, audits, periods } = makeWorld('pending_activation');
    const before = Date.now();
    const r = await service.approve(COMPANY, { months: 3, reason: 'Paid by transfer' }, CTX);

    expect(r.applied).toBe(true);
    expect(sub.status).toBe('activated');
    const end = sub.currentPeriodEnd as Date;
    const expected = new Date(before);
    expected.setMonth(expected.getMonth() + 3);
    expect(Math.abs(end.getTime() - expected.getTime())).toBeLessThan(5_000);

    // `renewed` since D154 a: the first period opens through the renewal routine, which says so.
    expect(events.map((e) => e.kind)).toEqual(['approved', 'renewed']);
    expect(events[1].note).toMatch(/First billing period/);
    expect(events[0].periodEndAfter).toBe(end);
    expect(events[0].actor).toBe(ADMIN.email);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'subscription.approve',
      reason: 'Paid by transfer',
      before: { status: 'pending_activation' },
      after: { status: 'activated', months: 3, paymentRecorded: false },
    });
    expect(periods).toEqual([end]);
  });

  it('takes an exact end date instead, when that is what was agreed', async () => {
    const { service, sub } = makeWorld('pending_activation');
    const end = new Date(Date.now() + 45 * DAY);
    await service.approve(COMPANY, { periodEnd: end }, CTX);
    expect((sub.currentPeriodEnd as Date).getTime()).toBe(end.getTime());
  });

  it('wants exactly one of the two ways of saying how long', async () => {
    const { service } = makeWorld('pending_activation');
    await expect(service.approve(COMPANY, {}, CTX)).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.approve(COMPANY, { months: 1, periodEnd: new Date(Date.now() + DAY) }, CTX),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.approve(COMPANY, { months: 0 }, CTX)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.approve(COMPANY, { months: 61 }, CTX)).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.approve(COMPANY, { periodEnd: new Date(Date.now() - DAY) }, CTX),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('is a no-op on a retry, once the business is already running', async () => {
    const { service, events } = makeWorld('activated', { currentPeriodEnd: new Date(Date.now() + 30 * DAY) });
    const r = await service.approve(COMPANY, { months: 1 }, CTX);
    expect(r.applied).toBe(false);
    expect(events).toEqual([]);
  });

  it('can reverse a refusal, but never stands in for reinstatement', async () => {
    const refused = makeWorld('rejected');
    await expect(refused.service.approve(COMPANY, { months: 1 }, CTX)).resolves.toMatchObject({ applied: true });
    expect(refused.sub.status).toBe('activated');

    for (const status of ['suspended', 'cancelled'] as const) {
      const { service, events } = makeWorld(status);
      await expect(service.approve(COMPANY, { months: 1 }, CTX)).rejects.toBeInstanceOf(BadRequestException);
      expect(events).toEqual([]);
    }
  });

  it('loses cleanly to a concurrent change', async () => {
    const { service, events } = makeWorld('pending_activation');
    await expect(service.approve(COMPANY, { months: 1, expectedVersion: 2 }, CTX)).rejects.toMatchObject({
      constructor: ConflictException,
      response: { code: 'subscription_changed' },
    });
    expect(events).toEqual([]);
  });
});

describe('refusing a pending registration', () => {
  it('needs a reason, and records it on the event and the audit trail', async () => {
    const { service, sub, events, audits } = makeWorld('pending_activation');
    await expect(service.reject(COMPANY, { reason: '  ' }, CTX)).rejects.toBeInstanceOf(BadRequestException);

    const r = await service.reject(COMPANY, { reason: 'Duplicate of an existing shop' }, CTX);
    expect(r.applied).toBe(true);
    expect(sub.status).toBe('rejected');
    expect(events).toEqual([expect.objectContaining({ kind: 'rejected', note: 'Duplicate of an existing shop' })]);
    expect(audits[0]).toMatchObject({ action: 'subscription.reject', reason: 'Duplicate of an existing shop' });
  });

  it('is a no-op the second time, and refuses to touch a business that ever ran', async () => {
    const again = makeWorld('rejected');
    await expect(again.service.reject(COMPANY, { reason: 'x' }, CTX)).resolves.toMatchObject({ applied: false });

    for (const status of ['activated', 'suspended', 'cancelled'] as const) {
      const { service, sub } = makeWorld(status);
      await expect(service.reject(COMPANY, { reason: 'x' }, CTX)).rejects.toBeInstanceOf(BadRequestException);
      expect(sub.status).toBe(status);
    }
  });
});

describe('correcting the period end', () => {
  const in30 = () => new Date(Date.now() + 30 * DAY);

  it('shortening needs a reason; lengthening does not', async () => {
    const { service, sub, audits, events } = makeWorld('activated', { currentPeriodEnd: in30() });
    const sooner = new Date(Date.now() + 10 * DAY);
    await expect(service.setPeriodEnd(COMPANY, { periodEnd: sooner }, CTX)).rejects.toBeInstanceOf(BadRequestException);

    await service.setPeriodEnd(COMPANY, { periodEnd: sooner, reason: 'Approved for one month by mistake' }, CTX);
    expect((sub.currentPeriodEnd as Date).getTime()).toBe(sooner.getTime());
    expect(audits[0]).toMatchObject({ action: 'subscription.set_period', after: { direction: 'shortened' } });

    const later = new Date(Date.now() + 90 * DAY);
    await service.setPeriodEnd(COMPANY, { periodEnd: later }, CTX);
    expect(audits[1]).toMatchObject({ after: { direction: 'lengthened', redated: true, renewal: null } });
    // A correction of a running period re-dates it, either way; neither renews (reviewed 2026-10-09).
    expect(events.map((e) => e.kind)).toEqual(['period_corrected', 'period_corrected']);
  });

  it('is a no-op when the date is already the one asked for', async () => {
    const end = in30();
    const { service, events } = makeWorld('activated', { currentPeriodEnd: end });
    await expect(service.setPeriodEnd(COMPANY, { periodEnd: new Date(end) }, CTX)).resolves.toMatchObject({
      applied: false,
    });
    expect(events).toEqual([]);
  });

  it('only a running business has a period to correct', async () => {
    for (const status of ['pending_activation', 'rejected', 'suspended', 'cancelled'] as const) {
      const { service } = makeWorld(status);
      await expect(service.setPeriodEnd(COMPANY, { periodEnd: in30(), reason: 'x' }, CTX)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });

  it('refuses a nonsense date and a period longer than extend allows', async () => {
    const { service } = makeWorld('activated', { currentPeriodEnd: in30() });
    await expect(service.setPeriodEnd(COMPANY, { periodEnd: new Date('nope') }, CTX)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    const farFuture = new Date();
    farFuture.setMonth(farFuture.getMonth() + 61);
    await expect(service.setPeriodEnd(COMPANY, { periodEnd: farFuture }, CTX)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('a renewal: the period end moves forward (D154 a)', () => {
  const in30 = () => new Date(Date.now() + 30 * DAY);
  const MAIN = uuidToBin('018f0000-0000-7000-8000-00000000b001');
  const scheduledDowngrade = (): BranchRow => ({
    id: MAIN,
    name: 'Main',
    activity: 'both',
    activityNext: 'money_agent',
    activityChangedAt: null,
  });
  const scheduledRow = () => ({
    kind: 'activity',
    status: 'granted',
    branchId: MAIN,
    activityTo: 'money_agent',
    confirmedAt: null,
    confirmedBy: null,
    reason: null,
    version: 0,
  });

  const ago20 = () => new Date(Date.now() - 20 * DAY);

  it('extending a period still RUNNING moves the end and nothing else: the paid activity is kept to the end of its month (reviewed 2026-10-09)', async () => {
    const oldEnd = in30();
    const w = makeWorld('activated', { currentPeriodEnd: oldEnd }, [scheduledDowngrade()]);
    w.allocations.push(scheduledRow());
    const r = await w.service.extend(COMPANY, { months: 1, reason: 'Paid November early' }, CTX);
    expect(r.applied).toBe(true);
    expect((w.sub.currentPeriodEnd as Date).getTime()).toBeGreaterThan(oldEnd.getTime());
    // Nothing applied, closed or opened: the shop keeps `both` until the period it paid for ends.
    expect(w.branches[0]).toMatchObject({ activity: 'both', activityNext: 'money_agent' });
    expect(w.allocations[0]).toMatchObject({ confirmedAt: null });
    expect(w.order).toEqual([]);
    expect(w.events.map((e) => e.kind)).toEqual(['extended']);
    // The audit says when the renewal falls due: at the running period's end.
    expect(w.audits[0]).toMatchObject({ action: 'subscription.extend', after: { renewal: null, renewalDueAt: oldEnd.toISOString() } });
  });

  it('extending a period that has ENDED renews now: the downgrade applies, the old period is kept as it was, the next opens — in that order', async () => {
    const w = makeWorld('activated', { currentPeriodEnd: ago20() }, [scheduledDowngrade()]);
    w.allocations.push(scheduledRow());
    const before = Date.now();
    await w.service.extend(COMPANY, { months: 1, reason: 'Paid for October' }, CTX);

    expect(w.branches[0]).toMatchObject({ activity: 'money_agent', activityNext: null });
    expect(w.branches[0].activityChangedAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(w.allocations[0]).toMatchObject({ status: 'granted', confirmedBy: ADMIN.email, reason: 'Applied at the renewal.', version: 1 });
    expect(w.allocations[0].confirmedAt).toBeInstanceOf(Date);

    // Downgrades first, then the close, then the new period — so the new period is sized after the change.
    expect(w.order).toEqual(['branch.update:Main', 'close', 'open']);
    expect(w.periods).toEqual([w.sub.currentPeriodEnd]);
    // The ended period's grace decision is written first, under the fence's lock (0099): its 72 hours ran out long ago.
    expect(w.events.map((e) => e.kind)).toEqual(['grace_started', 'extended', 'activity_changed', 'renewed']);
    expect(w.events[2].note).toMatch(/Main.*both → money_agent/);
    expect(w.events[3].note).toMatch(/Renewed/);
    expect(w.audits[0]).toMatchObject({
      action: 'subscription.extend',
      after: { renewal: { closedPeriod: true, activityChanges: [{ name: 'Main', from: 'both', to: 'money_agent' }] } },
    });
  });

  it('a renewal with nothing scheduled still opens the next period, and says it applied nothing', async () => {
    const w = makeWorld('activated', { currentPeriodEnd: ago20() }, [{ ...scheduledDowngrade(), activityNext: null }]);
    await w.service.extend(COMPANY, { months: 2 }, CTX);
    expect(w.order).toEqual(['close', 'open']);
    expect(w.events.map((e) => e.kind)).toEqual(['grace_started', 'extended', 'renewed']);
    expect(w.audits[0].after.renewal).toMatchObject({ closedPeriod: true, activityChanges: [] });
  });

  it('shortening is a correction, never a renewal: the running period is re-dated, nothing applied, nothing opened', async () => {
    const w = makeWorld('activated', { currentPeriodEnd: in30() }, [scheduledDowngrade()]);
    const sooner = new Date(Date.now() + 10 * DAY);
    await w.service.setPeriodEnd(COMPANY, { periodEnd: sooner, reason: 'Mistyped' }, CTX);
    expect(w.branches[0]).toMatchObject({ activity: 'both', activityNext: 'money_agent' });
    expect(w.order).toEqual(['redate']);
    expect(w.redates).toEqual([sooner]);
    expect(w.events.map((e) => e.kind)).toEqual(['period_corrected']);
    expect(w.audits[0].after.renewal).toBeNull();
  });

  it('a correction that lengthens a running period re-dates it — a typo fix never opens a one-day period or applies a downgrade early', async () => {
    const w = makeWorld('activated', { currentPeriodEnd: in30() }, [scheduledDowngrade()]);
    const later = new Date(Date.now() + 31 * DAY);
    await w.service.setPeriodEnd(COMPANY, { periodEnd: later }, CTX);
    expect(w.branches[0]).toMatchObject({ activity: 'both', activityNext: 'money_agent' });
    expect(w.order).toEqual(['redate']);
    expect(w.latest()).toEqual({ periodEnd: later });
    expect(w.events.map((e) => e.kind)).toEqual(['period_corrected']);
  });

  it('a new end in the future for a business whose period ENDED renews now', async () => {
    const w = makeWorld('activated', { currentPeriodEnd: ago20() }, [scheduledDowngrade()]);
    const later = new Date(Date.now() + 90 * DAY);
    await w.service.setPeriodEnd(COMPANY, { periodEnd: later }, CTX);
    expect(w.branches[0]).toMatchObject({ activity: 'money_agent', activityNext: null });
    expect(w.order).toEqual(['branch.update:Main', 'close', 'open']);
    expect(w.periods).toEqual([later]);
    expect(w.events.map((e) => e.kind)).toEqual(['grace_started', 'period_corrected', 'activity_changed', 'renewed']);
  });

  it('a grant is a renewal: the running period closes at the grant, the scheduled downgrade applies, the grant period opens — never two overlapping periods', async () => {
    const w = makeWorld('activated', { currentPeriodEnd: in30() }, [scheduledDowngrade()]);
    await w.service.activateByGrant(COMPANY, { days: 30, reason: 'Pilot partner' }, CTX);
    expect(w.order).toEqual(['branch.update:Main', 'close', 'open']);
    expect(w.closes).toHaveLength(1);
    expect(w.periods).toEqual([w.sub.complimentaryUntil]);
    expect(w.events.map((e) => e.kind)).toEqual(['administrative_grant', 'activity_changed', 'renewed']);
  });

  it('renewing during the grace extends from the original paid expiry, and the new billing period opens there (0099)', async () => {
    const expiry = new Date(Date.now() - 10 * 3600_000);
    const w = makeWorld('activated', { currentPeriodEnd: expiry });
    await w.service.extend(COMPANY, { months: 1, reason: 'Paid during the grace' }, CTX);

    const expected = new Date(expiry);
    expected.setMonth(expected.getMonth() + 1);
    expect(w.sub.currentPeriodEnd).toEqual(expected);
    // The decision was recorded first — granted, 72 hours from the expiry — and the renewal follows the expiry, not now.
    expect(w.graces).toEqual([expect.objectContaining({ decision: 'granted', periodEnd: expiry, recordedBy: 'lifecycle' })]);
    expect(w.starts).toEqual([expiry]);
    expect(w.audits[0]).toMatchObject({ action: 'subscription.extend', after: { duringGrace: true, extendedFrom: expiry.toISOString() } });
  });

  it('the fourth paid expiry in 12 months has no grace: renewing then starts from now, never from the old expiry (0099)', async () => {
    const expiry = new Date(Date.now() - 10 * 3600_000);
    const w = makeWorld('activated', { currentPeriodEnd: expiry });
    for (const daysAgo of [300, 200, 100]) {
      const start = new Date(Date.now() - daysAgo * DAY);
      w.graces.push({ decision: 'granted', periodEnd: start, startedAt: start, endsAt: new Date(start.getTime() + 72 * 3600_000) });
    }
    const before = Date.now();
    await w.service.extend(COMPANY, { months: 1 }, CTX);

    expect(w.graces.at(-1)).toMatchObject({ decision: 'refused', periodEnd: expiry, usesBefore: 3 });
    expect(w.events[0]).toMatchObject({ kind: 'grace_unavailable' });
    const from = Date.parse(w.audits[0].after.extendedFrom);
    expect(from).toBeGreaterThanOrEqual(before);
    expect(w.audits[0].after.duringGrace).toBe(false);
  });

  it('a lapsed shop that renews opens its new period from now, for the new end', async () => {
    const w = makeWorld('activated', { currentPeriodEnd: ago20() });
    const before = Date.now();
    await w.service.extend(COMPANY, { months: 1 }, CTX);
    const end = w.sub.currentPeriodEnd as Date;
    const expected = new Date(before);
    expected.setMonth(expected.getMonth() + 1);
    expect(Math.abs(end.getTime() - expected.getTime())).toBeLessThan(5_000);
    expect(w.periods).toEqual([end]);
    expect(w.closes).toHaveLength(1);
  });

  it('the version guard still decides first: a lost race applies nothing, renews nothing', async () => {
    const w = makeWorld('activated', { currentPeriodEnd: in30() }, [scheduledDowngrade()]);
    await expect(w.service.extend(COMPANY, { months: 1, expectedVersion: 2 }, CTX)).rejects.toMatchObject({
      constructor: ConflictException,
      response: { code: 'subscription_changed' },
    });
    expect(w.branches[0]).toMatchObject({ activity: 'both', activityNext: 'money_agent' });
    expect(w.order).toEqual([]);
    expect(w.events).toEqual([]);
  });

  it('a first approval opens the first period through the same routine and says so; a retry still opens nothing', async () => {
    const w = makeWorld('pending_activation', {}, [scheduledDowngrade()]);
    await w.service.approve(COMPANY, { months: 1 }, CTX);
    // A downgrade scheduled before approval is applied: the first period opens at the size the shop asked for.
    expect(w.branches[0]).toMatchObject({ activity: 'money_agent', activityNext: null });
    expect(w.order).toEqual(['branch.update:Main', 'close', 'open']);
    expect(w.events.map((e) => e.kind)).toEqual(['approved', 'activity_changed', 'renewed']);
    expect(w.audits[0].after.renewal).toMatchObject({ closedPeriod: false });
    const again = await w.service.approve(COMPANY, { months: 1 }, CTX);
    expect(again.applied).toBe(false);
    expect(w.periods).toHaveLength(1);
  });
});

/**
 * The free trial's fence and the deferred paid start (0095; the owner's decision of 2026-10-13).
 *
 * Every Super Admin decision that makes a business paid, granted, refused or cancelled closes its trial eligibility
 * under the subscription lock; paid access given while the trial runs starts when it ends — the trial is never
 * shortened, extended or rewritten, and nothing paid runs beside it.
 */
describe('the free trial’s fence, and paid access that waits for the trial’s end (0095)', () => {
  const NOW = new Date('2026-10-14T09:00:00.000Z');
  const START = new Date('2026-10-13T10:00:00.000Z');
  const END = new Date(START.getTime() + 168 * 60 * 60 * 1000);
  const running = { claimedAt: START, startedAt: START, endsAt: END };
  const open = () => ({ closedAt: null, closedReason: null as TrialEligibilityClosedReason | null });
  const months = (from: Date, n: number) => {
    const d = new Date(from);
    d.setMonth(d.getMonth() + n);
    return d;
  };

  it('approved before any claim: the eligibility closes and paid access starts now', async () => {
    const w = makeWorld('pending_activation', {}, [], { eligibility: open(), now: NOW });
    await w.service.approve(COMPANY, { months: 1, reason: 'Paid by transfer' }, CTX);

    expect(w.eligibility).toEqual({ closedAt: NOW, closedReason: 'approved' });
    // Subscription first, then the eligibility, then the claim, then the decision — one transaction.
    expect(w.steps.slice(0, 4)).toEqual(['lock', 'eligibility', 'claim', 'transition']);
    expect(w.sub.currentPeriodEnd).toEqual(months(NOW, 1));
    expect(w.starts).toEqual([NOW]);
    expect(w.closes).toEqual([NOW]);
    expect(w.events[0]).toMatchObject({ kind: 'approved', note: 'Paid by transfer' });
    expect(w.audits[0].after).toMatchObject({ paidFrom: NOW.toISOString(), trialEndsAt: null });
  });

  it('approved during a running trial: paid access starts at its end — the months counted from there, the first period opened there', async () => {
    const w = makeWorld('pending_activation', {}, [], { eligibility: open(), claim: running, now: NOW });
    await w.service.approve(COMPANY, { months: 1, reason: 'Paid by transfer' }, CTX);

    expect(w.sub).toMatchObject({ status: 'activated', currentPeriodEnd: months(END, 1) });
    expect(w.closes).toEqual([END]);
    expect(w.starts).toEqual([END]);
    expect(w.periods).toEqual([months(END, 1)]);
    expect(w.events.map((e) => e.kind)).toEqual(['approved', 'renewed']);
    // No instant in either note (C7): when paid access starts is the period's start and the trial's end — data.
    expect(w.events[0].note).toBe('Paid by transfer Paid access starts when the free trial ends.');
    expect(w.events[1].note).toBe("First billing period opens when the free trial ends, at today's size and the prices in force then.");
    for (const e of w.events) expect(e.note).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(w.audits[0]).toMatchObject({
      action: 'subscription.approve',
      after: { paidFrom: END.toISOString(), trialEndsAt: END.toISOString(), paymentRecorded: false },
    });
    expect(w.eligibility).toEqual({ closedAt: NOW, closedReason: 'approved' });
    // The trial is untouched: the same three instants, and the state is the trial's until its last millisecond.
    expect(w.claim).toEqual(running);
    const record = { ...w.sub, trial: trialFactsOf(w.eligibility, w.claim) } as never;
    expect(stateOf(record, new Date(END.getTime() - 1))).toBe('trial_active');
    expect(stateOf(record, END)).toBe('active');
  });

  it('an exact end date inside the trial is refused, and the refusal leaves the eligibility as it was', async () => {
    const w = makeWorld('pending_activation', {}, [], { eligibility: open(), claim: running, now: NOW });
    const refused = await w.service.approve(COMPANY, { periodEnd: new Date(END) }, CTX).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(BadRequestException);
    // The end it must pass is data, UTC ISO, for the console to say in the business's zone; the sentence holds no
    // instant (review finding R4-05).
    expect((refused as BadRequestException).getResponse()).toEqual({
      code: 'period_ends_before_trial_end',
      message: 'The end date must be after the free trial ends.',
      trialEndsAt: END.toISOString(),
    });
    expect(w.eligibility).toEqual(open());
    expect(w.sub.status).toBe('pending_activation');
    expect(w.events).toEqual([]);
    // What the console receives, through the real filter: the end survives as data, and nothing else is added.
    expect(answered(refused)).toEqual({
      statusCode: 400,
      error: 'BAD_REQUEST',
      code: 'period_ends_before_trial_end',
      message: 'The end date must be after the free trial ends.',
      trialEndsAt: END.toISOString(),
      requestId: 'req-1',
      path: '/api/v1/platform/businesses/x/approve',
      timestamp: expect.any(String),
    });

    // One millisecond past the trial's end is a period: it opens at the end and runs that millisecond.
    await w.service.approve(COMPANY, { periodEnd: new Date(END.getTime() + 1) }, CTX);
    expect(w.starts).toEqual([END]);
    expect(w.periods).toEqual([new Date(END.getTime() + 1)]);
  });

  it('granted during a running trial: the grant’s days start at the trial’s end', async () => {
    const w = makeWorld('pending_activation', {}, [], { eligibility: open(), claim: running, now: NOW });
    await w.service.activateByGrant(COMPANY, { days: 30, reason: 'Pilot partner' }, CTX);

    const until = new Date(END.getTime() + 30 * DAY);
    expect(w.sub).toMatchObject({ status: 'activated', isComplimentary: true, complimentaryUntil: until });
    expect(w.starts).toEqual([END]);
    expect(w.periods).toEqual([until]);
    expect(w.eligibility).toEqual({ closedAt: NOW, closedReason: 'granted' });
    expect(w.audits[0].after).toMatchObject({ grantDays: 30, grantFrom: END.toISOString(), trialEndsAt: END.toISOString() });
    const record = { ...w.sub, trial: trialFactsOf(w.eligibility, w.claim) } as never;
    expect(stateOf(record, new Date(END.getTime() - 1))).toBe('trial_active');
    expect(stateOf(record, END)).toBe('complimentary');
  });

  it('a grant’s retry is recognised by the same deferred end, and stacks nothing', async () => {
    const w = makeWorld('pending_activation', {}, [], { eligibility: open(), claim: running, now: NOW });
    await w.service.activateByGrant(COMPANY, { days: 30, reason: 'Pilot partner' }, CTX);
    const again = await w.service.activateByGrant(COMPANY, { days: 30, reason: 'Pilot partner' }, CTX);
    expect(again.applied).toBe(false);
    expect(w.periods).toHaveLength(1);
  });

  it('extended during a running trial with nothing paid yet: the new period starts at the trial’s end', async () => {
    const w = makeWorld('pending_activation', {}, [], { eligibility: open(), claim: running, now: NOW });
    await w.service.extend(COMPANY, { months: 2 }, CTX);
    expect(w.sub).toMatchObject({ status: 'activated', currentPeriodEnd: months(END, 2) });
    expect(w.starts).toEqual([END]);
    expect(w.eligibility).toEqual({ closedAt: NOW, closedReason: 'paid_period' });
    expect(w.audits[0].after).toMatchObject({ trialEndsAt: END.toISOString() });
  });

  it('extended after an approval deferred to the trial’s end: only the end moves — the deferred period is the one running', async () => {
    const paidEnd = months(END, 1);
    const closed = { closedAt: START, closedReason: 'approved' as const };
    const w = makeWorld('activated', { currentPeriodEnd: paidEnd }, [], { eligibility: closed, claim: running, now: NOW });
    await w.service.extend(COMPANY, { months: 1 }, CTX);
    expect(w.sub.currentPeriodEnd).toEqual(months(paidEnd, 1));
    expect(w.order).toEqual([]);
    // Closed once, by the approval: the extension changes nothing about it.
    expect(w.eligibility).toEqual(closed);
  });

  it('a period set while a reinstated business’s trial still runs must end after it, and opens at its end', async () => {
    // Suspended mid-trial and reinstated: `activated` with no period, the trial clock still running.
    const w = makeWorld('activated', { currentPeriodEnd: null }, [], { eligibility: open(), claim: running, now: NOW, unbilled: true });
    await expect(w.service.setPeriodEnd(COMPANY, { periodEnd: new Date(END) }, CTX)).rejects.toMatchObject({
      response: { code: 'period_ends_before_trial_end', message: 'The end date must be after the free trial ends.', trialEndsAt: END.toISOString() },
    });
    expect(w.eligibility).toEqual(open());

    const end = new Date(END.getTime() + 10 * DAY);
    await w.service.setPeriodEnd(COMPANY, { periodEnd: end }, CTX);
    expect(w.starts).toEqual([END]);
    expect(w.periods).toEqual([end]);
    expect(w.eligibility).toEqual({ closedAt: NOW, closedReason: 'paid_period' });
  });

  it('refusing and cancelling close the eligibility; suspending and reinstating close nothing', async () => {
    const refused = makeWorld('pending_activation', {}, [], { eligibility: open(), now: NOW });
    await refused.service.reject(COMPANY, { reason: 'Duplicate of an existing shop' }, CTX);
    expect(refused.eligibility).toEqual({ closedAt: NOW, closedReason: 'refused' });

    const cancelled = makeWorld('pending_activation', {}, [], { eligibility: open(), now: NOW });
    await cancelled.service.cancel(COMPANY, { reason: 'Asked to stop' }, CTX);
    expect(cancelled.eligibility).toEqual({ closedAt: NOW, closedReason: 'cancelled' });

    const paused = makeWorld('pending_activation', {}, [], { eligibility: open(), claim: running, now: NOW });
    await paused.service.suspend(COMPANY, { reason: 'Checking the documents' }, CTX);
    await paused.service.reinstate(COMPANY, {}, CTX);
    expect(paused.eligibility).toEqual(open());
    expect(paused.steps).not.toContain('eligibility');
    // Reinstated mid-trial: the same trial resumes, to the same end.
    const record = { ...paused.sub, trial: trialFactsOf(paused.eligibility, paused.claim) } as never;
    expect(stateOf(record, new Date(END.getTime() - 1))).toBe('trial_active');
    expect(stateOf(record, END)).toBe('trial_expired');
  });

  it('a closed eligibility stays closed: a refused business approved later gets no second reason, and never a trial', async () => {
    const w = makeWorld('pending_activation', {}, [], { eligibility: open(), now: NOW });
    await w.service.reject(COMPANY, { reason: 'Incomplete' }, CTX);
    await w.service.approve(COMPANY, { months: 1 }, CTX);
    expect(w.eligibility).toEqual({ closedAt: NOW, closedReason: 'refused' });
  });

  it('no claim can start after the fence: the business is no longer trial_available once the decision is made', async () => {
    const w = makeWorld('pending_activation', {}, [], { eligibility: open(), now: NOW });
    expect(stateOf({ ...w.sub, trial: trialFactsOf(w.eligibility, null) } as never, NOW)).toBe('trial_available');
    await w.service.cancel(COMPANY, { reason: 'Asked to stop' }, CTX);
    // The claim re-checks the eligibility under the same lock; closed, it finds nothing to claim.
    expect(trialFactsOf(w.eligibility, null).eligible).toBe(false);
    expect(w.steps.indexOf('lock')).toBeLessThan(w.steps.indexOf('eligibility'));
  });

  it('an approval racing a claim: whichever holds the lock first decides — the claim that won defers the paid start', async () => {
    // The claim committed first: the fence reads it under the lock and paid access waits for its end.
    const claimFirst = makeWorld('pending_activation', {}, [], { eligibility: open(), claim: running, now: NOW });
    await claimFirst.service.approve(COMPANY, { months: 1 }, CTX);
    expect(claimFirst.starts).toEqual([END]);

    // The approval committed first: the eligibility is closed, so the claim that follows has nothing to claim.
    const approvalFirst = makeWorld('pending_activation', {}, [], { eligibility: open(), now: NOW });
    await approvalFirst.service.approve(COMPANY, { months: 1 }, CTX);
    expect(approvalFirst.starts).toEqual([NOW]);
    expect(trialFactsOf(approvalFirst.eligibility, null).eligible).toBe(false);
  });

  it('an action prepared before a claim — the claim bumped the version — is refused, and changes nothing', async () => {
    // Version 3 when the page loaded; the claim made it 4.
    const w = makeWorld('pending_activation', { version: 4 }, [], { eligibility: open(), claim: running, now: NOW });
    for (const attempt of [
      () => w.service.approve(COMPANY, { months: 1, expectedVersion: 3 }, CTX),
      () => w.service.activateByGrant(COMPANY, { days: 30, reason: 'Pilot', expectedVersion: 3 }, CTX),
      () => w.service.extend(COMPANY, { months: 1, expectedVersion: 3 }, CTX),
      () => w.service.reject(COMPANY, { reason: 'x', expectedVersion: 3 }, CTX),
      () => w.service.cancel(COMPANY, { reason: 'x', expectedVersion: 3 }, CTX),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ constructor: ConflictException, response: { code: 'subscription_changed' } });
    }
    expect(w.eligibility).toEqual(open());
    expect(w.sub).toMatchObject({ status: 'pending_activation', version: 4, currentPeriodEnd: null });
    expect(w.events).toEqual([]);
    expect(w.periods).toEqual([]);
  });
});

describe('what the lifecycle never does', () => {
  it('deletes nothing — every ending is a status and an event', () => {
    expect(SERVICE).not.toMatch(/\.delete(Many)?\(/);
  });

  it('never writes a trial claim, and reads no clock but the injected one (0095)', () => {
    expect(SERVICE).not.toMatch(/trialClaim\.(create|update|upsert|delete)/);
    expect(SERVICE).not.toMatch(/new Date\(\)|Date\.now\(|systemClock/);
  });

  it('never writes grace onto the subscription: a passed end’s decision is recorded once, under the fence’s lock (0099)', () => {
    expect(SERVICE).not.toMatch(/(graceEnd|graceUntil|graceHours|graceEndsAt)\s*:/i);
    expect(SERVICE).toMatch(/await recordDueGraceTx\(tx, companyId, now, 'lifecycle'\);\r?\n\s*const result = await decide\(/);
  });
});

describe('decided under the lock, and what a trial’s end owes the business put in force after (D176 §9)', () => {
  // Through the serialised trial-billing world: two decisions at once take the subscription lock one after the other.
  const CLAIMED_AT = new Date('2026-10-14T09:30:00.123Z');

  it('two approvals at once, neither naming a version: one transition, one first period — the second is the retry it is', async () => {
    const w = makeTrialBillingWorld({ now: CLAIMED_AT });
    const b = w.business();
    await w.claim(b);
    const [a1, a2] = await Promise.all([
      w.lifecycle.approve(w.uuid(b.companyId), { months: 1, reason: 'paid' }, TB_CTX),
      w.lifecycle.approve(w.uuid(b.companyId), { months: 1, reason: 'paid' }, TB_CTX),
    ]);
    expect([a1.applied, a2.applied].sort()).toEqual([false, true]);
    expect(w.periods(b)).toHaveLength(1);
    expect(w.events(b, 'approved')).toHaveLength(1);
    expect(w.events(b, 'renewed')).toHaveLength(1);
    expect(w.audits(b, 'subscription.approve')).toHaveLength(1);
    expect(w.subscription(b).version).toBe(3); // claim + one transition
  });

  it('two grants at once: the second sees the first under the lock and stacks nothing', async () => {
    const w = makeTrialBillingWorld({ now: CLAIMED_AT });
    const b = w.business();
    const [g1, g2] = await Promise.all([
      w.lifecycle.activateByGrant(w.uuid(b.companyId), { days: 30, reason: 'pilot' }, TB_CTX),
      w.lifecycle.activateByGrant(w.uuid(b.companyId), { days: 30, reason: 'pilot' }, TB_CTX),
    ]);
    expect([g1.applied, g2.applied].sort()).toEqual([false, true]);
    expect(w.periods(b)).toHaveLength(1);
    expect(w.events(b, 'administrative_grant')).toHaveLength(1);
  });

  it('approve, grant, extend, set the period and reinstate each run what a trial’s end owes the business, after they commit', async () => {
    const spy = jest.spyOn(TrialEndRoll.prototype, 'applyIfDue').mockResolvedValue('nothing_due');
    const company = uuidToBin(COMPANY);
    const called = () => spy.mock.calls.map(([id]) => (id as Buffer).equals(company));

    await makeWorld('pending_activation').service.approve(COMPANY, { months: 1 }, CTX);
    expect(called()).toEqual([true]);
    await makeWorld('pending_activation').service.activateByGrant(COMPANY, { days: 10, reason: 'pilot' }, CTX);
    await makeWorld('activated', { currentPeriodEnd: new Date(Date.now() - DAY) }).service.extend(COMPANY, { months: 1 }, CTX);
    await makeWorld('activated', { currentPeriodEnd: new Date(Date.now() + DAY) }).service.setPeriodEnd(COMPANY, { periodEnd: new Date(Date.now() + 40 * DAY) }, CTX);
    await makeWorld('suspended').service.reinstate(COMPANY, {}, CTX);
    expect(called()).toEqual([true, true, true, true, true]);

    // A refusal decided under the lock writes nothing, and runs nothing after it.
    spy.mockClear();
    const refused = makeWorld('activated', { currentPeriodEnd: new Date(Date.now() + 30 * DAY) });
    await expect(refused.service.approve(COMPANY, { months: 1 }, CTX)).resolves.toMatchObject({ applied: false });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('recording a payment: a retry is not a second payment (docs/68 §4.2, BE1-05)', () => {
  function paymentWorld() {
    const sub = { id: newUuidV7Bin(), companyId: uuidToBin(COMPANY), company: { name: 'Shop', publicStoreId: 'ABCDEF1234' } };
    const payments: any[] = [];
    const audits: any[] = [];
    const same = (row: any, where: any) =>
      row.companyId.equals(where.companyId) &&
      row.reference === where.reference &&
      row.channel === where.channel &&
      row.amount.equals(where.amount) &&
      row.paidAt.getTime() === where.paidAt.getTime() &&
      (where.confirmedAt === null ? row.confirmedAt === null : row.confirmedAt !== null);
    // The subscription lock, as MySQL holds it: one transaction at a time.
    let queue: Promise<unknown> = Promise.resolve();
    const prisma: Record<string, any> = {
      subscription: { findFirst: async () => ({ ...sub }) },
      subscriptionPayment: {
        findFirst: async ({ where }: any) => payments.find((p) => same(p, where)) ?? null,
        create: async ({ data }: any) => (await new Promise((r) => setTimeout(r, 1)), payments.push(data), data),
      },
      $queryRaw: async () => [],
    };
    // The transaction client is marked, so a write can be seen to happen inside it.
    prisma.$transaction = (fn: (tx: unknown) => Promise<unknown>) => {
      const run = queue.then(() => fn({ ...prisma, inTransaction: true }));
      queue = run.catch(() => undefined);
      return run;
    };
    const record = async (e: unknown, db?: { inTransaction?: boolean }) => void audits.push({ e, inTransaction: db?.inTransaction === true });
    const service = new SubscriptionLifecycleService(prisma as never, { record } as never, {} as never, { now: () => new Date('2026-10-16T08:00:00Z') });
    return { service, payments, audits };
  }
  const body = (over: Record<string, unknown> = {}) => ({ amount: '1500', paidAt: new Date('2026-10-15T00:00:00Z'), channel: 'bank_transfer' as const, reference: 'TRX-1', confirm: true, ...over });

  it('the same submission again — its answer was lost — returns the payment already recorded and writes nothing', async () => {
    const w = paymentWorld();
    const first = await w.service.recordPayment(COMPANY, body(), CTX);
    const again = await w.service.recordPayment(COMPANY, body(), CTX);
    expect(again.payment.id.equals(first.payment.id)).toBe(true);
    expect(w.payments).toHaveLength(1);
    expect(w.audits).toHaveLength(1);
  });

  it('a replay says nothing new was recorded, so the console never answers "Done" over it (review R-2)', async () => {
    const w = paymentWorld();
    const first = await w.service.recordPayment(COMPANY, body(), CTX);
    const again = await w.service.recordPayment(COMPANY, body(), CTX);
    expect([first.applied, again.applied]).toEqual([true, false]);
  });

  it('the payment and its audit row are written in one transaction (review R-1)', async () => {
    const w = paymentWorld();
    await w.service.recordPayment(COMPANY, body(), CTX);
    expect(w.audits).toEqual([expect.objectContaining({ inTransaction: true })]);
  });

  it('ten identical submissions at once record one payment', async () => {
    const w = paymentWorld();
    const all = await Promise.all(Array.from({ length: 10 }, () => w.service.recordPayment(COMPANY, body(), CTX)));
    expect(new Set(all.map((p) => p.payment.id.toString('hex'))).size).toBe(1);
    expect(all.filter((p) => p.applied)).toHaveLength(1);
    expect(w.payments).toHaveLength(1);
  });

  it('a different reference, amount or day is another payment; without a reference each is recorded, as before', async () => {
    const w = paymentWorld();
    await w.service.recordPayment(COMPANY, body(), CTX);
    await w.service.recordPayment(COMPANY, body({ reference: 'TRX-2' }), CTX);
    await w.service.recordPayment(COMPANY, body({ amount: '1600' }), CTX);
    await w.service.recordPayment(COMPANY, body({ paidAt: new Date('2026-10-16T00:00:00Z') }), CTX);
    await w.service.recordPayment(COMPANY, body({ reference: undefined }), CTX);
    await w.service.recordPayment(COMPANY, body({ reference: undefined }), CTX);
    expect(w.payments).toHaveLength(6);
  });
});
