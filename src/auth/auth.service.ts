import { storesOfUser, storesText, storesTextAr, type NamedStore } from '../common/account-label';
import { Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AppConfigService } from '../common/config/app-config.service';
import { User } from '@prisma/client';
import { UsersService } from '../users/users.service';
import { HashingService } from '../common/security/hashing.service';
import { PrismaService } from '../prisma/prisma.service';
import { binToUuid, uuidToBin } from '../common/utils/uuid.util';
import { normalizeStoreCode } from '../common/utils/store-code.util';
import { classifyIdentifier } from './identifier';
import { TokensService } from './tokens.service';
import { SessionsService } from './sessions.service';
import { DevicesService, type DeviceEnrollment } from './devices.service';
import { LoginDto } from './dto/login.dto';
import { PlatformAuditService } from '../platform/platform-audit.service';
import { startAutomaticTrialTx } from '../platform/trial/automatic-trial';

export interface AuthTokenResponse {
  tokenType: 'Bearer';
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  user: {
    id: string;
    name: string;
    /** D225: the Arabic name; null until given. */
    nameAr: string | null;
    login: string;
    /** How this person signs in when they have no phone. Shown in Settings. */
    personalId: string;
    companyId: string;
    publicStoreId: string;
    /** A persistent test business (D217): the app says so from the first screen, as `/auth/me` does. */
    isTestBusiness: boolean;
  };
  /** Present ONLY when this login enrolled a new device. The secret appears here and nowhere else. */
  device?: DeviceEnrollment;
}

/**
 * The same phone, the same password, more than one shop (CP3).
 *
 * Returned INSTEAD of tokens, and only ever after the password has been
 * verified — the shop names in here are the thing that must not leak, so
 * nothing reaches this shape until the credential is proven.
 */
export interface AccountChoiceResponse {
  status: 'choose_account';
  /**
   * Short-lived and purpose-bound. It authorises exactly one thing: naming
   * which of these accounts to continue as. It is not an access token and
   * cannot be used as one.
   */
  continuationToken: string;
  expiresIn: number;
  /**
   * One entry per person the password matched. `stores` is what they choose among (D227). `companyName` stays for builds
   * up to 1.0.0 (3): the trading name, or those stores written out, never a parent invented from one of them.
   */
  accounts: { accountRef: string; companyName: string; companyNameAr: string | null; userName: string; userNameAr: string | null; tradingName: string | null; tradingNameAr: string | null; stores: NamedStore[] }[];
}

/**
 * The password matched the Owner of a registration whose contact was never verified (docs/132): no session yet — the
 * same continuation /auth/register gives, so the app goes straight to the code screen and finishes the registration.
 */
export interface VerifyContactResponse {
  status: 'verify_contact';
  continuation: { token: string; expiresAt: string; expiresInSeconds: number };
  verification: { destination: string; channel: 'email' | 'phone' };
}

export type LoginResult = AuthTokenResponse | AccountChoiceResponse | VerifyContactResponse;

/** How long somebody has to pick a shop before starting again. */
export const ACCOUNT_CHOICE_TTL_SECONDS = 120;

@Injectable()
export class AuthService {
  private readonly log = new Logger('AuthService');

