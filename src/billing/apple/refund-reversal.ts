import { Prisma } from '@prisma/client';
import { newUuidV7Bin } from '../../common/utils/uuid.util';
import { addGaps, cut, fill, type Span } from '../../entitlement/coverage-gaps';
import { HELD_SEAT_REASON, reconsiderHeldSeatsTx } from './held-seats';

/**
 * D5 Option 1 (owner, 2026-12-10; docs/130): what an Apple refund and its reversal do to a store's paid time.
 *
 * - **Refund at `r`**: every live piece of that purchase's term is cut at `r` (a term not yet started loses it all).
 *   The removed pieces become uncovered gaps; one reaching the paid end shortens that end. The removed duration is
 *   recorded, to the millisecond. Other payments' terms keep their dates.
 * - **Reversal at `v`**: exactly the recorded duration is restored from `v`, filling uncovered gaps first and then
 *   after the paid end, as numbered segments of a new cycle. Nothing is moved or duplicated.
 * - **Safety**: the purchase row is locked (`FOR UPDATE`) and re-read; a refund acts only on a purchase that is not
 *   refunded and a reversal only on one that is; segments are unique per (transaction, cycle, seq); and a notification
 *   signed before the latest one already applied is ignored (Apple does not promise delivery order).
 */
type Tx = Prisma.TransactionClient;

export type RefundOutcome = 'refunded' | 'already' | 'unknown' | 'stale';
export type ReversalOutcome = 'reinstated' | 'unknown' | 'not_refunded' | 'stale';

