/* eslint-disable @typescript-eslint/no-explicit-any */
import { Prisma } from '@prisma/client';
import { allAppleProductIds, parseAppleProduct, seatProductId, storeProductId } from '../apple-products';
import { ApplePurchaseService } from './apple-purchase.service';
import type { VerifiedTransaction } from './apple-verifier';

describe('the App Store catalogue (docs/123)', () => {
  it('twelve products: three activities and seats, each for 1, 3 or 12 months', () => {
    const ids = allAppleProductIds();
    expect(ids).toHaveLength(12);
    expect(new Set(ids).size).toBe(12);
    expect(ids).toContain('mr.tsxmr.dukanerp.store.agent.3m');
    expect(ids).toContain('mr.tsxmr.dukanerp.seat.12m');
  });
  it('every product reads back as what it buys', () => {
    expect(parseAppleProduct(storeProductId('money_agent', 12))).toEqual({ kind: 'store', activity: 'money_agent', months: 12 });
    expect(parseAppleProduct(seatProductId(1))).toEqual({ kind: 'seat', months: 1 });
    for (const id of allAppleProductIds()) expect(parseAppleProduct(id)).not.toBeNull();
  });
  it('anything else is refused, never guessed', () => {
    for (const id of ['mr.tsxmr.dukanerp.store.electronics.6m', 'mr.tsxmr.dukanerp.store.shop.1m', 'com.other.store.both.1m', 'mr.tsxmr.dukanerp.seat.1m.x', ''])
      expect(parseAppleProduct(id)).toBeNull();
  });
});

const NOW = new Date('2026-12-08T10:00:00Z');
const companyId = Buffer.alloc(16, 1);
const branchId = Buffer.alloc(16, 2);
const intentId = Buffer.alloc(16, 3);
const TOKEN = '6f1e1a52-9e1b-4a3e-9d55-0b5f4b8b2c11';

function tx(over: Partial<VerifiedTransaction> = {}): VerifiedTransaction {
  return {
    transactionId: '2000000123',
    originalTransactionId: '2000000123',
    productId: 'mr.tsxmr.dukanerp.store.electronics.3m',
    appAccountToken: TOKEN,
    purchaseDate: new Date('2026-12-08T09:59:00Z'),
    environment: 'Sandbox',
    ...over,
  };
}

/** A small in-memory stand-in for the four tables the grant touches. */
function world(intent: Record<string, unknown> | null = {}, paidUntil: Date | null = null) {
  const transactions = new Map<string, { status: string; rejectReason: string | null; companyId: Buffer | null; id: Buffer }>();
  const intents = intent
    ? [{ id: intentId, companyId, appAccountToken: TOKEN, productId: 'mr.tsxmr.dukanerp.store.electronics.3m', targetKind: 'store', targetId: branchId, months: 3, expiresAt: new Date('2026-12-09T10:00:00Z'), usedAt: null as Date | null, ...intent }]
    : [];
  const db: Record<string, any> = {
    appleTransaction: {
      findUnique: jest.fn(async ({ where }: { where: { transactionId: string } }) => transactions.get(where.transactionId) ?? null),
      findUniqueOrThrow: jest.fn(async ({ where }: { where: { transactionId?: string; id?: Buffer } }) => (where.id ? [...transactions.values()].find((v) => v.id.equals(where.id!)) : transactions.get(where.transactionId!))!),
      create: jest.fn(async ({ data }: { data: { transactionId: string; status: string; rejectReason?: string; companyId: Buffer | null; id: Buffer } }) => {
        if (transactions.has(data.transactionId)) throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
        transactions.set(data.transactionId, { status: data.status, rejectReason: data.rejectReason ?? null, companyId: data.companyId, id: data.id });
      }),
      update: jest.fn(async ({ where, data }: { where: { id: Buffer }; data: { status: string; rejectReason?: string | null } }) => {
        for (const v of transactions.values()) if (v.id.equals(where.id)) Object.assign(v, data);
      }),
    },
    applePurchaseIntent: {
      findUnique: jest.fn(async ({ where }: { where: { appAccountToken: string } }) => intents.find((i) => i.appAccountToken === where.appAccountToken) ?? null),
      update: jest.fn(async ({ data }: { data: { usedAt: Date } }) => {
        intents[0].usedAt = data.usedAt;
      }),
    },
    branch: { findFirst: jest.fn(async () => ({ id: branchId })) },
    $queryRaw: jest.fn(async () => []),
    branchPeriod: { updateMany: jest.fn(async () => ({ count: 1 })), findFirst: jest.fn(async () => null) },
    branchCoverageGap: { findMany: jest.fn(async () => []) },
    subscription: { findFirst: jest.fn(async () => ({ id: Buffer.alloc(16, 9) })) },
    branchEntitlement: { findUnique: jest.fn(async () => ({ paidUntil })) },
    seatAllocation: { create: jest.fn(async () => ({})) },
    $transaction: jest.fn(async (fn: (t: unknown) => unknown): Promise<unknown> => fn(db)),
  };
  const branches = { applyPaidTx: jest.fn(async () => ({ applied: true, startsAt: NOW, endsAt: NOW })) };
  const verifier = { verifyTransaction: jest.fn(async () => tx()), verifyNotification: jest.fn() };
  const service = new ApplePurchaseService(db as never, branches as never, verifier, { now: () => NOW } as never);
  return { db, branches, verifier, service, transactions, intents };
}

