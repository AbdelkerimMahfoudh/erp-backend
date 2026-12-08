import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { binToUuid, newUuidV7Bin, uuidToBin } from '../../common/utils/uuid.util';
import { BranchEntitlementService } from '../../entitlement/branch-entitlement.service';
import { CLOCK, type Clock } from '../../entitlement/clock';
import { activatePendingBranchesTx } from '../../platform/branch-activation';
import { parseAppleProduct } from '../apple-products';
import { APPLE_VERIFIER, type AppleVerifier, type VerifiedTransaction } from './apple-verifier';

/** An intent lives a day: long enough for an interrupted purchase, short enough that a stale one is refused. */
export const INTENT_TTL_MS = 24 * 60 * 60_000;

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
 * Seats (target `seat`) are refused until decisions D3/D4 settle how a seat is dated.
 */
@Injectable()
export class ApplePurchaseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly branches: BranchEntitlementService,
    @Inject(APPLE_VERIFIER) private readonly verifier: AppleVerifier,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async createIntent(companyId: Buffer, userId: string, productId: string, target: IntentTarget): Promise<{ appAccountToken: string; expiresAt: string }> {
    const product = parseAppleProduct(productId);
    if (!product) throw new BadRequestException('unknown_product');
    if (target.kind === 'seat' || product.kind === 'seat') throw new BadRequestException('seats_not_available');

    let targetId: Buffer;
    if (target.kind === 'store') {
      targetId = uuidToBin(target.branchId);
      const b = await this.prisma.branch.findFirst({ where: { id: targetId, companyId, type: 'store', deletedAt: null }, select: { activity: true } });
      if (!b) throw new NotFoundException('store_not_found');
      if (b.activity !== product.activity) throw new BadRequestException('product_activity_mismatch');
    } else {
      targetId = uuidToBin(target.requestId);
      const r = await this.prisma.seatAllocation.findFirst({
        where: { id: targetId, companyId, kind: 'store', status: 'pending_payment', replacesBranchId: null },
        select: { activityTo: true },
      });
      if (!r) throw new NotFoundException('request_not_found');
      if ((r.activityTo ?? 'electronics') !== product.activity) throw new BadRequestException('product_activity_mismatch');
    }

    const now = this.clock.now();
    const appAccountToken = randomUUID();
    const expiresAt = new Date(now.getTime() + INTENT_TTL_MS);
    await this.prisma.applePurchaseIntent.create({
      data: { id: newUuidV7Bin(), companyId, userId: uuidToBin(userId), appAccountToken, productId, targetKind: target.kind, targetId, months: product.months, createdAt: now, expiresAt },
    });
    return { appAccountToken, expiresAt: expiresAt.toISOString() };
  }

  /** From the app (purchase or restore): the JWS Apple gave it. `companyId` is the caller's business. */
  async submitSignedTransaction(companyId: Buffer, signedTransaction: string): Promise<TransactionOutcome> {
    const t = await this.verifier.verifyTransaction(signedTransaction);
    const out = await this.recordTransaction(t);
    const row = await this.prisma.appleTransaction.findUnique({ where: { transactionId: t.transactionId }, select: { companyId: true } });
    // Someone else's purchase: never confirm or deny its details to this caller.
    if (row?.companyId && !row.companyId.equals(companyId)) throw new ConflictException('transaction_not_yours');
    return out;
  }

  /**
   * Records a verified transaction once, and grants its period once. Safe to call again with the same transaction.
   * Exported for the notification handler and tests.
   */
  async recordTransaction(t: VerifiedTransaction, attempt = 1): Promise<TransactionOutcome> {
    const known = await this.prisma.appleTransaction.findUnique({ where: { transactionId: t.transactionId } });
    if (known) return { transactionId: t.transactionId, status: known.status, rejectReason: known.rejectReason, fresh: false };
    try {
      return await this.prisma.$transaction((tx) => this.grantTx(tx, t));
    } catch (e) {
      // A concurrent delivery of the same purchase: either it recorded first (unique transaction_id), or MySQL chose
      // this one as the deadlock victim on the store's row lock (P2034). Look again: theirs stands, nothing is doubled.
      if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === 'P2002' || e.code === 'P2034') && attempt < 3) {
        return this.recordTransaction(t, attempt + 1);
      }
      throw e;
    }
  }

  private async grantTx(tx: Prisma.TransactionClient, t: VerifiedTransaction): Promise<TransactionOutcome> {
    const now = this.clock.now();
    const base = {
      id: newUuidV7Bin(),
      transactionId: t.transactionId,
      originalTransactionId: t.originalTransactionId,
      productId: t.productId,
      environment: t.environment,
      appAccountToken: t.appAccountToken ?? null,
      purchaseDate: t.purchaseDate,
      createdAt: now,
    };
    const reject = async (reason: string, intentId: Buffer | null = null, companyId: Buffer | null = null): Promise<TransactionOutcome> => {
      await tx.appleTransaction.create({ data: { ...base, intentId, companyId, status: 'rejected', rejectReason: reason } });
      return { transactionId: t.transactionId, status: 'rejected', rejectReason: reason, fresh: true };
    };

    if (t.revocationDate) return reject('revoked_before_grant');
    const product = parseAppleProduct(t.productId);
    if (!product) return reject('unknown_product');
    if (!t.appAccountToken) return reject('no_account_token');
    const intent = await tx.applePurchaseIntent.findUnique({ where: { appAccountToken: t.appAccountToken.toLowerCase() } });
    if (!intent) return reject('no_intent');
    if (intent.productId !== t.productId) return reject('product_mismatch', intent.id, intent.companyId);
    // Expiry is checked against Apple's purchase date: a purchase made in time and delivered late still counts.
    if (t.purchaseDate > intent.expiresAt) return reject('intent_expired', intent.id, intent.companyId);
    if (intent.usedAt) return reject('intent_used', intent.id, intent.companyId);

    const actor = `apple:${t.transactionId}`;
    if (intent.targetKind === 'store') {
      await this.branches.applyPaidTx(tx, {
        companyId: intent.companyId,
        branchId: intent.targetId,
        months: intent.months,
        amount: null,
        paymentId: null,
        proofId: null,
        actor,
        now,
        appleTransactionId: t.transactionId,
      });
    } else if (intent.targetKind === 'store_request') {
      const sub = await tx.subscription.findFirst({ where: { companyId: intent.companyId }, select: { id: true } });
      if (!sub) return reject('no_subscription', intent.id, intent.companyId);
      const opened = await activatePendingBranchesTx(tx, {
        companyId: intent.companyId,
        subscriptionId: sub.id,
        paymentId: null,
        proofId: null,
        months: intent.months,
        actor,
        reference: `Apple ${t.transactionId}`,
        now,
        branches: this.branches,
        onlyRequestId: intent.targetId,
        appleTransactionId: t.transactionId,
      });
      // The request was opened some other way (a website payment) after the intent: nothing left to buy.
      if (opened.length === 0) return reject('request_no_longer_pending', intent.id, intent.companyId);
    } else {
      return reject('seats_not_available', intent.id, intent.companyId);
    }

    await tx.applePurchaseIntent.update({ where: { id: intent.id }, data: { usedAt: now } });
    await tx.appleTransaction.create({ data: { ...base, intentId: intent.id, companyId: intent.companyId, status: 'granted', grantedAt: now } });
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
      await tx.appleTransaction.update({ where: { id: row.id }, data: { status: 'granted', refundedAt: null } });
      await tx.branchPeriod.updateMany({ where: { appleTransactionId: transactionId }, data: { refundedAt: null } });
      return 'reinstated';
    });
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
