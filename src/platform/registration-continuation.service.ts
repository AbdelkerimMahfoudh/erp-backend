import { Injectable, Logger, Optional } from '@nestjs/common';
import { OtpPurpose } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../auth/sessions.service';
import { TokensService } from '../auth/tokens.service';
import { VerificationIntentService } from '../auth/otp/verification-intent.service';
import { ContactVerificationService } from './contact-verification.service';
import { TrialSetupService } from './trial/trial-setup.service';
import { WhatsAppRecords } from '../messaging/whatsapp-records';
import { binToUuid } from '../common/utils/uuid.util';
import { NoticeService } from '../notices/notice.service';
import { AppConfigService } from '../common/config/app-config.service';
import { PlatformAuditService } from './platform-audit.service';
import { startAutomaticTrialTx } from './trial/automatic-trial';

/**
 * Finishing a registration, and only that.
 *
 * Creating an account on the phone ends with the Owner signed in. Registration
 * returns no session, and the password they just invented is deliberately never
 * replayed to simulate a login — so something has to carry authority from
 * "this person just created this company" to "this person is now signed in".
 *
 * ## Why a fact about a contact address cannot be that something
 *
 * The obvious shortcut is `isVerified(destination)`. It is wrong, and wrong in
 * a way that is easy to miss: it answers for the **most recent consumed
 * verification of a destination, ever**, with no bound on when, by whom, or in
 * which attempt. An endpoint trusting it would issue an Owner session to
 * anyone who could reach it and name an address somebody had once verified —
 * no password anywhere in the story. That is not a weaker login; it is not a
 * login at all.
 *
 * ## The chain this implements instead
 *
 *     one registration attempt
 *   + one short-lived continuation credential
 *   + one verification challenge bound to that attempt
 *   + successful consumption of that exact challenge
 *   = one normal Owner session
 *
 * Every link is checked, and the last two are consumed together in one
 * transaction so neither can be spent without the other.
 *
 * ## What the continuation is not
 *
 * Not an access token. The tenant guard does not accept it, the administration
 * guard does not accept it, and it authorises no request. It buys exactly one
 * thing, once: the completion of the registration that minted it.
 */

/**
 * Fifteen minutes: long enough to read a code from an email on the same phone,
 * short enough that a captured continuation is almost always already dead. It
 * must never outlive the challenge it is bound to, and the challenge's own
 * expiry is checked independently at completion.
 */
export const CONTINUATION_TTL_SECONDS = 15 * 60;

export type CompletionFailure =
  | 'not_found'
  | 'expired'
  | 'consumed'
  | 'mismatch'
  | 'no_challenge'
  | 'wrong_code'
  | 'challenge_gone'
  | 'user_unavailable';

export type CompletionResult =
  | {
      ok: true;
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
      companyId: string;
      userId: string;
      /** The contact this completion proved (0141): WhatsApp number or email. */
      channel: 'email' | 'phone';
    }
  | { ok: false; reason: CompletionFailure };

@Injectable()
export class RegistrationContinuationService {
  private readonly log = new Logger('RegistrationContinuation');

  constructor(
    private readonly prisma: PrismaService,
    private readonly intents: VerificationIntentService,
    private readonly verification: ContactVerificationService,
    private readonly sessions: SessionsService,
    private readonly tokens: TokensService,
    private readonly trialSetup: TrialSetupService,
    @Optional() private readonly whatsappRecords?: WhatsAppRecords,
    @Optional() private readonly audit?: PlatformAuditService,
    @Optional() private readonly notices?: NoticeService,
    @Optional() private readonly config?: AppConfigService,
  ) {}

  /**
   * Mint a continuation for the Owner a registration transaction just created.
   *
   * Called by the registration flow itself, never by a client — a public
   * idempotency key must not be able to ask for one.
   */
  async issue(companyId: Buffer, userId: Buffer): Promise<{ token: string; expiresAt: string }> {
    const issued = await this.intents.issue({
      companyId,
      userId,
      purpose: OtpPurpose.registration_continuation,
      ttlSeconds: CONTINUATION_TTL_SECONDS,
    });

    // The company, never the credential.
    this.log.log(`registration continuation issued for company ${binToUuid(companyId)}`);
    return { token: issued.token, expiresAt: issued.expiresAt };
  }