const SEAT = { productId: 'mr.tsxmr.dukanerp.seat.1m', targetKind: 'seat', months: 1 };

describe('Apple seats (D3)', () => {
  const saved = process.env.APPLE_SEATS_ENABLED;
  afterEach(() => { process.env.APPLE_SEATS_ENABLED = saved; });

  it('are not on sale until APPLE_SEATS_ENABLED=1', async () => {
    delete process.env.APPLE_SEATS_ENABLED;
    const { service } = world();
    await expect(service.createIntent(companyId, '0193b0a0-0000-7000-8000-000000000001', 'mr.tsxmr.dukanerp.seat.1m', { kind: 'seat', branchId: '0193b0a0-0000-7000-8000-000000000002' })).rejects.toThrow('seats_not_available');
  });

  it('a seat product for a store target, or a store product for a seat, is refused', async () => {
    process.env.APPLE_SEATS_ENABLED = '1';
    const { service } = world();
    await expect(service.createIntent(companyId, '0193b0a0-0000-7000-8000-000000000001', 'mr.tsxmr.dukanerp.seat.1m', { kind: 'store', branchId: '0193b0a0-0000-7000-8000-000000000002' })).rejects.toThrow('product_target_mismatch');
    await expect(service.createIntent(companyId, '0193b0a0-0000-7000-8000-000000000001', 'mr.tsxmr.dukanerp.store.electronics.1m', { kind: 'seat', branchId: '0193b0a0-0000-7000-8000-000000000002' })).rejects.toThrow('product_target_mismatch');
  });

  it('the server refuses a duration the store’s paid coverage does not contain', async () => {
    process.env.APPLE_SEATS_ENABLED = '1';
    const { service } = world({}, new Date('2027-01-01T00:00:00Z'));
    await expect(service.createIntent(companyId, '0193b0a0-0000-7000-8000-000000000001', 'mr.tsxmr.dukanerp.seat.1m', { kind: 'seat', branchId: '0193b0a0-0000-7000-8000-000000000002' })).rejects.toThrow('store_renewal_required');
  });

  it('a delivery that still fits grants one dated seat, from now for its months', async () => {
    const { service, db } = world(SEAT, new Date('2027-06-01T00:00:00Z'));
    await expect(service.recordTransaction(tx({ productId: SEAT.productId }))).resolves.toMatchObject({ status: 'granted', fresh: true });
    expect(db.seatAllocation.create).toHaveBeenCalledTimes(1);
    expect(db.seatAllocation.create.mock.calls[0][0].data).toMatchObject({
      kind: 'seat', status: 'granted', monthlyAmount: 0, appleTransactionId: '2000000123',
      startsAt: NOW, endsAt: new Date('2027-01-08T10:00:00Z'),
    });
    await expect(service.recordTransaction(tx({ productId: SEAT.productId }))).resolves.toMatchObject({ status: 'granted', fresh: false });
    expect(db.seatAllocation.create).toHaveBeenCalledTimes(1);
  });

  it('coverage shrank before the charge arrived: held as rejected (seat_coverage_changed), nothing granted', async () => {
    const { service, db } = world(SEAT, new Date('2026-12-20T00:00:00Z'));
    await expect(service.recordTransaction(tx({ productId: SEAT.productId }))).resolves.toMatchObject({ status: 'rejected', rejectReason: 'seat_coverage_changed' });
    expect(db.seatAllocation.create).not.toHaveBeenCalled();
  });
});

