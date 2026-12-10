import { BadRequestException, Inject, Optional, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { binToUuid, newUuidV7Bin, uuidToBin } from '../../common/utils/uuid.util';
import { BranchEntitlementService } from '../../entitlement/branch-entitlement.service';
import { CLOCK, type Clock } from '../../entitlement/clock';
import { activatePendingBranchesTx } from '../../platform/branch-activation';
import { parseAppleProduct } from '../apple-products';
import { seatTerm, type SeatTerm } from '../apple-seat-terms';
import { addMonths } from '../../entitlement/branch-rules';
import { OFFER_MONTHS } from '../period-offers';
import { grantMode, sandboxCoverageApplies, SANDBOX_MAX_DAYS_DEFAULT } from './grant-mode';
import { coverageOf, heldSeatsOf, HELD_SEAT_REASON, reconsiderHeldSeatsTx, writeSeatTx } from './held-seats';
import { APPLE_VERIFIER, type AppleVerifier, type VerifiedTransaction } from './apple-verifier';
import { APPLE_HISTORY, type AppleHistory } from './apple-history';

/** How long the app may START a purchase with an intent's token. It never limits delivery: a charge Apple makes later (Ask to Buy, pending payment, app killed) is still granted. */
export const INTENT_TTL_MS = 24 * 60 * 60_000;

export { grantMode, SANDBOX_MAX_DAYS_DEFAULT } from './grant-mode';

/** 0141: Apple seats go on sale only when this is set (after the late-delivery recovery is approved, docs/128 §2). */
/** A held seat purchase: after this long, Plans reminds the Owner they can ask Apple for a refund (it is offered from the first moment). */
export const HELD_REMINDER_MS = 30 * 86_400_000;

/** The cap a Sandbox purchase on the production server gets from now (APPLE_SANDBOX_MAX_DAYS). */
function grantModeCap(now: Date): Date {
  const days = Number(process.env.APPLE_SANDBOX_MAX_DAYS) > 0 ? Number(process.env.APPLE_SANDBOX_MAX_DAYS) : SANDBOX_MAX_DAYS_DEFAULT;
  return new Date(now.getTime() + days * 86_400_000);
}

export function seatsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.APPLE_SEATS_ENABLED === '1';
}

export type IntentTarget = { kind: 'store'; branchId: string } | { kind: 'store_request'; requestId: string } | { kind: 'seat'; branchId: string };

export interface TransactionOutcome {
  transactionId: string;
  status: 'granted' | 'refunded' | 'rejected';
  rejectReason?: string | null;
  /** True only for the call that granted it; a retry, a restore or a notification finds it already granted. */
  fresh: boolean;
}

/**
 * Apple In-App Purchase, server side (docs/123; D1: non-renewing subscriptions).
 *
 * 1. The app asks for an intent: which product for which store (or waiting store request). The server checks the
 *    product matches the store's activity and returns a fresh `appAccountToken`.
 * 2. The app buys with that token. Apple's signed transaction comes back to `recordTransaction` from the app, from a
 *    restore, or from an App Store Server Notification — in any order, any number of times.
 * 3. The transaction is verified by signature, recorded once by its `transactionId`, and grants exactly one period
 *    (`branch_periods.apple_transaction_id` is unique). A transaction with no matching intent is recorded as rejected
 *    and grants nothing; the app then shows "contact support" rather than charging twice.
 *
 * Seats (target `seat`, D3/D4): one seat per purchase, dated from its grant for the product's months, offered and
 * granted only when the store's paid coverage contains the whole term (`apple-seat-terms.ts`). Selling them waits for
 * `APPLE_SEATS_ENABLED=1`. A late delivery that no longer fits is **held** (R1, `held-seats.ts`): shown to the Owner at
 * once with what renewal would start it and how to ask Apple for a refund, and granted for its full term, once, as soon
 * as the store's coverage changes enough — or refunded, which is final.
 */
