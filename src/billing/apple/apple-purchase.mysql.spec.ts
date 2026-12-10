import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { HashingService } from '../../common/security/hashing.service';
import { binToUuid, newUuidV7Bin, uuidToBin } from '../../common/utils/uuid.util';
import { BranchEntitlementService } from '../../entitlement/branch-entitlement.service';
import { addMonths } from '../../entitlement/branch-rules';
import { RegistrationService } from '../../platform/registration.service';
import { seatCensus } from '../../entitlement/seat-census';
import { seatProductId, storeProductId } from '../apple-products';
import { ApplePurchaseService } from './apple-purchase.service';
import type { VerifiedNotification, VerifiedTransaction } from './apple-verifier';

/**
 * Apple In-App Purchase (0139; docs/123) on real MySQL: a store bought through Apple gets one period, however many
 * times the purchase arrives (app, restore, notification, two at once); a waiting store request opens once; a refund
 * is recorded once; someone else's token or a mismatched product grants nothing.
 */
const url = process.env.PROVISIONING_ROOT_URL;
const suite = url ? describe : describe.skip;

suite('Apple purchases on MySQL', () => {
  const root = url ? new PrismaClient({ datasources: { db: { url } } }) : (null as unknown as PrismaClient);
  const db = root as never;
  const now = new Date();
  const clock = { now: () => now };
  const registration = url ? new RegistrationService(db, new HashingService(), clock as never) : (null as never);
  const branches = url ? new BranchEntitlementService(db, clock) : (null as never);
  // Signatures are the library's job and are tested by Apple; here the verifier hands back what a signed payload holds.
  const signed = new Map<string, VerifiedTransaction | VerifiedNotification>();
  const verifier = {
    verifyTransaction: async (jws: string) => signed.get(jws) as VerifiedTransaction,
    verifyNotification: async (p: string) => signed.get(p) as VerifiedNotification,
  };
  const apple = url ? new ApplePurchaseService(db, branches, verifier, clock as never) : (null as never);
  afterAll(() => root?.$disconnect());

  let seq = 0;
  async function business() {
    const key = randomUUID().replace(/-/g, '').slice(0, 10);
    const made = await registration.register({
      idempotencyKey: `spec:${key}`, ownerName: 'Owner', businessName: `Shop ${key}`, branchName: 'Main',
      phone: `+2224${(Date.now() + seq++).toString().slice(-7)}`, password: 'unusable-password-for-the-spec', language: 'en', actor: 'spec', trialEligible: true,
    } as never);
    const id = uuidToBin(made.companyId);
    const first = (await root.branch.findFirstOrThrow({ where: { companyId: id, type: 'store' } })).id;
    const owner = (await root.user.findFirstOrThrow({ where: { companyId: id } })).id;
    return { id, first, owner: binToUuid(owner) };
  }
  function purchase(token: string, productId: string, over: Partial<VerifiedTransaction> = {}): VerifiedTransaction {
    const id = `2000${Date.now()}${seq++}`;
    return { transactionId: id, originalTransactionId: id, productId, appAccountToken: token, purchaseDate: now, environment: 'Sandbox', ...over };
  }

  it('a store bought through Apple: one period, whatever the number of deliveries', async () => {
    const b = await business();
    const product = storeProductId('electronics', 3);
    const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
    const t = purchase(appAccountToken, product);
    signed.set('jws-1', t);

    // The app, a restore and Apple's notification, two of them at the same moment.
    const results = await Promise.all([apple.submitSignedTransaction(b.id, 'jws-1'), apple.recordTransaction(t)]);
    expect(results.map((r) => r.status)).toEqual(['granted', 'granted']);
    expect(results.filter((r) => r.fresh)).toHaveLength(1);
    signed.set('note-1', { notificationUUID: randomUUID(), notificationType: 'ONE_TIME_CHARGE', environment: 'Sandbox', transaction: t });
    await expect(apple.handleNotification('note-1')).resolves.toEqual({ outcome: 'granted' });
    await expect(apple.handleNotification('note-1')).resolves.toEqual({ outcome: 'duplicate' });

    const periods = await root.branchPeriod.findMany({ where: { branchId: b.first, source: 'apple' } });
    expect(periods).toHaveLength(1);
    expect(periods[0]).toMatchObject({ appleTransactionId: t.transactionId, months: 3 });
    const ent = await root.branchEntitlement.findUniqueOrThrow({ where: { branchId: b.first } });
    expect(ent.paidUntil!.getTime()).toBe(periods[0].endsAt!.getTime());
    expect(await root.appleTransaction.count({ where: { transactionId: t.transactionId } })).toBe(1);
  });

  it('a second purchase for the same store follows on from the first', async () => {
    const b = await business();
    const product = storeProductId('electronics', 1);
    const buy = async () => {
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
      return apple.recordTransaction(purchase(appAccountToken, product));
    };
    await buy();
    await buy();
    const periods = await root.branchPeriod.findMany({ where: { branchId: b.first, source: 'apple' }, orderBy: { startsAt: 'asc' } });
    expect(periods).toHaveLength(2);
    expect(periods[1].startsAt.getTime()).toBe(periods[0].endsAt!.getTime());
    expect(periods[1].endsAt!.getTime()).toBe(addMonths(periods[0].endsAt!, 1).getTime());
  });

  it('a waiting store request opens once, and only that one', async () => {
    const b = await business();
    const sub = await root.subscription.findFirstOrThrow({ where: { companyId: b.id } });
    const request = async (label: string) => {
      const id = newUuidV7Bin();
      await root.seatAllocation.create({
        data: { id, companyId: b.id, subscriptionId: sub.id, kind: 'store', status: 'pending_payment', label, activityTo: 'money_agent', monthlyAmount: 300, requestedBy: 'spec' },
      });
      return id;
    };
    const wanted = await request('Ksar');
    const other = await request('Port');
    const product = storeProductId('money_agent', 12);
    const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store_request', requestId: binToUuid(wanted) });
    const t = purchase(appAccountToken, product);
    await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: true });
    await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: false });

    const opened = await root.seatAllocation.findUniqueOrThrow({ where: { id: wanted } });
    expect(opened.status).toBe('paid');
    expect((await root.seatAllocation.findUniqueOrThrow({ where: { id: other } })).status).toBe('pending_payment');
    const period = await root.branchPeriod.findFirstOrThrow({ where: { appleTransactionId: t.transactionId } });
    expect(period.branchId.equals(opened.branchId!)).toBe(true);
    expect(period.months).toBe(12);
  });

  it('a product for another activity is refused before the sheet opens', async () => {
    const b = await business();
    await expect(apple.createIntent(b.id, b.owner, storeProductId('both', 1), { kind: 'store', branchId: binToUuid(b.first) })).rejects.toThrow('product_activity_mismatch');
  });

  it('a token from another business’s purchase never grants to the caller', async () => {
    const a = await business();
    const b = await business();
    const product = storeProductId('electronics', 1);
    const { appAccountToken } = await apple.createIntent(a.id, a.owner, product, { kind: 'store', branchId: binToUuid(a.first) });
    signed.set('jws-x', purchase(appAccountToken, product));
    await expect(apple.submitSignedTransaction(b.id, 'jws-x')).resolves.toEqual({ status: 'not_yours', fresh: false });
    expect(await root.branchPeriod.count({ where: { branchId: b.first, source: 'apple' } })).toBe(0);
  });

  it('refund and its reversal, each recorded once', async () => {
    const b = await business();
    const product = storeProductId('electronics', 1);
    const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
    const t = purchase(appAccountToken, product);
    await apple.recordTransaction(t);
    const refund = { notificationUUID: randomUUID(), notificationType: 'REFUND', environment: 'Sandbox', transaction: { ...t, revocationDate: now } };
    signed.set('refund', refund);
    await expect(apple.handleNotification('refund')).resolves.toEqual({ outcome: 'refunded' });
    expect((await root.branchPeriod.findFirstOrThrow({ where: { appleTransactionId: t.transactionId } })).refundedAt).not.toBeNull();
    signed.set('reversed', { ...refund, notificationUUID: randomUUID(), notificationType: 'REFUND_REVERSED' });
    await expect(apple.handleNotification('reversed')).resolves.toEqual({ outcome: 'reinstated' });
    expect((await root.branchPeriod.findFirstOrThrow({ where: { appleTransactionId: t.transactionId } })).refundedAt).toBeNull();
  });

  it('late delivery: charged five days after the intent expired (Ask to Buy, app killed) — granted once, to the intent’s store', async () => {
    const b = await business();
    const product = storeProductId('electronics', 1);
    const { appAccountToken, expiresAt } = await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
    const late = purchase(appAccountToken, product, { purchaseDate: new Date(new Date(expiresAt).getTime() + 5 * 86_400_000) });
    await expect(apple.recordTransaction(late)).resolves.toMatchObject({ status: 'granted', fresh: true });
    await expect(apple.recordTransaction(late)).resolves.toMatchObject({ status: 'granted', fresh: false });
    expect(await root.branchPeriod.count({ where: { branchId: b.first, source: 'apple' } })).toBe(1);
  });

  it('a store request opened by a website payment before Apple delivered: the charge still goes to that store, once', async () => {
    const b = await business();
    const sub = await root.subscription.findFirstOrThrow({ where: { companyId: b.id } });
    const requestId = newUuidV7Bin();
    await root.seatAllocation.create({ data: { id: requestId, companyId: b.id, subscriptionId: sub.id, kind: 'store', status: 'pending_payment', label: 'Tarhil', activityTo: 'electronics', monthlyAmount: 600, requestedBy: 'spec' } });
    const product = storeProductId('electronics', 1);
    const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store_request', requestId: binToUuid(requestId) });
    // Meanwhile the Owner paid on the website (Bankily) and the request opened.
    const { activatePendingBranchesTx } = await import('../../platform/branch-activation');
    await root.$transaction((tx) => activatePendingBranchesTx(tx, { companyId: b.id, subscriptionId: sub.id, paymentId: null, proofId: newUuidV7Bin(), months: 1, actor: 'spec', reference: 'Bankily', now, branches }));
    const opened = await root.seatAllocation.findUniqueOrThrow({ where: { id: requestId } });
    const t = purchase(appAccountToken, product);
    await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted' });
    const periods = await root.branchPeriod.findMany({ where: { branchId: opened.branchId! }, orderBy: { startsAt: 'asc' } });
    expect(periods.map((p) => p.source)).toEqual(['payment', 'apple']);
    expect(periods[1].startsAt.getTime()).toBe(periods[0].endsAt!.getTime());
  });

  describe('restore (docs/123 §Restore)', () => {
    async function bought() {
      const b = await business();
      const product = storeProductId('electronics', 3);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
      const t = purchase(appAccountToken, product);
      const jws = `jws-` + t.transactionId;
      signed.set(jws, t);
      await apple.submitSignedTransaction(b.id, jws);
      return { b, t, jws };
    }
    const access = async (companyId: Buffer, branchId: Buffer) => (await branches.stateOf(companyId, branchId))?.state;

    it('reinstall, another device, or signing back in: access is on the account — unchanged, nothing to restore', async () => {
      const { b } = await bought();
      const before = await access(b.id, b.first);
      // A new device has no StoreKit transactions to send; the server already knows.
      const r = await apple.restore(b.id, []);
      expect(r.results).toEqual([]);
      expect(r.purchases).toHaveLength(1);
      expect(await access(b.id, b.first)).toBe(before);
    });

    it('restoring the same transactions again grants nothing more', async () => {
      const { b, jws, t } = await bought();
      const r = await apple.restore(b.id, [jws, jws]);
      expect(r.results.map((x) => [x.status, x.fresh])).toEqual([['granted', false], ['granted', false]]);
      expect(await root.branchPeriod.count({ where: { appleTransactionId: t.transactionId } })).toBe(1);
    });

    it('another business’s transactions in a restore are reported only as not_yours, and grant nothing', async () => {
      const { jws, t } = await bought();
      const other = await business();
      const r = await apple.restore(other.id, [jws, 'forged']);
      expect(r.results[0]).toEqual({ status: 'not_yours', fresh: false });
      expect(r.results[1].status).not.toBe('granted');
      expect(r.purchases).toEqual([]);
      expect(await root.branchPeriod.count({ where: { branchId: other.first, source: 'apple' } })).toBe(0);
      expect(await root.branchPeriod.count({ where: { appleTransactionId: t.transactionId } })).toBe(1);
    });

    it('Apple’s history: anchored on this business’s own record, it recovers a purchase the device lost', async () => {
      const { b, t } = await bought();
      // A second purchase of the same product that never reached us (StoreKit keeps only the latest one).
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, t.productId, { kind: 'store', branchId: binToUuid(b.first) });
      const lost = purchase(appAccountToken, t.productId);
      signed.set('h-1', t);
      signed.set('h-2', lost);
      const withHistory = new ApplePurchaseService(db, branches, verifier, clock as never, { signedTransactionsOf: async (anchor: string) => (anchor === t.transactionId ? ['h-1', 'h-2'] : []) });
      const r = await withHistory.restoreFromApple(b.id);
      expect(r.results.map((x) => [x.status, x.fresh])).toEqual([['granted', false], ['granted', true]]);
      expect(await root.branchPeriod.count({ where: { branchId: b.first, source: 'apple' } })).toBe(2);
      // A business with no Apple purchase on record cannot ask about anyone’s history.
      const other = await business();
      await expect(withHistory.restoreFromApple(other.id)).rejects.toThrow('no_apple_purchase_on_record');
    });
  });

  it('terminated app: Apple charged, nothing ever reached our server — the device gives the first trusted transaction, then Apple history recovers the rest', async () => {
    const b = await business();
    const product = storeProductId('electronics', 1);
    // Two purchases of the same product; the app was killed after each charge, before telling the server.
    const first = purchase((await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) })).appAccountToken, product);
    const second = purchase((await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) })).appAccountToken, product);
    expect(await root.appleTransaction.count({ where: { companyId: b.id } })).toBe(0);
    signed.set('dev-latest', second);
    signed.set('hist-1', first);
    signed.set('hist-2', second);
    const asked: string[] = [];
    const withHistory = new ApplePurchaseService(db, branches, verifier, clock as never, {
      signedTransactionsOf: async (anchor: string) => {
        asked.push(anchor);
        return ['hist-1', 'hist-2'];
      },
    });
    // StoreKit’s currentEntitlements holds only the LATEST transaction of the product: that is all the device can send.
    const r = await withHistory.restoreAll(b.id, ['dev-latest']);
    // 1. The device’s transaction is verified, matched to this business by its token, and granted: the first trusted record.
    expect(r.device).toEqual([{ transactionId: second.transactionId, status: 'granted', fresh: true }]);
    // 2. Apple’s history is asked, anchored on that record — never on a transaction the caller merely named.
    expect(asked).toEqual([second.transactionId]);
    // 3. The older purchase the device no longer shows is recovered; the latest is not granted twice.
    expect(r.apple!.results.map((x) => [x.transactionId, x.status, x.fresh])).toEqual([
      [first.transactionId, 'granted', true],
      [second.transactionId, 'granted', false],
    ]);
    expect(await root.branchPeriod.count({ where: { branchId: b.first, source: 'apple' } })).toBe(2);
  });

  it('terminated app, and the device holds nothing either: Apple’s ONE_TIME_CHARGE notification is the first trusted transaction', async () => {
    const b = await business();
    const product = storeProductId('electronics', 1);
    const t = purchase((await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) })).appAccountToken, product);
    signed.set('n-charge', { notificationUUID: randomUUID(), notificationType: 'ONE_TIME_CHARGE', environment: 'Sandbox', transaction: t });
    await expect(apple.handleNotification('n-charge')).resolves.toEqual({ outcome: 'granted' });
    expect((await apple.restoreAll(b.id, [])).purchases.map((x) => x.transactionId)).toEqual([t.transactionId]);
  });

  describe('Sandbox purchases on the production server (App Review; docs/123 §4.5)', () => {
    const saved = { ...process.env };
    afterEach(() => {
      for (const k of ['APPLE_ENVIRONMENT', 'APPLE_ACCEPT_SANDBOX', 'APPLE_SANDBOX_MAX_DAYS']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    async function freshSignupWithLockedStore() {
      const b = await business();
      const sub = await root.subscription.findFirstOrThrow({ where: { companyId: b.id } });
      const requestId = newUuidV7Bin();
      await root.seatAllocation.create({ data: { id: requestId, companyId: b.id, subscriptionId: sub.id, kind: 'store', status: 'pending_payment', label: 'Review Agent', activityTo: 'money_agent', monthlyAmount: 300, requestedBy: 'spec' } });
      return { ...b, sub, requestId };
    }

    it('a fresh sign-up buys a locked store with a sandbox account: it opens on Sandbox access, never paid time', async () => {
      process.env.APPLE_ENVIRONMENT = 'Production';
      process.env.APPLE_ACCEPT_SANDBOX = '1';
      const b = await freshSignupWithLockedStore();
      const product = storeProductId('money_agent', 12);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store_request', requestId: binToUuid(b.requestId) });
      const t = purchase(appAccountToken, product);
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: true });
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: false });

      const store = (await root.seatAllocation.findUniqueOrThrow({ where: { id: b.requestId } })).branchId!;
      const ent = await root.branchEntitlement.findUniqueOrThrow({ where: { branchId: store } });
      expect((await branches.stateOf(b.id, store))!.state).toBe('active');
      expect(ent.paidUntil).toBeNull();
      // Twelve months bought, fourteen days given: the cap.
      expect(ent.sandboxUntil!.getTime()).toBe(now.getTime() + 14 * 86_400_000);
      expect(await root.branchPeriod.count({ where: { branchId: store } })).toBe(0);
      expect((await root.subscription.findUniqueOrThrow({ where: { id: b.sub.id } })).currentPeriodEnd?.getTime() ?? null).toBe(b.sub.currentPeriodEnd?.getTime() ?? null);
      expect((await root.seatAllocation.findUniqueOrThrow({ where: { id: b.requestId } })).ownPaidUntil).toBeNull();

      // A real payment later starts now: Sandbox days are never a base for paid time.
      const paid = await root.$transaction((tx) => branches.applyPaidTx(tx, { companyId: b.id, branchId: store, months: 1, amount: 300, paymentId: null, proofId: newUuidV7Bin(), actor: 'spec', now }));
      expect(paid.startsAt.getTime()).toBe(now.getTime());
    });

    it('production without APPLE_ACCEPT_SANDBOX: a Sandbox purchase grants nothing, and stays open to a later delivery', async () => {
      process.env.APPLE_ENVIRONMENT = 'Production';
      const b = await freshSignupWithLockedStore();
      const product = storeProductId('money_agent', 1);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store_request', requestId: binToUuid(b.requestId) });
      const t = purchase(appAccountToken, product);
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'rejected', rejectReason: 'sandbox_not_accepted' });
      expect((await root.seatAllocation.findUniqueOrThrow({ where: { id: b.requestId } })).status).toBe('pending_payment');
      process.env.APPLE_ACCEPT_SANDBOX = '1';
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: true });
    });
  });


  describe('extra seats (D3: one per purchase, only inside the store’s paid coverage)', () => {
    const saved = process.env.APPLE_SEATS_ENABLED;
    beforeEach(() => { process.env.APPLE_SEATS_ENABLED = '1'; });
    afterAll(() => { process.env.APPLE_SEATS_ENABLED = saved; });

    /** A business whose first store is paid for `months` from now, through Apple. */
    async function paidStore(months: 1 | 3 | 12) {
      const b = await business();
      const product = storeProductId('electronics', months);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
      await apple.recordTransaction(purchase(appAccountToken, product));
      const paidUntil = (await root.branchEntitlement.findUniqueOrThrow({ where: { branchId: b.first } })).paidUntil!;
      return { ...b, paidUntil };
    }

    it('offers only the durations the paid coverage contains, with exact dates, and the server refuses the rest', async () => {
      const b = await paidStore(3);
      const view = await apple.seatOffers(b.id, binToUuid(b.first));
      expect(view.available).toBe(true);
      expect(view.paidUntil).toBe(b.paidUntil.toISOString());
      expect(view.offers.map((o) => [o.months, o.eligible])).toEqual([[1, true], [3, true], [12, false]]);
      expect(view.offers[0]).toMatchObject({ startsAt: now.toISOString(), endsAt: addMonths(now, 1).toISOString(), reason: null });
      expect(view.offers[2].reason).toBe('store_renewal_required');
      await expect(apple.createIntent(b.id, b.owner, seatProductId(12), { kind: 'seat', branchId: binToUuid(b.first) })).rejects.toThrow('store_renewal_required');
      const ok = await apple.createIntent(b.id, b.owner, seatProductId(3), { kind: 'seat', branchId: binToUuid(b.first) });
      expect(ok.seat).toEqual({ startsAt: now.toISOString(), endsAt: addMonths(now, 3).toISOString() });
    });

    it('a store on its trial (no paid coverage) is offered no seat', async () => {
      const b = await business();
      const view = await apple.seatOffers(b.id, binToUuid(b.first));
      expect(view.offers.every((o) => !o.eligible)).toBe(true);
      await expect(apple.createIntent(b.id, b.owner, seatProductId(1), { kind: 'seat', branchId: binToUuid(b.first) })).rejects.toThrow('store_renewal_required');
    });

    it('a seat bought through Apple: granted once, dated, never billed again, and counted only inside its term', async () => {
      const b = await paidStore(3);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, seatProductId(1), { kind: 'seat', branchId: binToUuid(b.first) });
      const t = purchase(appAccountToken, seatProductId(1));
      const results = await Promise.all([apple.recordTransaction(t), apple.recordTransaction(t)]);
      expect(results.filter((r) => r.fresh)).toHaveLength(1);
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: false });

      const seats = await root.seatAllocation.findMany({ where: { companyId: b.id, kind: 'seat' } });
      expect(seats).toHaveLength(1);
      expect(seats[0]).toMatchObject({ status: 'granted', monthlyAmount: 0, appleTransactionId: t.transactionId });
      expect(seats[0].startsAt!.getTime()).toBe(now.getTime());
      expect(seats[0].endsAt!.getTime()).toBe(addMonths(now, 1).getTime());
      // The store's own paid time is untouched by a seat.
      expect((await root.branchEntitlement.findUniqueOrThrow({ where: { branchId: b.first } })).paidUntil!.getTime()).toBe(b.paidUntil.getTime());

      const held = async (at: Date) => (await seatCensus(root as never, b.id, at)).branches.find((l) => l.branchId === binToUuid(b.first))!.grantedSeats;
      expect(await held(now)).toBe(1);
      expect(await held(new Date(addMonths(now, 1).getTime() - 1))).toBe(1);
      expect(await held(addMonths(now, 1))).toBe(0);
      expect(await held(new Date(now.getTime() - 1))).toBe(0);
    });

    it('coverage shrank before the charge was delivered: nothing granted, held for the recovery, granted on a later delivery once it fits', async () => {
      const b = await paidStore(1);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, seatProductId(1), { kind: 'seat', branchId: binToUuid(b.first) });
      // Between the sheet and the delivery, the store's paid end moved back (a refund handled by an administrator).
      await root.branchEntitlement.update({ where: { branchId: b.first }, data: { paidUntil: new Date(now.getTime() + 10 * 86_400_000) } });
      const t = purchase(appAccountToken, seatProductId(1));
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'rejected', rejectReason: 'seat_coverage_changed' });
      expect(await root.seatAllocation.count({ where: { companyId: b.id, kind: 'seat' } })).toBe(0);

      // The Owner renews; the next delivery (restore or Apple's notification) grants it, once.
      await root.branchEntitlement.update({ where: { branchId: b.first }, data: { paidUntil: addMonths(now, 2) } });
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: true });
      expect(await root.seatAllocation.count({ where: { companyId: b.id, kind: 'seat', appleTransactionId: t.transactionId } })).toBe(1);
    });

    it('a seat purchase is never granted as store time, nor a store purchase as a seat', async () => {
      const b = await paidStore(3);
      await expect(apple.createIntent(b.id, b.owner, seatProductId(1), { kind: 'store', branchId: binToUuid(b.first) })).rejects.toThrow('product_target_mismatch');
      await expect(apple.createIntent(b.id, b.owner, storeProductId('electronics', 1), { kind: 'seat', branchId: binToUuid(b.first) })).rejects.toThrow('product_target_mismatch');
    });
  });

  describe('held seat purchases (R1): reconsidered on every coverage change, granted once, never after a refund', () => {
    const saved = { ...process.env };
    beforeEach(() => { process.env.APPLE_SEATS_ENABLED = '1'; });
    afterEach(() => {
      for (const k of ['APPLE_SEATS_ENABLED', 'APPLE_ENVIRONMENT', 'APPLE_ACCEPT_SANDBOX', 'APPLE_SANDBOX_MAX_DAYS']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    const DAY = 86_400_000;

    async function buyStore(b: { id: Buffer; owner: string; first: Buffer }, months: 1 | 3 | 12) {
      const product = storeProductId('electronics', months);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
      return apple.recordTransaction(purchase(appAccountToken, product));
    }
    /** A seat bought while it fit, whose charge arrives after the store's paid end moved back to `shrunkTo`. */
    async function heldSeat(months: 1 | 3 | 12, shrunkTo: Date) {
      const b = await business();
      await buyStore(b, 12);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, seatProductId(months), { kind: 'seat', branchId: binToUuid(b.first) });
      await root.branchEntitlement.update({ where: { branchId: b.first }, data: { paidUntil: shrunkTo } });
      const t = purchase(appAccountToken, seatProductId(months));
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'rejected', rejectReason: 'seat_coverage_changed' });
      return { b, t };
    }
    const seatsOf = (b: { id: Buffer }) => root.seatAllocation.findMany({ where: { companyId: b.id, kind: 'seat' } });

    it('shown at once: why it has not started, the paid end that would start it, its dates, and the refund guidance', async () => {
      const { b, t } = await heldSeat(3, new Date(now.getTime() + 10 * DAY));
      const view = await apple.seatOffers(b.id, binToUuid(b.first));
      expect(view.held).toEqual([
        expect.objectContaining({
          transactionId: t.transactionId, months: 3, reason: 'store_coverage_too_short',
          requiredPaidUntil: addMonths(now, 3).toISOString(),
          wouldRun: { startsAt: now.toISOString(), endsAt: addMonths(now, 3).toISOString() },
          refundAvailable: true, refundReminder: false,
        }),
      ]);
      expect(await seatsOf(b)).toHaveLength(0);
    });

    it('a renewal through Apple grants it automatically, for its full months from that moment, exactly once', async () => {
      const { b, t } = await heldSeat(1, new Date(now.getTime() + 10 * DAY));
      // Renewal: the store's paid end now reaches past a full month from now. No redelivery of the seat purchase.
      await root.branchEntitlement.update({ where: { branchId: b.first }, data: { paidUntil: new Date(now.getTime() + 20 * DAY) } });
      await buyStore(b, 1);
      const seats = await seatsOf(b);
      expect(seats).toHaveLength(1);
      expect(seats[0]).toMatchObject({ appleTransactionId: t.transactionId, status: 'granted', sandbox: false });
      expect(seats[0].startsAt!.getTime()).toBe(now.getTime());
      expect(seats[0].endsAt!.getTime()).toBe(addMonths(now, 1).getTime());
      expect((await root.appleTransaction.findUniqueOrThrow({ where: { transactionId: t.transactionId } })).status).toBe('granted');
      // Another renewal, and Apple's redelivery, grant nothing more.
      await buyStore(b, 1);
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: false });
      expect(await seatsOf(b)).toHaveLength(1);
      expect((await apple.seatOffers(b.id, binToUuid(b.first))).held).toEqual([]);
    });

    it('a website payment (Bankily/Sedad approval) renewing the store grants it the same way', async () => {
      const { b, t } = await heldSeat(1, new Date(now.getTime() + 10 * DAY));
      await root.$transaction((tx) => branches.applyPaidTx(tx, { companyId: b.id, branchId: b.first, months: 1, amount: 600, paymentId: null, proofId: newUuidV7Bin(), actor: 'spec', now }));
      expect((await seatsOf(b)).map((x) => x.appleTransactionId)).toEqual([t.transactionId]);
    });

    it('a renewal too short for the seat’s whole term leaves it held', async () => {
      const { b } = await heldSeat(12, new Date(now.getTime() + 10 * DAY));
      await buyStore(b, 1);
      expect(await seatsOf(b)).toHaveLength(0);
      expect((await apple.seatOffers(b.id, binToUuid(b.first))).held).toHaveLength(1);
    });

    it('refunded while held: a later renewal never activates it; a reversed refund puts it back on hold and grants it if it fits', async () => {
      const { b, t } = await heldSeat(1, new Date(now.getTime() + 10 * DAY));
      await expect(apple.recordRefund(t.transactionId, now)).resolves.toBe('refunded');
      await buyStore(b, 3);
      expect(await seatsOf(b)).toHaveLength(0);
      expect((await apple.seatOffers(b.id, binToUuid(b.first))).held).toEqual([]);
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'refunded', fresh: false });
      expect(await seatsOf(b)).toHaveLength(0);

      // Apple reverses the refund: never 'granted' without a seat — held again, and the store now covers it.
      await expect(apple.recordRefundReversed(t.transactionId)).resolves.toBe('reinstated');
      expect((await seatsOf(b)).map((x) => x.appleTransactionId)).toEqual([t.transactionId]);
      expect((await root.appleTransaction.findUniqueOrThrow({ where: { transactionId: t.transactionId } })).status).toBe('granted');
    });

    it('Sandbox on the production server: the same rule inside Sandbox access, capped the same way, never paid time', async () => {
      process.env.APPLE_ENVIRONMENT = 'Production';
      process.env.APPLE_ACCEPT_SANDBOX = '1';
      const b = await business();
      await buyStore(b, 1); // Sandbox access: now + 14 days.
      const ent = await root.branchEntitlement.findUniqueOrThrow({ where: { branchId: b.first } });
      expect(ent.paidUntil).toBeNull();
      expect(ent.sandboxUntil!.getTime()).toBe(now.getTime() + 14 * DAY);

      const view = await apple.seatOffers(b.id, binToUuid(b.first));
      expect(view.offers[0]).toMatchObject({ months: 1, eligible: true, coverage: 'sandbox', endsAt: new Date(now.getTime() + 14 * DAY).toISOString() });
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, seatProductId(1), { kind: 'seat', branchId: binToUuid(b.first) });
      const t = purchase(appAccountToken, seatProductId(1));
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'granted', fresh: true });
      const [seat] = await seatsOf(b);
      expect(seat).toMatchObject({ sandbox: true, status: 'granted', monthlyAmount: 0 });
      expect(seat.endsAt!.getTime()).toBe(now.getTime() + 14 * DAY);
      expect((await root.branchEntitlement.findUniqueOrThrow({ where: { branchId: b.first } })).paidUntil).toBeNull();
    });

    it('Sandbox on the production server: a held Sandbox seat starts when Sandbox access is extended', async () => {
      process.env.APPLE_ENVIRONMENT = 'Production';
      process.env.APPLE_ACCEPT_SANDBOX = '1';
      const b = await business();
      await buyStore(b, 1);
      const { appAccountToken } = await apple.createIntent(b.id, b.owner, seatProductId(1), { kind: 'seat', branchId: binToUuid(b.first) });
      await root.branchEntitlement.update({ where: { branchId: b.first }, data: { sandboxUntil: new Date(now.getTime() + 3 * DAY) } });
      const t = purchase(appAccountToken, seatProductId(1));
      await expect(apple.recordTransaction(t)).resolves.toMatchObject({ status: 'rejected', rejectReason: 'seat_coverage_changed' });
      await buyStore(b, 1); // another Sandbox store purchase: Sandbox access back to now + 14 days
      const [seat] = await seatsOf(b);
      expect(seat).toMatchObject({ appleTransactionId: t.transactionId, sandbox: true });
      expect(seat.endsAt!.getTime()).toBe(now.getTime() + 14 * DAY);
    });
  });
  describe('D5 Option 1: a refund removes the unused time, a reversal restores exactly it into uncovered time (docs/130)', () => {
    const saved = { ...process.env };
    afterEach(() => {
      for (const k of ['APP_ENV', 'APPLE_ENVIRONMENT', 'APPLE_ACCEPT_SANDBOX', 'APPLE_SEATS_ENABLED']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    const D = (s: string) => new Date(s.length === 10 ? s + 'T00:00:00.000Z' : s);
    const DAY = 86_400_000;
    // A clock the test moves: refunds and reversals happen at chosen instants (2031, after any trial).
    let at = D('2031-01-25');
    const clk = { now: () => at };
    const ents = url ? new BranchEntitlementService(db, clk) : (null as never);
    const svc = url ? new ApplePurchaseService(db, ents, verifier, clk as never) : (null as never);
    const day = (x: Date | null | undefined) => x?.toISOString().slice(0, 10);

    /** E1: paid to 1 Feb; T_A Apple 3 m 1 Feb → 1 May; T_B Bankily 1 m 1 May → 1 Jun. */
    async function e1() {
      at = D('2031-01-25');
      const b = await business();
      await root.branchEntitlement.upsert({ where: { branchId: b.first }, create: { id: newUuidV7Bin(), companyId: b.id, branchId: b.first, paidUntil: D('2031-02-01') }, update: { paidUntil: D('2031-02-01'), trialEndsAt: null } });
      const product = storeProductId('electronics', 3);
      const { appAccountToken } = await svc.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
      const ta = purchase(appAccountToken, product);
      await expect(svc.recordTransaction(ta)).resolves.toMatchObject({ status: 'granted' });
      await root.$transaction((tx) => ents.applyPaidTx(tx, { companyId: b.id, branchId: b.first, months: 1, amount: 100, paymentId: null, proofId: null, actor: 'spec', now: at }));
      const periods = await root.branchPeriod.findMany({ where: { branchId: b.first }, orderBy: { startsAt: 'asc' } });
      expect(periods.map((p) => [p.source, day(p.startsAt), day(p.endsAt)])).toEqual([['apple', '2031-02-01', '2031-05-01'], ['payment', '2031-05-01', '2031-06-01']]);
      return { b, ta };
    }
    const ent = (b: { first: Buffer }) => root.branchEntitlement.findUniqueOrThrow({ where: { branchId: b.first } });
    const gaps = async (b: { first: Buffer }) => (await root.branchCoverageGap.findMany({ where: { branchId: b.first }, orderBy: { startsAt: 'asc' } })).map((g) => `${day(g.startsAt)}→${day(g.endsAt)}`);
    const segs = async (t: string, cycle: number) => (await root.appleRestoredSegment.findMany({ where: { appleTransactionId: t, cycle }, orderBy: { seq: 'asc' } })).map((g) => `${day(g.startsAt)}→${day(g.endsAt)}`);
    const stateAt = async (b: { id: Buffer; first: Buffer }, when: Date) => { const was = at; at = when; const s = (await ents.stateOf(b.id, b.first))!.state; at = was; return s; };
    const payment = async (b: { first: Buffer }) => (await root.branchPeriod.findFirstOrThrow({ where: { branchId: b.first, source: 'payment' } }));

    it('E1: refunded before its start, reversed on 10 Feb: 10 Feb → 1 May and 1 Jun → 10 Jun; the Bankily month untouched', async () => {
      const { b, ta } = await e1();
      await expect(svc.recordRefund(ta.transactionId, D('2031-01-25'))).resolves.toBe('refunded');
      expect(await gaps(b)).toEqual(['2031-02-01→2031-05-01']);
      expect(day((await ent(b)).paidUntil)).toBe('2031-06-01');
      expect(Number((await root.appleTransaction.findUniqueOrThrow({ where: { transactionId: ta.transactionId } })).removedMs)).toBe(89 * DAY);
      expect(await stateAt(b, D('2031-01-30'))).toBe('active');
      expect(await stateAt(b, D('2031-02-05'))).toBe('expired');
      expect(await stateAt(b, D('2031-05-05'))).toBe('active');
      // The Owner sees split coverage, never one "active until 1 Jun" across the gap.
      at = D('2031-01-30');
      const [status] = await ents.listForCompany(b.id);
      expect(status.paidCoverage.map((c) => `${day(D(c.startsAt))}→${day(D(c.endsAt))}`)).toEqual(['2031-01-30→2031-02-01', '2031-05-01→2031-06-01']);
      // A seat can never cross the gap: 1 month from 30 Jan does not fit before 1 Feb.
      process.env.APPLE_SEATS_ENABLED = '1';
      expect((await svc.seatOffers(b.id, binToUuid(b.first))).offers.every((o: { eligible: boolean }) => !o.eligible)).toBe(true);

      at = D('2031-02-10');
      await expect(svc.recordRefundReversed(ta.transactionId)).resolves.toBe('reinstated');
      expect(await segs(ta.transactionId, 1)).toEqual(['2031-02-10→2031-05-01', '2031-06-01→2031-06-10']);
      expect(await gaps(b)).toEqual(['2031-02-01→2031-02-10']);
      expect(day((await ent(b)).paidUntil)).toBe('2031-06-10');
      const p = await payment(b);
      expect([day(p.startsAt), day(p.endsAt)]).toEqual(['2031-05-01', '2031-06-01']);
      expect(await stateAt(b, D('2031-02-10'))).toBe('active');
      // Duplicate reversal: nothing more.
      await expect(svc.recordRefundReversed(ta.transactionId)).resolves.toBe('not_refunded');
      expect(await root.appleRestoredSegment.count({ where: { appleTransactionId: ta.transactionId } })).toBe(2);
    });

    it('concurrent duplicate refunds and reversals act once', async () => {
      const { b, ta } = await e1();
      const r = await Promise.all([svc.recordRefund(ta.transactionId, at), svc.recordRefund(ta.transactionId, at), svc.recordRefund(ta.transactionId, at)]);
      expect(r.filter((x) => x === 'refunded')).toHaveLength(1);
      at = D('2031-02-10');
      const v = await Promise.all([svc.recordRefundReversed(ta.transactionId), svc.recordRefundReversed(ta.transactionId), svc.recordRefundReversed(ta.transactionId)]);
      expect(v.filter((x) => x === 'reinstated')).toHaveLength(1);
      expect(await root.appleRestoredSegment.count({ where: { appleTransactionId: ta.transactionId } })).toBe(2);
      expect(day((await ent(b)).paidUntil)).toBe('2031-06-10');
    });

    it('a second cycle, with a later payment between: the payment keeps its dates, the total restored never grows', async () => {
      const { b, ta } = await e1();
      await svc.recordRefund(ta.transactionId, at);
      at = D('2031-02-10');
      await svc.recordRefundReversed(ta.transactionId);
      // Refunded again on 1 Mar: 70 days of the restored time are unused (61 to 1 May, 9 in June).
      at = D('2031-03-01');
      await expect(svc.recordRefund(ta.transactionId, at)).resolves.toBe('refunded');
      expect(Number((await root.appleTransaction.findUniqueOrThrow({ where: { transactionId: ta.transactionId } })).removedMs)).toBe(70 * DAY);
      expect(day((await ent(b)).paidUntil)).toBe('2031-06-01');
      // A Bankily month approved on 5 Mar, inside the gap: it follows the last paid term, never on top of it.
      at = D('2031-03-05');
      await root.$transaction((tx) => ents.applyPaidTx(tx, { companyId: b.id, branchId: b.first, months: 1, amount: 100, paymentId: null, proofId: null, actor: 'spec', now: at }));
      const later = await root.branchPeriod.findMany({ where: { branchId: b.first, source: 'payment' }, orderBy: { startsAt: 'asc' } });
      expect(later.map((p) => `${day(p.startsAt)}→${day(p.endsAt)}`)).toEqual(['2031-05-01→2031-06-01', '2031-06-01→2031-07-01']);
      // Reversed on 20 Mar: 42 days to 1 May, then 28 days after 1 Jul.
      at = D('2031-03-20');
      await expect(svc.recordRefundReversed(ta.transactionId)).resolves.toBe('reinstated');
      expect(await segs(ta.transactionId, 2)).toEqual(['2031-03-20→2031-05-01', '2031-07-01→2031-07-29']);
      expect(day((await ent(b)).paidUntil)).toBe('2031-07-29');
      const again = await root.branchPeriod.findMany({ where: { branchId: b.first, source: 'payment' }, orderBy: { startsAt: 'asc' } });
      expect(again.map((p) => `${day(p.startsAt)}→${day(p.endsAt)}`)).toEqual(['2031-05-01→2031-06-01', '2031-06-01→2031-07-01']);
    });

    it('reversed after another term has started: the past gap stays, the time comes back after the last term', async () => {
      const { b, ta } = await e1();
      // Refunded 25 Feb, during T_A: 65 days removed.
      await svc.recordRefund(ta.transactionId, D('2031-02-25'));
      at = D('2031-05-10'); // the Bankily month is running
      expect(await stateAt(b, at)).toBe('active');
      await svc.recordRefundReversed(ta.transactionId);
      expect(await segs(ta.transactionId, 1)).toEqual(['2031-06-01→2031-08-05']);
      expect(day((await ent(b)).paidUntil)).toBe('2031-08-05');
      const p = await payment(b);
      expect([day(p.startsAt), day(p.endsAt)]).toEqual(['2031-05-01', '2031-06-01']);
    });

    it('out of order: a reversal arriving before its refund makes that older refund stale (by Apple’s signed date)', async () => {
      const { b, ta } = await e1();
      signed.set('rev-1', { notificationUUID: randomUUID(), notificationType: 'REFUND_REVERSED', environment: 'Sandbox', signedDate: D('2031-01-26T10:00:00Z'), transaction: ta });
      signed.set('ref-1', { notificationUUID: randomUUID(), notificationType: 'REFUND', environment: 'Sandbox', signedDate: D('2031-01-26T09:00:00Z'), transaction: { ...ta, revocationDate: D('2031-01-26T09:00:00Z') } });
      await expect(svc.handleNotification('rev-1')).resolves.toEqual({ outcome: 'not_refunded' });
      await expect(svc.handleNotification('ref-1')).resolves.toEqual({ outcome: 'stale' });
      expect(await gaps(b)).toEqual([]);
      expect((await root.appleTransaction.findUniqueOrThrow({ where: { transactionId: ta.transactionId } })).status).toBe('granted');
    });

    it('production (APP_ENV=production) never grants paid time for Sandbox, even when APPLE_ENVIRONMENT says Sandbox', async () => {
      process.env.APP_ENV = 'production';
      process.env.APPLE_ENVIRONMENT = 'Sandbox';
      process.env.APPLE_SEATS_ENABLED = '1';
      at = D('2031-01-25');
      const b = await business();
      await root.branchEntitlement.upsert({ where: { branchId: b.first }, create: { id: newUuidV7Bin(), companyId: b.id, branchId: b.first, paidUntil: D('2031-06-01') }, update: { paidUntil: D('2031-06-01'), trialEndsAt: null } });
      const product = storeProductId('electronics', 1);
      const store = await svc.createIntent(b.id, b.owner, product, { kind: 'store', branchId: binToUuid(b.first) });
      await expect(svc.recordTransaction(purchase(store.appAccountToken, product))).resolves.toMatchObject({ status: 'rejected' });
      const seat = await svc.createIntent(b.id, b.owner, seatProductId(1), { kind: 'seat', branchId: binToUuid(b.first) });
      await expect(svc.recordTransaction(purchase(seat.appAccountToken, seatProductId(1)))).resolves.toMatchObject({ status: 'rejected' });
      expect(day((await ent(b)).paidUntil)).toBe('2031-06-01');
      expect(await root.branchPeriod.count({ where: { branchId: b.first } })).toBe(0);
      expect(await root.seatAllocation.count({ where: { companyId: b.id, kind: 'seat' } })).toBe(0);
    });
  });
});