describe('a verified Apple transaction', () => {
  it('grants its store period once, under its transaction id, and uses the intent', async () => {
    const w = world();
    const out = await w.service.recordTransaction(tx());
    expect(out).toEqual({ transactionId: '2000000123', status: 'granted', fresh: true });
    expect(w.branches.applyPaidTx).toHaveBeenCalledTimes(1);
    expect(w.branches.applyPaidTx).toHaveBeenCalledWith(w.db, expect.objectContaining({ companyId, branchId, months: 3, appleTransactionId: '2000000123' }));
    expect(w.intents[0].usedAt).toEqual(NOW);
  });

  it('a retry, a restore or a notification finds it granted and grants nothing more', async () => {
    const w = world();
    await w.service.recordTransaction(tx());
    const again = await w.service.recordTransaction(tx());
    const third = await w.service.recordTransaction(tx());
    expect(again).toMatchObject({ status: 'granted', fresh: false });
    expect(third).toMatchObject({ status: 'granted', fresh: false });
    expect(w.branches.applyPaidTx).toHaveBeenCalledTimes(1);
  });

  it('two deliveries racing: the second meets the unique key and reports the first one’s outcome', async () => {
    const w = world();
    w.db.appleTransaction.findUnique.mockResolvedValueOnce(null); // both read "unknown" before either writes
    await w.service.recordTransaction(tx());
    w.db.appleTransaction.findUnique.mockResolvedValueOnce(null);
    w.db.$transaction.mockImplementationOnce(async () => {
      throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
    });
    await expect(w.service.recordTransaction(tx())).resolves.toMatchObject({ status: 'granted', fresh: false });
    expect(w.branches.applyPaidTx).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no intent for its token', world(null), tx(), 'no_intent'],
    ['no token at all', world(), tx({ appAccountToken: null }), 'no_account_token'],
    ['a product other than the intent’s', world(), tx({ productId: 'mr.tsxmr.dukanerp.store.both.3m' }), 'product_mismatch'],
    ['a product outside the catalogue', world(), tx({ productId: 'mr.tsxmr.dukanerp.store.electronics.6m' }), 'unknown_product'],
    ['already revoked when it arrives', world(), tx({ revocationDate: NOW }), 'revoked_before_grant'],
  ])('%s: recorded as rejected, nothing granted', async (_what, w, t, reason) => {
    await expect(w.service.recordTransaction(t)).resolves.toMatchObject({ status: 'rejected', rejectReason: reason });
    expect(w.branches.applyPaidTx).not.toHaveBeenCalled();
    expect(w.transactions.get(t.transactionId)?.status).toBe('rejected');
  });

  it('another business’s purchase is never granted to the caller, and its details are not disclosed', async () => {
    const w = world();
    await expect(w.service.submitSignedTransaction(Buffer.alloc(16, 7), 'jws')).resolves.toEqual({ status: 'not_yours', fresh: false });
    expect(w.branches.applyPaidTx).toHaveBeenCalledWith(w.db, expect.objectContaining({ companyId }));
  });
});

describe('a purchase delivered late (docs/123 §Late purchases)', () => {
  it('charged days after its intent expired (Ask to Buy, pending payment, app killed): still granted, once', async () => {
    const w = world();
    const late = tx({ purchaseDate: new Date('2026-12-14T00:00:00Z') });
    await expect(w.service.recordTransaction(late)).resolves.toMatchObject({ status: 'granted', fresh: true });
    await expect(w.service.recordTransaction(late)).resolves.toMatchObject({ status: 'granted', fresh: false });
    expect(w.branches.applyPaidTx).toHaveBeenCalledTimes(1);
  });
  it('a second charge on an already-used intent is a separate payment: granted as one, each once', async () => {
    const w = world({ usedAt: NOW });
    await w.service.recordTransaction(tx({ transactionId: 'A' }));
    await w.service.recordTransaction(tx({ transactionId: 'B' }));
    await w.service.recordTransaction(tx({ transactionId: 'B' }));
    expect(w.branches.applyPaidTx).toHaveBeenCalledTimes(2);
  });
  it('a rejection is never final: once its intent can be found, the next delivery grants it', async () => {
    const w = world(null);
    await expect(w.service.recordTransaction(tx())).resolves.toMatchObject({ status: 'rejected', rejectReason: 'no_intent' });
    w.intents.push({ id: intentId, companyId, appAccountToken: TOKEN, productId: 'mr.tsxmr.dukanerp.store.electronics.3m', targetKind: 'store', targetId: branchId, months: 3, expiresAt: NOW, usedAt: null });
    await expect(w.service.recordTransaction(tx())).resolves.toMatchObject({ status: 'granted', fresh: true });
    expect(w.transactions.size).toBe(1);
    expect(w.branches.applyPaidTx).toHaveBeenCalledTimes(1);
  });
});

