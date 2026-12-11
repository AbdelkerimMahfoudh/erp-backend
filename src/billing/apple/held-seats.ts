import { Prisma } from '@prisma/client';
import { newUuidV7Bin } from '../../common/utils/uuid.util';
import { parseAppleProduct } from '../apple-products';
import { seatTerm, type SeatTerm } from '../apple-seat-terms';
import { grantMode } from './grant-mode';
import { coveredFrom } from '../../entitlement/coverage-gaps';

/**
 * Held Apple seat purchases (R1, approved 2026-12-10; docs/128 §2.3, docs/129 §1).
 *
 * A seat whose charge arrives when the store's coverage no longer contains its term is recorded as `rejected` with
 * this reason and **held**: charged by Apple, not yet started. It is reconsidered:
 *
 * - whenever that store's coverage changes (every write of `paid_until` or `sandbox_until` calls
 *   `reconsiderHeldSeatsTx` in the same transaction), with no need for Apple to deliver it again;
 * - and on any later delivery of the same transaction.
 *
 * When the term fits, it is granted for its **full** purchased months, starting at that moment, exactly once: the
 * transaction row is locked and re-read, and `seat_allocations.apple_transaction_id` is unique. A refund recorded
 * while held makes the row `refunded`, which is final here: a later renewal never activates it.
 */
export const HELD_SEAT_REASON = 'seat_coverage_changed';

/** Which coverage a seat bought in this mode lives inside: paid time, or (App Review on production) Sandbox access. */
export type CoverageKind = 'paid' | 'sandbox';

type Tx = Prisma.TransactionClient;

/**
 * The end of the coverage a seat starting `now` can live inside. Paid: up to the first refund gap (0143, D5) — a term
 * never crosses one — or the paid end; none while inside a gap.
 */
export async function coverageOf(tx: Pick<Tx, 'branchEntitlement' | 'branchCoverageGap'>, branchId: Buffer, kind: CoverageKind, now: Date = new Date()): Promise<Date | null> {
  const e = await tx.branchEntitlement.findUnique({ where: { branchId }, select: { paidUntil: true, sandboxUntil: true } });
  if (kind === 'sandbox') return e?.sandboxUntil ?? null;
  if (!e?.paidUntil) return null;
  const gaps = await tx.branchCoverageGap.findMany({ where: { branchId, endsAt: { gt: now } }, orderBy: { startsAt: 'asc' }, select: { startsAt: true, endsAt: true } });
  const runs = coveredFrom(now, e.paidUntil, gaps);
  return runs.length && runs[0].startsAt.getTime() === now.getTime() ? runs[0].endsAt : null;
}

/** Creates the dated seat. The caller has checked the term fits and holds the store's entitlement row lock. */
export async function writeSeatTx(
  tx: Tx,
  input: { companyId: Buffer; subscriptionId: Buffer; branchId: Buffer; transactionId: string; term: SeatTerm; sandbox: boolean; actor: string; now: Date },
): Promise<void> {
  const { term } = input;
  await tx.seatAllocation.create({
    data: {
      id: newUuidV7Bin(), companyId: input.companyId, subscriptionId: input.subscriptionId, branchId: input.branchId, kind: 'seat', status: 'granted',
      monthlyAmount: 0, requestedBy: input.actor, requestedAt: input.now, confirmedBy: input.actor, confirmedAt: input.now,
      startsAt: term.startsAt, endsAt: term.endsAt, appleTransactionId: input.transactionId, sandbox: input.sandbox,
      reason: `Apple seat, ${term.months} month(s)${input.sandbox ? ', Sandbox (App Review): never paid time' : ''}`,
    },
  });
}

export interface HeldSeat {
  transactionId: string;
  intentId: Buffer;
  months: 1 | 3 | 12;
  environment: string;
  purchaseDate: Date;
  heldSince: Date;
}

/** The seat purchases held for one store, oldest first. */
export async function heldSeatsOf(tx: Pick<Tx, 'applePurchaseIntent' | 'appleTransaction'>, companyId: Buffer, branchId: Buffer): Promise<HeldSeat[]> {
  const intents = await tx.applePurchaseIntent.findMany({ where: { companyId, targetKind: 'seat', targetId: branchId }, select: { id: true } });
  if (intents.length === 0) return [];
  const rows = await tx.appleTransaction.findMany({
    where: { intentId: { in: intents.map((i) => i.id) }, status: 'rejected', rejectReason: HELD_SEAT_REASON },
    orderBy: [{ purchaseDate: 'asc' }, { createdAt: 'asc' }],
  });
  return rows.flatMap((r) => {
    const p = parseAppleProduct(r.productId);
    return p?.kind === 'seat' && r.intentId
      ? [{ transactionId: r.transactionId, intentId: r.intentId, months: p.months, environment: r.environment, purchaseDate: r.purchaseDate, heldSince: r.createdAt }]
      : [];
  });
}

/**
 * Grants every held seat of this store whose full term now fits, from `now`. Returns the transaction IDs granted.
 * Called inside the transaction that changed the store's coverage, after the change.
 */
export async function reconsiderHeldSeatsTx(tx: Tx, input: { companyId: Buffer; branchId: Buffer; now: Date; env?: NodeJS.ProcessEnv }): Promise<string[]> {
  const { companyId, branchId, now } = input;
  const held = await heldSeatsOf(tx, companyId, branchId);
  if (held.length === 0) return [];
  const sub = await tx.subscription.findFirst({ where: { companyId }, select: { id: true } });
  if (!sub) return [];
  await tx.$queryRaw(Prisma.sql`SELECT id FROM branch_entitlements WHERE branch_id = ${branchId} FOR UPDATE`);
  const granted: string[] = [];
  for (const h of held) {
    // Exactly once: lock this purchase and look again (a delivery, a refund or another renewal may have acted).
    await tx.$queryRaw(Prisma.sql`SELECT id FROM apple_transactions WHERE transaction_id = ${h.transactionId} FOR UPDATE`);
    const row = await tx.appleTransaction.findUnique({ where: { transactionId: h.transactionId }, select: { status: true, rejectReason: true } });
    if (row?.status !== 'rejected' || row.rejectReason !== HELD_SEAT_REASON) continue;
    const mode = grantMode(h.environment, now, input.env);
    if (mode.kind === 'refused') continue;
    const kind: CoverageKind = mode.kind === 'sandbox' ? 'sandbox' : 'paid';
    const term = seatTerm(h.months, now, await coverageOf(tx, branchId, kind, now), mode.kind === 'sandbox' ? mode.maxUntil : null);
    if (!term.eligible) continue;
    const actor = `apple:${h.transactionId}`;
    await writeSeatTx(tx, { companyId, subscriptionId: sub.id, branchId, transactionId: h.transactionId, term, sandbox: kind === 'sandbox', actor, now });
    await tx.appleTransaction.update({ where: { transactionId: h.transactionId }, data: { status: 'granted', rejectReason: null, grantedAt: now } });
    await tx.applePurchaseIntent.updateMany({ where: { id: h.intentId, usedAt: null }, data: { usedAt: now } });
    granted.push(h.transactionId);
  }
  return granted;
}