  /**
   * Send a code, and bind the challenge it creates to this continuation.
   *
   * The binding is the point. Without it, completion would have to find a
   * challenge by destination, which is the destination lookup this whole design
   * exists to avoid.
   */
  async startChallenge(
    token: string,
    language: 'en' | 'ar' | 'fr',
  ): Promise<
    | { ok: true; destination: string; delivery: 'sent' | 'outbox' }
    | { ok: false; reason: CompletionFailure }
  > {
    const resolution = await this.intents.resolve(token, {
      purpose: OtpPurpose.registration_continuation,
    });
    if (!resolution.ok) return { ok: false, reason: resolution.reason };

    const user = await this.prisma.user.findUnique({
      where: { id: resolution.userId },
      select: { id: true, companyId: true, email: true, phone: true, isActive: true, deletedAt: true },
    });
    // Re-checked at send time rather than trusted from when the ticket was
    // minted: an account disabled in between must not receive a code.
    if (!user || !user.isActive || user.deletedAt) return { ok: false, reason: 'user_unavailable' };
    if (!user.companyId.equals(resolution.companyId)) return { ok: false, reason: 'mismatch' };

    /*
     * The destination comes from the OWNER RECORD, never from the request. A
     * caller holding a continuation must not be able to redirect the code to an
     * address of their choosing — that would turn a stolen continuation into a
     * way to take over the account. The WhatsApp number first (0099); an
     * email-only Owner registered before it was mandatory uses the address.
     */
    const destination = user.phone ?? user.email;
    if (!destination) return { ok: false, reason: 'user_unavailable' };

    const started = await this.verification.start(destination, language);
    const challengeId = await this.verification.latestChallengeFor(destination);
    if (!challengeId) return { ok: false, reason: 'no_challenge' };

    // Rebinding on resend is deliberate: the newest challenge is the only one
    // that can complete, so an older code stops working the moment a new one is
    // sent.
    await this.prisma.verificationIntent.update({
      where: { id: resolution.intentId },
      data: { challengeId },
    });

    return { ok: true, destination, delivery: started.delivery };
  }

  /**
   * Spend the continuation and its bound challenge, and issue one normal
   * session.
   *
   * Everything is re-checked here rather than trusted from earlier steps,
   * because "earlier" can be fifteen minutes ago and an account can be disabled
   * in between.
   */
  /** 0131: automatic trials are on (the default), and what starting one needs is here. */
  private automatic(): boolean {
    return !!this.audit && !!this.config?.automaticTrial;
  }

