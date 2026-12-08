import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { HashingService } from '../../common/security/hashing.service';
import { binToUuid, newUuidV7Bin, uuidToBin } from '../../common/utils/uuid.util';
import { BranchEntitlementService } from '../../entitlement/branch-entitlement.service';
import { addMonths } from '../../entitlement/branch-rules';
import { RegistrationService } from '../../platform/registration.service';
import { storeProductId } from '../apple-products';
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
    await expect(apple.submitSignedTransaction(b.id, 'jws-x')).rejects.toThrow('transaction_not_yours');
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
});