async function lockRow(tx: Tx, transactionId: string) {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM apple_transactions WHERE transaction_id = ${transactionId} FOR UPDATE`);
  return tx.appleTransaction.findUnique({ where: { transactionId } });
}

const stale = (last: Date | null, signed: Date | null) => !!(last && signed && signed.getTime() <= last.getTime());

async function gapsOf(tx: Tx, branchId: Buffer): Promise<Span[]> {
  return tx.branchCoverageGap.findMany({ where: { branchId }, orderBy: { startsAt: 'asc' }, select: { startsAt: true, endsAt: true } });
}

async function writeGaps(tx: Tx, companyId: Buffer, branchId: Buffer, gaps: Span[], transactionId: string, paidUntil: Date | null) {
  await tx.branchCoverageGap.deleteMany({ where: { branchId } });
  for (const g of gaps) {
    await tx.branchCoverageGap.create({ data: { id: newUuidV7Bin(), companyId, branchId, startsAt: g.startsAt, endsAt: g.endsAt, appleTransactionId: transactionId } });
  }
  await tx.branchEntitlement.update({ where: { branchId }, data: { paidUntil, version: { increment: 1 } } });
}

export async function refundTx(tx: Tx, input: { transactionId: string; at: Date; signedAt: Date | null }): Promise<RefundOutcome> {
  const row = await lockRow(tx, input.transactionId);
  if (!row) return 'unknown';
  if (stale(row.lastEventAt, input.signedAt)) return 'stale';
  if (row.status === 'refunded') return 'already';
  const lastEventAt = input.signedAt ?? row.lastEventAt;
  const period = await tx.branchPeriod.findFirst({ where: { appleTransactionId: input.transactionId } });
  if (!period || row.status !== 'granted') {
    // A held seat, a seat, or Sandbox access: no paid term of a store to cut.
    await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'refunded', refundedAt: input.at, lastEventAt } });
    return 'refunded';
  }
  const { branchId, companyId } = period;
  await tx.$queryRaw(Prisma.sql`SELECT id FROM branch_entitlements WHERE branch_id = ${branchId} FOR UPDATE`);
  const segments = row.cycle > 0 ? await tx.appleRestoredSegment.findMany({ where: { appleTransactionId: input.transactionId, cycle: row.cycle }, orderBy: { seq: 'asc' } }) : [];
  const pieces: Span[] = row.cycle > 0 ? segments.map((s) => ({ startsAt: s.startsAt, endsAt: s.cutAt ?? s.endsAt })) : [{ startsAt: period.startsAt, endsAt: period.cutAt ?? period.endsAt! }];
  const c = cut(pieces, input.at);
  if (row.cycle > 0) {
    for (let i = 0; i < segments.length; i++) await tx.appleRestoredSegment.update({ where: { id: segments[i].id }, data: { cutAt: c.cutAt[i] } });
  } else {
    await tx.branchPeriod.update({ where: { id: period.id }, data: { cutAt: c.cutAt[0] } });
  }
  await tx.branchPeriod.update({ where: { id: period.id }, data: { refundedAt: input.at } });
  const e = await tx.branchEntitlement.findUnique({ where: { branchId }, select: { paidUntil: true } });
  const g = addGaps(await gapsOf(tx, branchId), e?.paidUntil ?? null, c.removed);
  await writeGaps(tx, companyId, branchId, g.gaps, input.transactionId, g.paidUntil);
  await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'refunded', refundedAt: input.at, removedMs: BigInt(c.removedMs), lastEventAt } });
  return 'refunded';
}

export async function reversalTx(tx: Tx, input: { transactionId: string; now: Date; signedAt: Date | null }): Promise<ReversalOutcome> {
  const row = await lockRow(tx, input.transactionId);
  if (!row) return 'unknown';
  if (stale(row.lastEventAt, input.signedAt)) return 'stale';
  const lastEventAt = input.signedAt ?? row.lastEventAt;
  if (row.status !== 'refunded') {
    // Arrived before its refund (or twice): remembered, so the older refund arriving later is ignored.
    if (input.signedAt) await tx.appleTransaction.update({ where: { id: row.id }, data: { lastEventAt } });
    return 'not_refunded';
  }
  // Refunded while held (never granted): back to held, never to granted without a seat, and looked at again at once.
  if (!row.grantedAt && row.rejectReason === HELD_SEAT_REASON) {
    await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'rejected', refundedAt: null, lastEventAt } });
    const intent = row.intentId ? await tx.applePurchaseIntent.findUnique({ where: { id: row.intentId }, select: { companyId: true, targetId: true } }) : null;
    if (intent) await reconsiderHeldSeatsTx(tx, { companyId: intent.companyId, branchId: intent.targetId, now: input.now });
    return 'reinstated';
  }
  const period = await tx.branchPeriod.findFirst({ where: { appleTransactionId: input.transactionId } });
  if (!period || row.removedMs === null) {
    // Nothing was cut (a seat, Sandbox access, or a refund recorded before 0143): the purchase simply stands again.
    await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'granted', refundedAt: null, lastEventAt } });
    await tx.branchPeriod.updateMany({ where: { appleTransactionId: input.transactionId }, data: { refundedAt: null } });
    return 'reinstated';
  }
  const { branchId, companyId } = period;
  await tx.$queryRaw(Prisma.sql`SELECT id FROM branch_entitlements WHERE branch_id = ${branchId} FOR UPDATE`);
  const e = await tx.branchEntitlement.findUnique({ where: { branchId }, select: { paidUntil: true } });
  const f = fill(Number(row.removedMs), input.now, await gapsOf(tx, branchId), e?.paidUntil ?? null);
  const cycle = row.cycle + 1;
  for (let i = 0; i < f.segments.length; i++) {
    await tx.appleRestoredSegment.create({
      data: { id: newUuidV7Bin(), companyId, branchId, appleTransactionId: input.transactionId, cycle, seq: i + 1, startsAt: f.segments[i].startsAt, endsAt: f.segments[i].endsAt },
    });
  }
  await writeGaps(tx, companyId, branchId, f.gaps, input.transactionId, f.paidUntil);
  await tx.branchPeriod.update({ where: { id: period.id }, data: { refundedAt: null } });
  await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'granted', refundedAt: null, removedMs: null, cycle, lastEventAt } });
  await tx.subscription.updateMany({ where: { companyId, OR: [{ currentPeriodEnd: null }, { currentPeriodEnd: { lt: f.paidUntil } }] }, data: { currentPeriodEnd: f.paidUntil, version: { increment: 1 } } });
  await reconsiderHeldSeatsTx(tx, { companyId, branchId, now: input.now });
  return 'reinstated';
}

/** The restored segments of a purchase's current cycle, for the Owner's purchase list. */
export async function restoredOf(tx: Pick<Tx, 'appleRestoredSegment'>, transactionId: string, cycle: number): Promise<Span[]> {
  if (cycle === 0) return [];
  const rows = await tx.appleRestoredSegment.findMany({ where: { appleTransactionId: transactionId, cycle }, orderBy: { seq: 'asc' } });
  return rows.map((r) => ({ startsAt: r.startsAt, endsAt: r.cutAt ?? r.endsAt })).filter((s) => s.endsAt > s.startsAt);
}