  async complete(
    token: string,
    code: string,
    context: { ip?: string; userAgent?: string } = {},
  ): Promise<CompletionResult> {
    const resolution = await this.intents.resolve(token, {
      purpose: OtpPurpose.registration_continuation,
    });
    if (!resolution.ok) return { ok: false, reason: resolution.reason };

    // No challenge bound means nothing was ever sent for THIS attempt. There is
    // no fallback to "some challenge for this address" — that is the hole.
    if (!resolution.challengeId) return { ok: false, reason: 'no_challenge' };

    const user = await this.prisma.user.findUnique({
      where: { id: resolution.userId },
      select: { id: true, companyId: true, phone: true, isActive: true, deletedAt: true },
    });
    if (!user || !user.isActive || user.deletedAt) return { ok: false, reason: 'user_unavailable' };
    if (!user.companyId.equals(resolution.companyId)) return { ok: false, reason: 'mismatch' };

    // The contact `start` sent the code to: the number when there is one (0099).
    const channel: 'email' | 'phone' = user.phone ? 'phone' : 'email';

    const checked = await this.verification.confirmChallenge(resolution.challengeId, code);
    if (checked === 'wrong') return { ok: false, reason: 'wrong_code' };
    if (checked === 'gone') return { ok: false, reason: 'challenge_gone' };

    const challengeId = resolution.challengeId;
    const secret = this.tokens.generateRefreshSecret();

    /*
     * One transaction, three things: the challenge is consumed, the
     * continuation is consumed, and the session is created. `consume` updates
     * conditionally on `consumed_at IS NULL`, so of two concurrent completions
     * exactly one wins and the loser is told the ticket is spent — it cannot
     * end with two sessions, or a spent ticket and no session.
     */
    const consumed = await this.intents.consume(resolution.intentId, async (tx) => {
      const { count } = await tx.contactVerification.updateMany({
        where: { id: challengeId, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      // Lost the race for the challenge itself. Refusing here rolls the whole
      // transaction back, including the continuation.
      if (count !== 1) throw new Error('challenge already consumed');

      /*
       * Mark the contact proved on the Owner record itself, in the same
       * transaction. This is also what makes the continuation un-reissuable:
       * `pendingOwnerFor` returns null once either timestamp is set, so a
       * replayed registration cannot mint a second credential for an account
       * that now has a working password.
       */
      const now = new Date();
      await tx.user.update({
        where: { id: user.id },
        data: channel === 'email' ? { emailVerifiedAt: now } : { phoneVerifiedAt: now },
      });
      // The number is proved: the agreement the Owner ticked at registration becomes the consent in force, in this
      // same transaction (D213) — never before, and never without the code.
      if (channel === 'phone' && user.phone && this.whatsappRecords) {
        await this.whatsappRecords.activatePending({ number: user.phone, userId: user.id, companyId: user.companyId, ip: context.ip ?? null }, tx);
      }

      /*
       * The registration is complete and the business usable: its free trial starts now, in this same transaction (0131;
       * the owner's brief of 2026-11-06) — 168 hours from this commit, with its record, audit and WhatsApp notice — or
       * not at all if anything here rolls back. A business that is not eligible (console-created, already started) is
       * left as it is; the notice is only queued, so the trial never waits for a message.
       */
      if (this.automatic()) {
        await startAutomaticTrialTx(tx, { companyId: user.companyId, ownerUserId: user.id, now: () => new Date(), source: 'registration', audit: this.audit! });
      }

      /*
       * On the SAME transaction. `auth_sessions` has a foreign key to `users`,
       * and the update above holds an exclusive lock on that row — an insert
       * from a second connection would wait for a lock this very transaction is
       * holding, and the request would die of a lock wait rather than of
       * anything being wrong.
       *
       * It also makes the rollback honest: if session creation fails, the
       * consumed challenge and continuation roll back with it, so nothing is
       * left half-spent.
       */
      return this.sessions.create({
        companyId: user.companyId,
        userId: user.id,
        secret,
        userAgent: context.userAgent,
        ip: context.ip,
        tx,
      });
    });

    if (!consumed.ok) return { ok: false, reason: 'consumed' };

    /*
     * The contact is proved and committed. A business that registered itself may now be owed the free trial's setup
     * instructions (0095): sent here, once, if every contact it gave is verified — with both, only after the number
     * is too. It never throws, and waits at most SETUP_DELIVERY_WAIT_MS for the providers before the delivery goes on
     * in the background (C14): the continuation is already spent, so the Owner's session below must reach the client
     * before any client gives up on the request.
     */
    // 0131: no setup link and no account-ready message any more — the trial already runs. Its notice and the reminders
    // are delivered in the background; the Owner's session never waits for them.
    if (this.automatic()) {
      void this.notices?.refresh(user.companyId).then(() => this.notices?.deliverNow());
    } else {
      await this.trialSetup.onContactsVerified(user.companyId, user.id);
    }

    const access = this.tokens.signAccessToken(
      binToUuid(user.id),
      binToUuid(user.companyId),
      binToUuid(consumed.result),
    );

    this.log.log(`registration completed for company ${binToUuid(user.companyId)}`);
    return {
      ok: true,
      accessToken: access.token,
      refreshToken: this.tokens.buildRefreshToken(binToUuid(consumed.result), secret),
      expiresIn: access.expiresIn,
      companyId: binToUuid(user.companyId),
      userId: binToUuid(user.id),
      channel,
    };
  }
}
