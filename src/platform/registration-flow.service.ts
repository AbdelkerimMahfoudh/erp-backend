import { normaliseEmail } from '../auth/identifier';
import { PlatformAuditService } from './platform-audit.service';
import { BadRequestException, ConflictException, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { ContactChannel } from '@prisma/client';
import { normalisePhone } from '../auth/identifier';
import { WhatsAppRecords } from '../messaging/whatsapp-records';
import { acceptedConsentVersion, consentLocaleOf, type ConsentSource } from '../messaging/whatsapp-consent';
import { RegistrationService } from './registration.service';
import { RegistrationContinuationService, CONTINUATION_TTL_SECONDS } from './registration-continuation.service';
import { ContactDeliveryProvider } from './contact-delivery';
import type { ContinueConfirmDto, ContinueStartDto, RegisterDto } from './registration.dto';
import { AcquisitionService, AcquisitionUnavailableException } from '../acquisition/acquisition.service';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { HashingService } from '../common/security/hashing.service';
import { newUuidV7Bin, uuidToBin } from '../common/utils/uuid.util';
import { generateIntentToken, hashIntentToken, maskPhone } from '../auth/otp/otp-code.util';
import { ContactVerificationService } from './contact-verification.service';
import { claimedBy, OwnerIdentityTakenError } from './owner-identity/owner-identity';

type RegistrationDoor = { source: Extract<ConsentSource, 'mobile_registration' | 'website_registration'>; ip?: string | null };

/**
 * A business registering itself — the one flow behind both of its doors (0095, the owner's decision Q1 of
 * 2026-10-13): the website's `platform/register*` and the app's `auth/register*`.
 *
 * Both controllers hand their bodies here and add nothing, so the two doors cannot drift apart: the same refusal
 * before anything is saved, the same continuation, the same session at the end, and the same free trial eligibility —
 * eligible, never started. Starting the trial is the Owner's explicit act on the website, and nothing on either door
 * does it.
 */
@Injectable()
export class RegistrationFlowService {
  constructor(
    private readonly registration: RegistrationService,
    private readonly continuation: RegistrationContinuationService,
    private readonly delivery: ContactDeliveryProvider,
    @Optional() private readonly whatsappRecords?: WhatsAppRecords,
    @Optional() private readonly acquisition?: AcquisitionService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly hashing?: HashingService,
    @Optional() private readonly verification?: ContactVerificationService,
    @Optional() private readonly audit?: PlatformAuditService,
  ) {}

  /** The one refusal for a contact that already has an account: no detail of whose, nothing created, nothing sent. */
  private async refuseTakenContact(channel: 'phone' | 'email', ip: string | null): Promise<never> {
    await this.audit?.record({ admin: null, actor: 'registration', action: 'registration.contact_unavailable', targetType: 'Registration', after: { channel }, ip });
    throw new ConflictException({
      code: 'CONTACT_UNAVAILABLE_FOR_SIGNUP',
      message: 'This number is already connected to a Dukan account. Sign in or recover access.',
    });
  }

  private async holdOf(token: string) {
    if (!this.prisma) return null;
    const hold = await this.prisma.registrationHold.findUnique({ where: { tokenHash: hashIntentToken(token) } });
    return hold && !hold.consumedAt && hold.expiresAt > new Date() ? hold : null;
  }

  /**
   * Create the business, its Owner and its pending subscription, and hand back the continuation that finishes it.
   * `door` is the controller's, never the request's: where the WhatsApp consent was given, and the address it came from.
   */
  async register(dto: RegisterDto, door: RegistrationDoor) {
    /*
     * Before anything is created (2026-10-05). A registration can only finish
     * by proving the contact, so a server that cannot send that code must
     * refuse here — not create a pending business whose Owner then waits for a
     * code that is never coming, and can sign in to *Waiting for activation*
     * meanwhile (`docs/67` RC-02). The same rule the deletion flow follows
     * (`56bddbe`): refused up front, and nothing was saved.
     *
     * The WhatsApp number is the contact (0099; the owner's brief of
     * 2026-10-18): mandatory, verified here, and what the free trial waits for.
     * An email address given beside it is optional, verified later from the
     * account if the Owner wants it, and asks nothing of this server now — so
     * only the number can refuse a registration.
     *
     * 0141 (owner, 2026-12-08): verifying by EMAIL is the other normal option — see `registerByEmail`.
     */
    if (dto.verifyBy === 'email') return this.registerByEmail(dto, door);
    const phone = dto.phone?.trim() ? normalisePhone(dto.phone) : null;
    if (!phone) {
      throw new BadRequestException('Give your WhatsApp number — it is how your account is verified and how Dukan ERP reaches you.');
    }
    /*
     * The operational WhatsApp consent (D213), checked before anything is saved, in every mode: no registration
     * finishes without the person's explicit agreement to the copy in force — never inferred from the number being
     * typed or, later, verified. A missing or earlier version is refused with nothing saved.
     */
    const consentVersion = acceptedConsentVersion(dto.whatsappConsentVersion);
    const consentLocale = consentLocaleOf(dto.whatsappConsentLocale, dto.language);
    if (!this.whatsappRecords) {
      throw new ServiceUnavailableException({
        code: 'registration_unavailable',
        message: 'Registration cannot be completed right now: the WhatsApp consent cannot be recorded. Nothing was saved.',
      });
    }
    if (!this.delivery.canDeliver('phone', phone)) {
      const unavailableContacts: ContactChannel[] = ['phone'];
      throw new ServiceUnavailableException({
        code: 'registration_unavailable',
        message: 'Registration cannot be completed right now: a verification code cannot be sent to this WhatsApp number. Nothing was saved.',
        unavailableContacts,
      });
    }
    return this.create(dto, door, {
      phone,
      email: dto.email?.trim() ? normaliseEmail(dto.email) : null,
      consent: { version: consentVersion, locale: consentLocale },
    });
  }

  /**
   * Verify by email (0141): the email is the contact and no phone number is taken (see `RegisterDto.verifyBy`). The
   * same refusal before anything is saved when no real email provider is on, and the same code service afterwards —
   * same expiry, single use, send and attempt limits as a WhatsApp code.
   */
  private async registerByEmail(dto: RegisterDto, door: RegistrationDoor) {
    const email = dto.email?.trim() ? normaliseEmail(dto.email) : null;
    if (!email) throw new BadRequestException('Give your email address — the code that verifies your account is sent there.');
    if (dto.phone?.trim()) {
      throw new BadRequestException('Leave the WhatsApp number out when verifying by email — add and verify it later from your account.');
    }
    if (!this.delivery.canDeliver('email', email)) {
      const unavailableContacts: ContactChannel[] = ['email'];
      throw new ServiceUnavailableException({
        code: 'registration_unavailable',
        message: 'Registration cannot be completed right now: a verification code cannot be sent by email. Nothing was saved.',
        unavailableContacts,
      });
    }
    return this.create({ ...dto, phone: undefined }, door, { phone: null, email, consent: null });
  }

  private async create(
    dto: RegisterDto,
    door: RegistrationDoor,
    contact: { phone: string | null; email: string | null; consent: { version: string; locale: 'en' | 'ar' | 'fr' } | null },
  ) {
    const { phone, email } = contact;

    /*
     * Where the business came from (0103, D221), if anywhere: at most one source, and a caller who has spent their
     * wrong guesses cannot use the registration as one more. A source refused inside the registration counts as one.
     */
    const claimed = { promoCode: dto.promoCode, referralToken: dto.referralToken };
    if (!this.acquisition && (claimed.promoCode?.trim() || claimed.referralToken?.trim())) {
      throw new AcquisitionUnavailableException(claimed.promoCode?.trim() ? 'promoter' : 'user_invite');
    }
    const acquisition = this.acquisition?.claimOf(claimed) ?? null;
    if (acquisition) this.acquisition!.assertMayClaim(door.ip);

    // A retry of a registration that already made its business is that business's, never a hold.
    // Post-Build-4 (owner, 2026-11-04; supersedes the D227 hold): a contact already attached to an account stops the new
    // account here, before any code is generated or sent and before anything is created. One generic answer for the
    // number and the email alike; the route's throttle limits the probing, and each refusal is audited without the contact.
    if (this.prisma) {
      const seen = await this.prisma.registrationAttempt.findUnique({ where: { idempotencyKey: dto.idempotencyKey }, select: { companyId: true } });
      const taken = !seen?.companyId && (phone && (await claimedBy(this.prisma, 'phone', phone)) ? 'phone' : email && (await claimedBy(this.prisma, 'email', email)) ? 'email' : null);
      if (taken) await this.refuseTakenContact(taken, door.ip ?? null);
    }

    const result = await this.registration.register({
      idempotencyKey: dto.idempotencyKey,
      ownerName: dto.ownerName,
      ownerNameAr: dto.ownerNameAr,
      businessName: dto.businessName,
      businessNameAr: dto.businessNameAr,
      branchName: dto.branchName,
      branchNameAr: dto.branchNameAr,
      activity: dto.activity,
      city: dto.city,
      email: dto.email,
      phone: dto.phone,
      password: dto.password,
      language: dto.language,
      // A business that registers itself may claim one free trial (0095). Eligible — not started.
      trialEligible: true,
      acquisition,
    }).catch((e: unknown) => {
      if (e instanceof AcquisitionUnavailableException) this.acquisition?.recordRefusedClaim(door.ip);
      // Lost the race for the number: the same answer as if it had been taken already.
      // Lost a race for the contact: the unique index decided, and the answer is the same refusal.
      if (e instanceof OwnerIdentityTakenError) return null;
      throw e;
    });
    if (!result) return this.refuseTakenContact(phone ? 'phone' : 'email', door.ip ?? null);

    /*
     * A continuation, never a session.
     *
     * Registration proves somebody filled a form. It does not prove they can
     * read the address they typed, so it cannot be the thing that signs them
     * in. The continuation carries the attempt forward and buys exactly one
     * thing: the completion of THIS registration, once, after the code bound to
     * it is proved.
     *
     * Issued only for a registration that is still incomplete. A retry that
     * recognises an already-completed registration gets no new credential —
     * otherwise a public idempotency key would be a way to mint one.
     */
    const owner = await this.registration.pendingOwnerFor(result.companyId);
    // The agreement is recorded against the Owner it belongs to, with the language it was shown in and an audit event,
    // before the code is sent — PENDING (D213): it authorises only that code, and becomes the consent in force only when
    // the number is verified. A retry of the same registration writes nothing new: it is the same agreement.
    if (owner && phone && contact.consent && this.whatsappRecords) {
      await this.whatsappRecords.recordPending({
        number: phone,
        version: contact.consent.version,
        locale: contact.consent.locale,
        companyId: owner.companyId,
        userId: owner.userId,
        source: door.source,
        ip: door.ip ?? null,
      });
    }
    const continuation = owner
      ? await this.continuation.issue(owner.companyId, owner.userId)
      : null;

    return {
      status: result.status,
      created: result.created,
      publicStoreId: result.publicStoreId,
      /** The first branch's activity as recorded (D154) — on a retry, what the winner recorded. */
      activity: result.activity,
      /** Whether the business holds an unused free trial (0095): eligible and not started — never a trial running. */
      trialEligible: result.trialEligible,
      /** Where the code will go. From the OWNER RECORD, not from the request. */
      verification: owner ? { destination: owner.destinationMasked, channel: owner.channel } : null,
      continuation: continuation
        ? {
            token: continuation.token,
            expiresAt: continuation.expiresAt,
            expiresInSeconds: CONTINUATION_TTL_SECONDS,
          }
        : null,
      next: continuation ? 'verify_contact' : 'sign_in',
    };
  }

  /**
   * Send the code for THIS registration, and bind the challenge to it.
   *
   * Public because it runs before any session exists, but not open: it does
   * nothing without a valid continuation, and the destination comes from the
   * Owner record rather than the request, so a stolen continuation cannot
   * redirect a code somewhere else.
   */
  async startVerification(dto: ContinueStartDto, ip: string | null = null) {
    const hold = await this.holdOf(dto.continuation);
    if (hold) {
      const started = await this.verification!.start(hold.destination, dto.language);
      const challengeId = await this.verification!.latestChallengeFor(hold.destination);
      await this.prisma!.registrationHold.update({ where: { id: hold.id }, data: { challengeId } });
      return { delivery: started.delivery };
    }
    const result = await this.continuation.startChallenge(dto.continuation, dto.language);
    if (!result.ok) {
      // One shape for every refusal: a caller must not be able to tell an
      // expired continuation from an unknown one, or probe which addresses
      // exist.
      throw new BadRequestException('That registration cannot be continued.');
    }
    // 0141: which channel carried the code, for WhatsApp and email alike — never the code or the full contact.
    await this.audit?.record({ admin: null, actor: 'registration', action: 'registration.verification_sent', targetType: 'Registration', after: { channel: result.destination.includes('@') ? 'email' : 'phone' }, ip });
    return { delivery: result.delivery };
  }

  /**
   * Prove the code and finish, receiving one ordinary Owner session.
   *
   * The session comes from `SessionsService` exactly as a password sign-in
   * would. It carries no extra authority, no platform-administrator rights, and
   * the subscription stays pending — being signed in is not being entitled, and
   * an eligible business's free trial is still not started.
   */
  async confirmVerification(dto: ContinueConfirmDto, context: { ip?: string; userAgent?: string }) {
    const hold = await this.holdOf(dto.continuation);
    if (hold) {
      const checked = hold.challengeId ? await this.verification!.confirmChallenge(hold.challengeId, dto.code) : 'gone';
      if (checked === 'wrong' || checked === 'gone') throw new BadRequestException('That code did not match.');
      await this.prisma!.registrationHold.updateMany({ where: { id: hold.id, consumedAt: null }, data: { consumedAt: new Date() } });
      // Only now, to whoever holds the phone: no business name, nothing else.
      throw new ConflictException({
        code: 'existing_owner_sign_in',
        message: 'This number already has a Dukan account. Sign in, then add a store from inside your account.',
      });
    }
    const result = await this.continuation.complete(dto.continuation, dto.code, context);
    if (!result.ok) {
      throw new BadRequestException('That code did not match.');
    }
    await this.audit?.record({ admin: null, actor: 'registration', action: 'registration.verified', targetType: 'Company', targetId: uuidToBin(result.companyId), after: { channel: result.channel }, ip: context.ip ?? null });
    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresIn: result.expiresIn,
    };
  }
}