  constructor(
    private readonly users: UsersService,
    private readonly hashing: HashingService,
    private readonly tokens: TokensService,
    private readonly sessions: SessionsService,
    private readonly devices: DevicesService,
    private readonly prisma: PrismaService,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  async login(dto: LoginDto, meta: { ip?: string; userAgent?: string }): Promise<LoginResult> {
    /*
     * Tenant resolution from the CREDENTIAL, not from the client.
     *
     * The caller no longer names a company. They type one identifier — their
     * email address or their WhatsApp number — and the server works out who
     * that is and which company they belong to. Nothing about the tenant is
     * trusted from an unauthenticated request, which is strictly stronger than
     * the old arrangement where a Store ID selected the company before any
     * credential had been checked.
     *
     * A generated personal ID is still accepted here, and deliberately is not
     * offered anywhere in the sign-in UI. It is the **transitional legacy
     * path**: when email/WhatsApp sign-in landed, every active user had
     * neither contact on file, so refusing it would have locked all of them
     * out. It is removed once those accounts carry a real contact — see
     * `docs/36`. Nothing else about the login differs between the three kinds.
     *
     * Non-enumerating and timing-even: an unrecognised identifier, a real one
     * with the wrong password, and a disabled account all produce the SAME
     * generic failure, and every path spends at least one Argon2 verify so
     * "no such person" cannot be told from "wrong password" by timing.
     */
    const identifier = classifyIdentifier(dto.identifier);

    const candidates =
      identifier.kind === 'unrecognised' || identifier.value === null
        ? []
        : await this.users.findCandidatesForAuth(identifier.kind, identifier.value);

    /*
     * A contact is unique only within a company, so the same email address or
     * the same number may belong to a person at two shops. Each candidate is
     * checked, and the password decides — no company name is read, let alone
     * returned, before one has matched.
     */
    const matches: typeof candidates = [];
    for (const candidate of candidates) {
      if (await this.hashing.verify(candidate.passwordHash, dto.password)) {
        matches.push(candidate);
      }
    }

    // Always spend one verify when there was nothing to check against.
    if (candidates.length === 0) await this.hashing.verifyDummy(dto.password);

    if (matches.length === 0) {
      throw new UnauthorizedException('Invalid credentials');
    }

    /*
     * More than one shop matched the same phone AND the same password.
     * Genuinely ambiguous, and only now — after the credential is proven — may
     * the shops be named. The alternative the brief rules out is asking for a
     * Store ID up front, which would put the burden back on the shopkeeper.
     */
    if (matches.length > 1) {
      return this.accountChoice(matches);
    }

    const user = matches[0];
    const unfinished = await this.unfinishedRegistration(user);
    if (unfinished) return unfinished;
    return this.completeLogin(user, dto, meta);
  }

  /**
   * The Owner of a self-registered business whose contact was never verified: the continuation, not a session
   * (docs/132). Before this, signing in handed them a session for a business that could not open, with no way back to
   * the code. Only after the password matched; nothing about the account is said otherwise.
   */
  private async unfinishedRegistration(user: User): Promise<VerifyContactResponse | null> {
    if (!this.moduleRef || user.emailVerifiedAt || user.phoneVerifiedAt) return null;
    // Loaded here, not at the top: the platform module imports this one.
    const { RegistrationService } = await import('../platform/registration.service');
    const { RegistrationContinuationService, CONTINUATION_TTL_SECONDS } = await import('../platform/registration-continuation.service');
    const registration = this.moduleRef.get(RegistrationService, { strict: false });
    const owner = await registration.pendingOwnerFor(binToUuid(user.companyId));
    if (!owner || !owner.userId.equals(user.id)) return null;
    const continuation = await this.moduleRef.get(RegistrationContinuationService, { strict: false }).issue(owner.companyId, owner.userId);
    return {
      status: 'verify_contact',
      continuation: { token: continuation.token, expiresAt: continuation.expiresAt, expiresInSeconds: CONTINUATION_TTL_SECONDS },
      verification: { destination: owner.destinationMasked, channel: owner.channel },
    };
  }

  /**
   * Everything after the credential is proven (CP3).
   *
   * Shared by the direct path and the account chooser, so device recognition,
   * session creation and the response shape have exactly one implementation.
   * Two copies of this would drift, and the half that drifted would be the
   * one handling the rarer multi-shop case — the one nobody exercises.
   */
  private async completeLogin(
    // The whole row:  and the device path both read fields
    // beyond the few the credential check needed.
    user: User,
    dto: LoginDto,
    meta: { ip?: string; userAgent?: string },
  ): Promise<AuthTokenResponse> {
    const company = await this.prisma.company.findUnique({
      where: { id: user.companyId },
      select: { id: true, isActive: true, publicStoreId: true, isTest: true },
    });

    // A dormant company is refused with the same generic message: whether a
    // business exists is not something an unauthenticated caller may learn.
    if (!company || !company.isActive) {
      throw new UnauthorizedException('Invalid credentials');
    }

    /*
     * Device identity (F1 Stage 3 / 3.1).
     *
     * The recognition decision is made BEFORE a session exists, so a rejected
     * credential claim leaves nothing behind — no session, no device, no token,
     * no `lastLogin` bump. Five cases, kept structurally distinct:
     *
     *   A. No credential at all → a genuinely new or locally reset install.
     *      Enroll on the password-era path, trust recorded honestly as
     *      `password` (a password was verified; a phone was not — distinct from
     *      `otp`).
     *   B. A valid, complete pair for this user → recognise and attach.
     *   C. Known id, WRONG secret  ┐
     *   D. Unknown id with a secret ├─ a failed/invalid/stale CLAIM. Fail CLOSED:
     *   E. Revoked id + credential  ┘  no new device, no rotation, no secret, no
     *      authorization — a controlled error. Enrolling here would mint a
     *      trusted device from a bad claim and let repeated claims create
     *      unlimited device rows. When OTP exists (Stage 4), this is exactly
     *      where a verification challenge is issued instead of a hard refusal.
     *
     * A partially-supplied pair (id without secret, or secret without id) is a
     * claim too, and fails closed the same way.
     */
    const presented = dto.deviceCredential;
    const claimsCredential = Boolean(presented?.deviceId || presented?.deviceSecret);
    let recognisedDeviceId: Buffer | null = null;

    if (claimsCredential) {
      const known =
        presented!.deviceId && presented!.deviceSecret
          ? await this.devices.recognise(user.id, presented!.deviceId, presented!.deviceSecret)
          : null;
      /*
       * Owner, 2026-11-15: a credential that names no device of THIS user — an id never issued to them, one of a
       * business since deleted and recreated on the same number, another person's on a shared phone — proves nothing
       * either way, and presenting it buys nothing that presenting none (case A) would not: the password was verified,
       * so it is enrolled fresh, as a new install is. Only a claim on one of this user's own devices fails closed — a
       * wrong secret, or a revoked device — which is what the refusal protects.
       */
      if (!known && !(await this.devices.isOwnDevice(user.id, presented!.deviceId))) {
        // Fall through to case A below: a fresh enrollment.
      } else if (!known) {
        // Fail closed. The message names no id and echoes no secret, so the
        // failure cannot enumerate whether a device id exists or leak the claim.
        throw new UnauthorizedException({
          code: 'device_unrecognized',
          message:
            'This device could not be verified. Clear the saved device and sign in again to enroll it fresh.',
        });
      }
      recognisedDeviceId = known?.id ?? null;
    }

    const secret = this.tokens.generateRefreshSecret();
    const sessionId = await this.sessions.create({
      companyId: user.companyId,
      userId: user.id,
      secret,
      device: dto.device,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    await this.users.setLastLogin(user.id);
    await this.startLegacyTrial(user.companyId, user.id);

    let enrollment: DeviceEnrollment | undefined;
    if (recognisedDeviceId) {
      await this.devices.attach(sessionId, recognisedDeviceId);
    } else if (presented) {
      enrollment = await this.devices.enroll({
        companyId: user.companyId,
        userId: user.id,
        sessionId,
        trustMethod: 'password',
        meta: presented,
      });
    }

    // `company` is guaranteed here: `user` is set only when the company resolved
    // and was active, and we would have thrown otherwise.
    return { ...this.buildResponse(user, sessionId, secret, company!), device: enrollment };
  }

  /**
   * A self-registered business that became eligible before automatic trials (0131) and never claimed its trial: the
   * trial starts at its Owner's next successful sign-in — 168 hours from this instant, never from the account's creation —
   * once, atomically, with its notice. Anyone else, or a business not eligible, changes nothing. Never fails the sign-in.
   */
  private async startLegacyTrial(companyId: Buffer, userId: Buffer): Promise<void> {
    if (!this.config?.automaticTrial) return;
    try {
      const waiting = await this.prisma.trialEligibility.findFirst({
        where: { companyId, ownerUserId: userId, closedAt: null, company: { trialClaim: null } },
        select: { id: true },
      });
      if (!waiting) return;
      const audit = new PlatformAuditService(this.prisma);
      await this.prisma.$transaction((tx) => startAutomaticTrialTx(tx, { companyId, ownerUserId: userId, now: () => new Date(), source: 'sign_in', audit }));
    } catch (e) {
      this.log.warn(`Automatic trial not started at sign-in for company ${binToUuid(companyId)}: ${(e as Error).message}`);
    }
  }

  async refresh(refreshToken: string): Promise<AuthTokenResponse> {
    const parsed = this.tokens.parseRefreshToken(refreshToken);
    if (!parsed) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    let sessionId: Buffer;
    try {
      sessionId = uuidToBin(parsed.sessionId);
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const newSecret = this.tokens.generateRefreshSecret();
    const rotated = await this.sessions.rotate(sessionId, parsed.secret, newSecret);
    if (!rotated) {
      throw new UnauthorizedException('Invalid or expired session');
    }

    const user = await this.users.findById(rotated.userId);
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const company = await this.prisma.company.findUnique({
      where: { id: user.companyId },
      select: { publicStoreId: true, isTest: true },
    });
    if (!company) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.buildResponse(user, sessionId, newSecret, company);
  }

  /**
   * An **explicit** logout. This is the one gesture that costs the device its
   * standing trust: the next sign-in here should re-verify by OTP even though
   * it is the same phone.
   *
   * Closing the app, backgrounding it, losing the network or restoring a
   * session on launch never reach this method, and so never change device
   * trust — which is exactly the approved rule.
   *
   * Stage 3 records the requirement; Stage 4 enforces it.
   */
  async logout(userId: Buffer, refreshToken: string): Promise<{ success: true }> {
    const parsed = this.tokens.parseRefreshToken(refreshToken);
    if (parsed) {
      try {
        const sessionId = uuidToBin(parsed.sessionId);
        const deviceId = await this.sessions.deviceOf(sessionId, userId);
        await this.sessions.revoke(userId, sessionId);
        if (deviceId) await this.devices.markReverifyRequired(deviceId);
      } catch {
        /* malformed session id → nothing to revoke */
      }
    }
    return { success: true };
  }

  /** Sign out everywhere: every session of this person ends. */
  async logoutAll(userId: Buffer): Promise<{ revoked: number }> {
    return { revoked: await this.sessions.revokeAll(userId) };
  }

  private buildResponse(
    user: User,
    sessionId: Buffer,
    secret: string,
    company: { publicStoreId: string; isTest: boolean },
  ): AuthTokenResponse {
    const access = this.tokens.signAccessToken(
      binToUuid(user.id),
      binToUuid(user.companyId),
      binToUuid(sessionId),
    );
    return {
      tokenType: 'Bearer',
      accessToken: access.token,
      expiresIn: access.expiresIn,
      refreshToken: this.tokens.buildRefreshToken(binToUuid(sessionId), secret),
      user: {
        id: binToUuid(user.id),
        name: user.name,
        nameAr: user.nameAr,
        login: user.login,
        personalId: user.personalId,
        companyId: binToUuid(user.companyId),
        // The public Store Account ID the client namespaces its device
        // credential by (Stage 3.2). Not a secret.
        publicStoreId: company.publicStoreId,
        isTestBusiness: company.isTest,
      },
    };
  }

  /**
   * Offer the shops whose credential just matched.
   *
   * Reached only from a verified password. The continuation token carries the
   * matched user ids and nothing else, expires in two minutes, and is bound to
   * this purpose — it cannot be presented as an access token, and it cannot be
   * used to reach any account other than the ones already proven.
   *
   * `accountRef` is an opaque index rather than a user id: the client needs to
   * say "the second one", not to learn anybody's internal identifier.
   */
  private async accountChoice(
    matches: { id: Buffer; name: string; nameAr: string | null; companyId: Buffer }[],
  ): Promise<AccountChoiceResponse> {
    const companies = await this.prisma.company.findMany({
      where: { id: { in: matches.map((m) => m.companyId) }, isActive: true },
      select: { id: true, name: true, nameAr: true },
    });
    const companyOf = new Map(companies.map((c) => [c.id.toString('hex'), c]));

    // A company that has since been deactivated is dropped rather than named.
    const usable = matches.filter((m) => companyOf.has(m.companyId.toString('hex')));
    if (usable.length === 0) throw new UnauthorizedException('Invalid credentials');

    const continuationToken = this.tokens.signContinuation(
      usable.map((m) => binToUuid(m.id)),
      ACCOUNT_CHOICE_TTL_SECONDS,
    );

    return {
      status: 'choose_account',
      continuationToken,
      expiresIn: ACCOUNT_CHOICE_TTL_SECONDS,
      accounts: await Promise.all(
        usable.map(async (m, index) => {
          const company = companyOf.get(m.companyId.toString('hex'))!;
          const stores = await storesOfUser(this.prisma, m.id);
          return {
            accountRef: String(index),
            companyName: company.name ?? storesText(stores),
            // D225: the shop and the person in Arabic too, for an Arabic sign-in screen. Null until given.
            companyNameAr: company.name ? company.nameAr : storesTextAr(stores),
            userName: m.name,
            userNameAr: m.nameAr,
            tradingName: company.name,
            tradingNameAr: company.nameAr,
            stores,
          };
        }),
      ),
    };
  }

  /**
   * Continue as one of the accounts the password already matched.
   *
   * The token is the authority here: it was issued from a verified credential,
   * so this step re-proves nothing and grants nothing beyond what that
   * verification already established. An index outside the token's own list is
   * refused — the client may only choose from what it was offered.
   */
  async chooseAccount(
    continuationToken: string,
    accountRef: string,
    dto: LoginDto,
    meta: { ip?: string; userAgent?: string },
  ): Promise<AuthTokenResponse> {
    const userIds = this.tokens.verifyContinuation(continuationToken);
    if (!userIds) throw new UnauthorizedException('That sign-in attempt expired. Please start again.');

    const index = Number(accountRef);
    if (!Number.isInteger(index) || index < 0 || index >= userIds.length) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const user = await this.users.findById(uuidToBin(userIds[index]));
    if (!user || !user.isActive) throw new UnauthorizedException('Invalid credentials');

    return this.completeLogin(user, dto, meta);
  }
}