describe('a refund', () => {
  it('marks the transaction and its period refunded, once', async () => {
    const w = world();
    await w.service.recordTransaction(tx());
    await expect(w.service.recordRefund('2000000123', NOW)).resolves.toBe('refunded');
    await expect(w.service.recordRefund('2000000123', NOW)).resolves.toBe('already');
    await expect(w.service.recordRefund('unknown', NOW)).resolves.toBe('unknown');
  });
  it('reversed: the purchase stands again', async () => {
    const w = world();
    await w.service.recordTransaction(tx());
    await w.service.recordRefund('2000000123', NOW);
    await expect(w.service.recordRefundReversed('2000000123')).resolves.toBe('reinstated');
    expect(w.transactions.get('2000000123')?.status).toBe('granted');
    await expect(w.service.recordRefundReversed('2000000123')).resolves.toBe('not_refunded');
  });
  it('out of order: a refund signed before an already-applied reversal is ignored, and the reverse', async () => {
    const w = world();
    await w.service.recordTransaction(tx());
    const at = (m: number) => new Date(NOW.getTime() + m * 60_000);
    // The reversal (signed at +10) arrives first: remembered; the refund signed at +5 arrives late and is stale.
    await expect(w.service.recordRefundReversed('2000000123', at(10))).resolves.toBe('not_refunded');
    await expect(w.service.recordRefund('2000000123', NOW, at(5))).resolves.toBe('stale');
    expect(w.transactions.get('2000000123')?.status).toBe('granted');
    // A newer refund still applies; a duplicate of an older reversal does not undo it.
    await expect(w.service.recordRefund('2000000123', NOW, at(20))).resolves.toBe('refunded');
    await expect(w.service.recordRefundReversed('2000000123', at(10))).resolves.toBe('stale');
    expect(w.transactions.get('2000000123')?.status).toBe('refunded');
  });
});

describe('how a transaction grants (docs/123 §4.5)', () => {
  const { grantMode } = jest.requireActual('./apple-purchase.service');
  const now = new Date('2026-12-08T00:00:00Z');
  it('development and staging: a Sandbox purchase grants paid time, as production will', () => {
    expect(grantMode('Sandbox', now, { APPLE_ENVIRONMENT: 'Sandbox' })).toEqual({ kind: 'paid' });
  });
  it('production: a real purchase grants paid time', () => {
    expect(grantMode('Production', now, { APPLE_ENVIRONMENT: 'Production', APPLE_ACCEPT_SANDBOX: '1' })).toEqual({ kind: 'paid' });
  });
  it('production: a Sandbox purchase is refused unless accepted, then grants capped Sandbox access only', () => {
    expect(grantMode('Sandbox', now, { APPLE_ENVIRONMENT: 'Production' })).toEqual({ kind: 'refused' });
    expect(grantMode('Sandbox', now, { APPLE_ENVIRONMENT: 'Production', APPLE_ACCEPT_SANDBOX: '1' })).toEqual({ kind: 'sandbox', maxUntil: new Date('2026-12-22T00:00:00Z') });
    expect(grantMode('Sandbox', now, { APPLE_ENVIRONMENT: 'Production', APPLE_ACCEPT_SANDBOX: '1', APPLE_SANDBOX_MAX_DAYS: '3' })).toEqual({ kind: 'sandbox', maxUntil: new Date('2026-12-11T00:00:00Z') });
  });
  it('APP_ENV=production can never treat Sandbox as paid, whatever APPLE_ENVIRONMENT says or omits', () => {
    for (const APPLE_ENVIRONMENT of ['Sandbox', undefined, 'sandbox', '']) {
      for (const APPLE_ACCEPT_SANDBOX of [undefined, '1']) {
        const env = { APP_ENV: 'production', APPLE_ENVIRONMENT, APPLE_ACCEPT_SANDBOX };
        expect(grantMode('Sandbox', now, env).kind).toBe('refused');
        // Misconfigured production refuses real purchases too, rather than verifying them against the wrong store.
        expect(grantMode('Production', now, env).kind).toBe('refused');
      }
    }
    expect(grantMode('Sandbox', now, { APP_ENV: 'production', APPLE_ENVIRONMENT: 'Production', APPLE_ACCEPT_SANDBOX: '1' }).kind).toBe('sandbox');
    expect(grantMode('Sandbox', now, { APP_ENV: 'staging', APPLE_ENVIRONMENT: 'Sandbox' }).kind).toBe('paid');
  });
});