@Injectable()
export class ApplePurchaseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly branches: BranchEntitlementService,
    @Inject(APPLE_VERIFIER) private readonly verifier: AppleVerifier,
    @Inject(CLOCK) private readonly clock: Clock,
    @Optional() @Inject(APPLE_HISTORY) private readonly history: AppleHistory | null = null,
  ) {}

  async createIntent(companyId: Buffer, userId: string, productId: string, target: IntentTarget): Promise<{ appAccountToken: string; expiresAt: string; seat?: { startsAt: string; endsAt: string } }> {
    const product = parseAppleProduct(productId);
    if (!product) throw new BadRequestException('unknown_product');
    if ((target.kind === 'seat') !== (product.kind === 'seat')) throw new BadRequestException('product_target_mismatch');

    let targetId: Buffer;
    let term: SeatTerm | null = null;
    if (target.kind === 'seat' && product.kind === 'seat') {
      if (!seatsEnabled()) throw new BadRequestException('seats_not_available');
      targetId = uuidToBin(target.branchId);
      const b = await this.prisma.branch.findFirst({ where: { id: targetId, companyId, type: 'store', deletedAt: null }, select: { id: true } });
      if (!b) throw new NotFoundException('store_not_found');
      term = (await this.seatTermsFor(targetId, this.clock.now())).find((t) => t.months === product.months)!;
      if (!term.eligible) throw new BadRequestException('store_renewal_required');
    } else if (target.kind === 'store' && product.kind === 'store') {
      targetId = uuidToBin(target.branchId);
      const b = await this.prisma.branch.findFirst({ where: { id: targetId, companyId, type: 'store', deletedAt: null }, select: { activity: true } });
      if (!b) throw new NotFoundException('store_not_found');
      if (b.activity !== product.activity) throw new BadRequestException('product_activity_mismatch');
    } else if (target.kind === 'store_request' && product.kind === 'store') {
      targetId = uuidToBin(target.requestId);
      const r = await this.prisma.seatAllocation.findFirst({
        where: { id: targetId, companyId, kind: 'store', status: 'pending_payment', replacesBranchId: null },
        select: { activityTo: true },
      });
      if (!r) throw new NotFoundException('request_not_found');
      if ((r.activityTo ?? 'electronics') !== product.activity) throw new BadRequestException('product_activity_mismatch');
    } else {
      throw new BadRequestException('product_target_mismatch');
    }

    const now = this.clock.now();
    const appAccountToken = randomUUID();
    const expiresAt = new Date(now.getTime() + INTENT_TTL_MS);
    await this.prisma.applePurchaseIntent.create({
      data: { id: newUuidV7Bin(), companyId, userId: uuidToBin(userId), appAccountToken, productId, targetKind: target.kind, targetId, months: product.months, createdAt: now, expiresAt },
    });
    return {
      appAccountToken,
      expiresAt: expiresAt.toISOString(),
      ...(term ? { seat: { startsAt: term.startsAt.toISOString(), endsAt: term.endsAt.toISOString() } } : {}),
    };
  }

  /**
   * The seat durations for one store, each with its exact dates and whether the store's coverage contains it, and every
   * held seat purchase (R1) with why it has not started, what renewal would start it, and the refund guidance.
   */
  async seatOffers(companyId: Buffer, branchId: string) {
    const id = uuidToBin(branchId);
    const b = await this.prisma.branch.findFirst({ where: { id, companyId, type: 'store', deletedAt: null }, select: { id: true } });
    if (!b) throw new NotFoundException('store_not_found');
    const now = this.clock.now();
    const paidUntil = await coverageOf(this.prisma, id, 'paid');
    const terms = await this.seatTermsFor(id, now);
    const held = await heldSeatsOf(this.prisma, companyId, id);
    return {
      available: seatsEnabled(),
      paidUntil: paidUntil?.toISOString() ?? null,
      offers: terms.map((t) => ({
        months: t.months, startsAt: t.startsAt.toISOString(), endsAt: t.endsAt.toISOString(), eligible: t.eligible, reason: t.reason,
        ...(t.coverage ? { coverage: t.coverage } : {}),
      })),
      held: held.map((h) => {
        // What would start it: coverage reaching the end of a full term counted from now.
        const startsIfNow = now;
        const endsIfNow = addMonths(now, h.months);
        return {
          transactionId: h.transactionId,
          productId: `mr.tsxmr.dukanerp.seat.${h.months}m`,
          months: h.months,
          purchasedAt: h.purchaseDate.toISOString(),
          heldSince: h.heldSince.toISOString(),
          reason: 'store_coverage_too_short' as const,
          // The store must be paid at least until this instant for the seat to start now; it then runs these dates.
          requiredPaidUntil: endsIfNow.toISOString(),
          wouldRun: { startsAt: startsIfNow.toISOString(), endsAt: endsIfNow.toISOString() },
          refundAvailable: true,
          refundReminder: now.getTime() - h.heldSince.getTime() >= HELD_REMINDER_MS,
        };
      }),
    };
  }

  /**
   * Each seat duration against the coverage a purchase from this server could use: paid time, and — on the production
   * server accepting App Review's Sandbox purchases — Sandbox access with the same cap a Sandbox store gets.
   */
  private async seatTermsFor(branchId: Buffer, now: Date): Promise<Array<SeatTerm & { coverage: 'paid' | 'sandbox' | null }>> {
    const paid = await coverageOf(this.prisma, branchId, 'paid');
    const sandbox = sandboxCoverageApplies() ? await coverageOf(this.prisma, branchId, 'sandbox') : null;
    const cap = sandboxCoverageApplies() ? grantModeCap(now) : null;
    return OFFER_MONTHS.map((m) => {
      const p = seatTerm(m, now, paid);
      if (p.eligible || !sandbox) return { ...p, coverage: p.eligible ? ('paid' as const) : null };
      const sb = seatTerm(m, now, sandbox, cap);
      return sb.eligible ? { ...sb, coverage: 'sandbox' as const } : { ...p, coverage: null };
    });
  }

  /**
   * From the app — a purchase, an unfinished transaction found at launch, or a restore: the JWS Apple gave it.
   * `companyId` is the caller's business. A purchase that belongs to another business is never granted to the caller
   * (the grant always follows the intent) and its details are not disclosed: the outcome is only `not_yours`.
   */
  async submitSignedTransaction(companyId: Buffer, signedTransaction: string): Promise<TransactionOutcome | { status: 'not_yours'; fresh: false }> {
    const t = await this.verifier.verifyTransaction(signedTransaction);
    const out = await this.recordTransaction(t);
    const row = await this.prisma.appleTransaction.findUnique({ where: { transactionId: t.transactionId }, select: { companyId: true } });
    if (row?.companyId && !row.companyId.equals(companyId)) return { status: 'not_yours', fresh: false };
    return out;
  }

  /**
   * Restore (docs/123 §Restore): the app sends every signed transaction StoreKit still holds. Each is recorded once;
   * those already granted come back `fresh: false`, another business's come back `not_yours`. Access itself never
   * depends on this call: it lives on the Dukan account (server records), so a reinstall, another device or signing
   * back in shows the same stores without restoring anything.
   */
  async restore(companyId: Buffer, signedTransactions: string[]) {
    const results: Array<{ transactionId?: string; status: string; fresh: boolean }> = [];
    for (const jws of signedTransactions) {
      try {
        results.push(await this.submitSignedTransaction(companyId, jws));
      } catch (e) {
        results.push({ status: e instanceof BadRequestException ? 'invalid' : 'error', fresh: false });
      }
    }
    return { results, purchases: await this.listForCompany(companyId) };
  }

  /**
   * Restore from Apple's own history (server to server), for what the device no longer holds: older purchases of the
   * same product, a new phone, a reinstall. Anchored on a transaction already recorded for THIS business, so a caller
   * can only ever ask about their own Apple account's history; any transaction in it that belongs to another business
   * stays theirs and is reported only as `not_yours`.
   */
  async restoreFromApple(companyId: Buffer, anchorTransactionId?: string) {
    if (!this.history) return { available: false as const, results: [], purchases: await this.listForCompany(companyId) };
    const anchor = await this.prisma.appleTransaction.findFirst({
      where: { companyId, ...(anchorTransactionId ? { transactionId: anchorTransactionId } : {}) },
      orderBy: { createdAt: 'desc' },
      select: { transactionId: true },
    });
    if (!anchor) throw new NotFoundException('no_apple_purchase_on_record');
    const signed = await this.history.signedTransactionsOf(anchor.transactionId);
    return { available: true as const, ...(await this.restore(companyId, signed)) };
  }

  /**
   * Records a verified transaction once and grants its period once. Safe to call again with the same transaction.
   *
   * A transaction recorded as `rejected` is looked at again on every later delivery (app, restore, notification,
   * support): a charged purchase is never refused for good because of the moment it arrived. A granted or refunded
   * one is final and is only reported.
   */
  async recordTransaction(t: VerifiedTransaction, attempt = 1): Promise<TransactionOutcome> {
    const known = await this.prisma.appleTransaction.findUnique({ where: { transactionId: t.transactionId } });
    if (known && known.status !== 'rejected') return { transactionId: t.transactionId, status: known.status, rejectReason: known.rejectReason, fresh: false };
    try {
      return await this.prisma.$transaction((tx) => this.grantTx(tx, t, known?.id ?? null));
    } catch (e) {
      // A concurrent delivery of the same purchase: either it recorded first (unique transaction_id / apple period), or
      // MySQL chose this one as the deadlock victim on the store's row lock (P2034). Look again: theirs stands.
      if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === 'P2002' || e.code === 'P2034') && attempt < 3) {
        return this.recordTransaction(t, attempt + 1);
      }
      throw e;
    }
  }

  private async grantTx(tx: Prisma.TransactionClient, t: VerifiedTransaction, rejectedRowId: Buffer | null): Promise<TransactionOutcome> {
    const now = this.clock.now();
    if (rejectedRowId) {
      // Serialise re-evaluations of one rejected row; a granted one meanwhile is reported as it is.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM apple_transactions WHERE id = ${rejectedRowId} FOR UPDATE`);
      const row = await tx.appleTransaction.findUniqueOrThrow({ where: { id: rejectedRowId } });
      if (row.status !== 'rejected') return { transactionId: t.transactionId, status: row.status, rejectReason: row.rejectReason, fresh: false };
    }
    const base = {
      transactionId: t.transactionId,
      originalTransactionId: t.originalTransactionId,
      productId: t.productId,
      environment: t.environment,
      appAccountToken: t.appAccountToken ?? null,
      purchaseDate: t.purchaseDate,
    };
    const write = async (data: { intentId: Buffer | null; companyId: Buffer | null; status: 'granted' | 'rejected'; rejectReason: string | null; grantedAt: Date | null }) => {
      if (rejectedRowId) await tx.appleTransaction.update({ where: { id: rejectedRowId }, data: { ...base, ...data } });
      else await tx.appleTransaction.create({ data: { id: newUuidV7Bin(), ...base, ...data, createdAt: now } });
    };
    const reject = async (reason: string, intentId: Buffer | null = null, companyId: Buffer | null = null): Promise<TransactionOutcome> => {
      await write({ intentId, companyId, status: 'rejected', rejectReason: reason, grantedAt: null });
      return { transactionId: t.transactionId, status: 'rejected', rejectReason: reason, fresh: true };
    };

    // Refunded before we ever saw it: nothing to grant, and nothing to take back.
    if (t.revocationDate) return reject('revoked_before_grant');
    const product = parseAppleProduct(t.productId);
    if (!product) return reject('unknown_product');
    // The token is the only binding between Apple's purchase and a Dukan business and store. Without a matching intent
    // the purchase is held for support (who can see it in the console), never guessed onto a business.
    if (!t.appAccountToken) return reject('no_account_token');
    const intent = await tx.applePurchaseIntent.findUnique({ where: { appAccountToken: t.appAccountToken.toLowerCase() } });
    if (!intent) return reject('no_intent');
    if (intent.productId !== t.productId) return reject('product_mismatch', intent.id, intent.companyId);
    const mode = grantMode(t.environment, now);
    if (mode.kind === 'refused') return reject('sandbox_not_accepted', intent.id, intent.companyId);
    const sandbox = mode.kind === 'sandbox' ? { sandbox: { maxUntil: mode.maxUntil } } : {};
    // No expiry check here (docs/123 §Late purchases): `expiresAt` limits how long the app may START a purchase with a
    // token, not when Apple may deliver the charge. Ask to Buy approvals, pending payments, a killed app and a phone
    // offline for days all deliver after it, with Apple's purchaseDate as the charge date. Nor is a second charge on an
    // already-used intent refused: it is a separate payment for the same store, and is granted as one.

    const actor = `apple:${t.transactionId}`;
    const paid = (branchId: Buffer) =>
      this.branches.applyPaidTx(tx, { companyId: intent.companyId, branchId, months: intent.months, amount: null, paymentId: null, proofId: null, actor, now, appleTransactionId: t.transactionId, ...sandbox });

    if (intent.targetKind === 'store') {
      const store = await tx.branch.findFirst({ where: { id: intent.targetId, companyId: intent.companyId, type: 'store' }, select: { id: true } });
      if (!store) return reject('store_not_found', intent.id, intent.companyId);
      await paid(store.id);
    } else if (intent.targetKind === 'store_request') {
      const request = await tx.seatAllocation.findFirst({ where: { id: intent.targetId, companyId: intent.companyId, kind: 'store' }, select: { status: true, branchId: true } });
      if (request?.status === 'pending_payment') {
        const sub = await tx.subscription.findFirst({ where: { companyId: intent.companyId }, select: { id: true } });
        if (!sub) return reject('no_subscription', intent.id, intent.companyId);
        const opened = await activatePendingBranchesTx(tx, {
          companyId: intent.companyId, subscriptionId: sub.id, paymentId: null, proofId: null, months: intent.months, actor,
          reference: `Apple ${t.transactionId}`, now, branches: this.branches, onlyRequestId: intent.targetId, appleTransactionId: t.transactionId, ...sandbox,
        });
        if (opened.length === 0) return reject('request_not_opened', intent.id, intent.companyId);
      } else if (request?.status === 'paid' && request.branchId) {
        // Opened meanwhile by another payment (a website payment, or a delivery of this same purchase that lost a race
        // already handled above): the customer was still charged, so the months go to the store the request became.
        await paid(request.branchId);
      } else {
        return reject('request_not_payable', intent.id, intent.companyId);
      }
    } else {
      // A seat (D3): one per purchase, dated from now, inside the store's coverage as it stands now — paid time, or
      // Sandbox access (capped the same way) for a Sandbox purchase on the production server.
      const store = await tx.branch.findFirst({ where: { id: intent.targetId, companyId: intent.companyId, type: 'store', deletedAt: null }, select: { id: true } });
      if (!store) return reject('store_not_found', intent.id, intent.companyId);
      const sub = await tx.subscription.findFirst({ where: { companyId: intent.companyId }, select: { id: true } });
      if (!sub) return reject('no_subscription', intent.id, intent.companyId);
      await tx.$queryRaw(Prisma.sql`SELECT id FROM branch_entitlements WHERE branch_id = ${store.id} FOR UPDATE`);
      const seat = parseAppleProduct(intent.productId);
      if (!seat || seat.kind !== 'seat') return reject('product_mismatch', intent.id, intent.companyId);
      const kind = mode.kind === 'sandbox' ? 'sandbox' : 'paid';
      const term = seatTerm(seat.months, now, await coverageOf(tx, store.id, kind), mode.kind === 'sandbox' ? mode.maxUntil : null);
      // R1: the store's coverage changed between the sheet and the charge. Held — shown to the Owner, and granted for
      // its full term the moment the coverage allows it (held-seats.ts), or refunded.
      if (!term.eligible) return reject(HELD_SEAT_REASON, intent.id, intent.companyId);
      await writeSeatTx(tx, { companyId: intent.companyId, subscriptionId: sub.id, branchId: store.id, transactionId: t.transactionId, term, sandbox: kind === 'sandbox', actor, now });
    }

    await tx.applePurchaseIntent.update({ where: { id: intent.id }, data: { usedAt: intent.usedAt ?? now } });
    await write({ intentId: intent.id, companyId: intent.companyId, status: 'granted', rejectReason: null, grantedAt: now });
    return { transactionId: t.transactionId, status: 'granted', fresh: true };
  }

  /**
   * Apple refunded or revoked a purchase. The transaction and its period are marked refunded, once.
   *
   * Whether the store's paid-until date moves back is decision D5 (docs/123), still open: until it is settled the
   * period stays in force and the refund is recorded for the administrator to act on.
   */
  async recordRefund(transactionId: string, at: Date): Promise<'refunded' | 'already' | 'unknown'> {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.appleTransaction.findUnique({ where: { transactionId } });
      if (!row) return 'unknown';
      if (row.status === 'refunded') return 'already';
      await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'refunded', refundedAt: at } });
      await tx.branchPeriod.updateMany({ where: { appleTransactionId: transactionId, refundedAt: null }, data: { refundedAt: at } });
      return 'refunded';
    });
  }

  /** A refund Apple reversed: the purchase stands again. */
  async recordRefundReversed(transactionId: string): Promise<'reinstated' | 'unknown' | 'not_refunded'> {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.appleTransaction.findUnique({ where: { transactionId } });
      if (!row) return 'unknown';
      if (row.status !== 'refunded') return 'not_refunded';
      // Refunded while held (never granted): it goes back to held, never to granted without a seat — and is looked at
      // again at once against the store's coverage as it stands.
      if (!row.grantedAt && row.rejectReason === HELD_SEAT_REASON) {
        await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'rejected', refundedAt: null } });
        const intent = row.intentId ? await tx.applePurchaseIntent.findUnique({ where: { id: row.intentId }, select: { companyId: true, targetId: true } }) : null;
        if (intent) await reconsiderHeldSeatsTx(tx, { companyId: intent.companyId, branchId: intent.targetId, now: this.clock.now() });
        return 'reinstated';
      }
      await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'granted', refundedAt: null } });
      await tx.branchPeriod.updateMany({ where: { appleTransactionId: transactionId }, data: { refundedAt: null } });
      return 'reinstated';
    });
  }

  /**
   * The app's "Restore purchases": the device's transactions first — any one of them, once verified and recorded for
   * this business, is the first trusted transaction — then Apple's history anchored on it. Works when nothing was ever
   * saved on our server (Apple charged, the app was killed before it could tell us).
   */
  async restoreAll(companyId: Buffer, signedTransactions: string[]) {
    const fromDevice = await this.restore(companyId, signedTransactions);
    if (fromDevice.purchases.length === 0) return { device: fromDevice.results, apple: null, purchases: fromDevice.purchases };
    const fromApple = await this.restoreFromApple(companyId);
    return { device: fromDevice.results, apple: { available: fromApple.available, results: fromApple.results }, purchases: fromApple.purchases };
  }

  /** App Store Server Notifications V2: recorded once by UUID, then acted on. */
  async handleNotification(signedPayload: string): Promise<{ outcome: string }> {
    const n = await this.verifier.verifyNotification(signedPayload);
    const now = this.clock.now();
    try {
      await this.prisma.appleNotification.create({
        data: { id: newUuidV7Bin(), notificationUuid: n.notificationUUID, notificationType: n.notificationType, subtype: n.subtype ?? null, environment: n.environment, transactionId: n.transaction?.transactionId ?? null, receivedAt: now },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const prior = await this.prisma.appleNotification.findUnique({ where: { notificationUuid: n.notificationUUID } });
        if (prior?.processedAt) return { outcome: 'duplicate' };
      } else throw e;
    }

    let outcome: string;
    const t = n.transaction;
    switch (n.notificationType) {
      case 'ONE_TIME_CHARGE':
        outcome = t ? (await this.recordTransaction(t)).status : 'no_transaction';
        break;
      case 'REFUND':
      case 'REVOKE':
        outcome = t ? await this.recordRefund(t.transactionId, t.revocationDate ?? now) : 'no_transaction';
        break;
      case 'REFUND_REVERSED':
        outcome = t ? await this.recordRefundReversed(t.transactionId) : 'no_transaction';
        break;
      case 'TEST':
        outcome = 'test';
        break;
      default:
        outcome = 'ignored';
    }
    await this.prisma.appleNotification.update({ where: { notificationUuid: n.notificationUUID }, data: { processedAt: this.clock.now(), outcome } });
    return { outcome };
  }

  /** What this business bought through Apple, newest first: the app's "Purchases" list and support's first look. */
  async listForCompany(companyId: Buffer) {
    const rows = await this.prisma.appleTransaction.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 100 });
    return rows.map((r) => ({
      transactionId: r.transactionId,
      productId: r.productId,
      status: r.status,
      rejectReason: r.rejectReason,
      purchaseDate: r.purchaseDate.toISOString(),
      intentId: r.intentId ? binToUuid(r.intentId) : null,
    }));
  }
}
