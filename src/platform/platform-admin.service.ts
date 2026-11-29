import { BadRequestException, ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { ADMIN_PASSWORD_MIN } from './platform-admin-invitation.service';
import { ClsService } from 'nestjs-cls';
import type { AppClsStore } from '../common/context/request-context';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { HashingService } from '../common/security/hashing.service';
import { newUuidV7Bin } from '../common/utils/uuid.util';
import { normaliseEmail } from '../auth/identifier';

/**
 * Who administers the PLATFORM.
 *
 * This is a second, separate identity realm and it is separate on purpose.
 *
 * The alternative — a `RoleKey` on `users` — was rejected because a tenant role
 * lives *inside* a company. A shop with the ability to create roles would then
 * have a path, however indirect, to minting a platform administrator. There is
 * no such path here: `platform_admins` has no `company_id` at all, so there is
 * nothing for a tenant to attach to.
 *
 * Sessions are separate too, for the same kind of reason. A shared session
 * table would mean one bug in tenant session lookup could return a platform
 * session, and that is not a risk worth taking to save a table.
 */

/** Access tokens are short. An administrator can hold real power; 15 minutes of it. */
export const ADMIN_ACCESS_TTL_SECONDS = 15 * 60;
/** The refresh token, and therefore the session, lasts a working day. */
export const ADMIN_SESSION_TTL_HOURS = 12;

export interface PlatformAdminIdentity {
  id: Buffer;
  email: string;
  name: string;
}

export interface AdminSessionResult {
  admin: { id: string; email: string; name: string };
  /** Returned once, set as an HttpOnly cookie by the controller. Never stored. */
  sessionToken: string;
  expiresAt: Date;
  /**
   * What the session still needs (0094): a code from the authenticator, or — with no factor enrolled yet — the
   * enrolment token issued on the server. Until then the session reaches the MFA routes only.
   */
  mfa: 'required' | 'enrolment_required';
}

/** A session as the guard sees it: whose, which, and whether its second factor was verified. */
export interface AdminSession {
  admin: PlatformAdminIdentity;
  sessionId: Buffer;
  mfaVerified: boolean;
  /** 0115: only `active` can ever be verified; `enrolling` reaches the enrolment routes, nothing else. */
  state: string;
}

/** The interval within which a password-and-code step-up stays good, checked on the session. */
export interface StepUpCheck {
  assertFreshStepUp(sessionId: Buffer | undefined, now?: Date, use?: { admin: PlatformAdminIdentity; action: string }): Promise<void>;
}

@Injectable()
export class PlatformAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hashing: HashingService,
    @Optional() private readonly cls?: ClsService<AppClsStore>,
  ) {}

  /**
   * Set once by the module: the MFA service checks a step-up's freshness. Not a constructor dependency, so the two
   * services do not depend on each other at construction.
   */
  private stepUps: StepUpCheck | null = null;
  useStepUpCheck(check: StepUpCheck): void {
    this.stepUps = check;
  }

  /** Session tokens are opaque and random. Only their hash is ever stored. */
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Sign in.
   *
   * Non-enumerating and timing-even, exactly like the tenant login: an unknown
   * address, a wrong password and a disabled account all produce the same
   * refusal, and every path spends one Argon2 verify so "no such administrator"
   * cannot be told from "wrong password" by how long the answer takes.
   */
  async signIn(
    emailRaw: string,
    password: string,
    meta: { ip?: string; userAgent?: string },
  ): Promise<AdminSessionResult> {
    const email = normaliseEmail(emailRaw);

    // 0115: an `invited` administrator signs in to nothing; an `enrolling` one to the enrolment routes only.
    const admin = await this.prisma.platformAdmin.findFirst({
      where: { email, isActive: true, deletedAt: null, adminState: { in: ['enrolling', 'active'] } },
    });

    const ok = admin
      ? await this.hashing.verify(admin.passwordHash, password)
      : await this.hashing.verifyDummy(password);

    if (!ok || !admin) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const token = randomBytes(48).toString('base64url');
    const expiresAt = new Date(Date.now() + ADMIN_SESSION_TTL_HOURS * 60 * 60 * 1000);

    await this.prisma.platformAdminSession.create({
      data: {
        id: newUuidV7Bin(),
        adminId: admin.id,
        refreshTokenHash: this.hashToken(token),
        ip: meta.ip ?? null,
        userAgent: meta.userAgent?.slice(0, 255) ?? null,
        expiresAt,
      },
    });

    await this.prisma.platformAdmin.update({
      where: { id: admin.id },
      data: { lastLoginAt: new Date() },
    });

    return {
      admin: { id: admin.id.toString('hex'), email: admin.email, name: admin.name },
      sessionToken: token,
      expiresAt,
      mfa: admin.adminState === 'active' && admin.mfaEnabledAt && admin.mfaSecretEnc ? 'required' : 'enrolment_required',
    };
  }

  /**
   * Resolve a session token to an administrator, or null.
   *
   * Checks the admin is still active on every request rather than trusting what
   * was true at sign-in: disabling an administrator has to take effect now, not
   * whenever their session happens to expire.
   */
  async resolveSession(token: string | undefined): Promise<AdminSession | null> {
    if (!token) return null;

    const session = await this.prisma.platformAdminSession.findFirst({
      where: {
        refreshTokenHash: this.hashToken(token),
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      include: { admin: true },
    });

    if (!session || !session.admin.isActive || session.admin.deletedAt || session.admin.adminState === 'invited') return null;

    return {
      admin: { id: session.admin.id, email: session.admin.email, name: session.admin.name },
      sessionId: session.id,
      // Verified on THIS session, for an administrator whose factor is still enrolled: a reset voids it.
      mfaVerified: Boolean(session.mfaVerifiedAt) && Boolean(session.admin.mfaEnabledAt) && session.admin.adminState === 'active',
      state: session.admin.adminState,
    };
  }

  /** The administrator behind a session — only a session whose second factor was verified (0094). */
  async resolve(token: string | undefined): Promise<PlatformAdminIdentity | null> {
    const session = await this.resolveSession(token);
    return session?.mfaVerified ? session.admin : null;
  }

  async signOut(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.prisma.platformAdminSession.updateMany({
      where: { refreshTokenHash: this.hashToken(token), revokedAt: null },
      data: { revokedAt: new Date(), stepUpAt: null },
    });
  }

  /** Cut every session for one administrator — the revocation the brief requires. */
  async revokeAllFor(adminId: Buffer): Promise<number> {
    const res = await this.prisma.platformAdminSession.updateMany({
      where: { adminId, revokedAt: null },
      data: { revokedAt: new Date(), stepUpAt: null },
    });
    return res.count;
  }

  /**
   * Step-up confirmation for anything high-impact.
   *
   * Suspending a business or moving an expiry date is not an action a warm
   * session should be enough for — an administrator's laptop left open is the
   * ordinary case, not the exotic one. The password is re-typed and verified
   * against the acting administrator, and nothing about it is stored or logged.
   *
   * Since 0094 THIS session must hold a step-up — the password and a fresh code from the authenticator — and since
   * the post-Build-4 change (owner, 2026-11-03) that step-up is the whole proof: while its five absolute minutes run
   * (`PlatformMfaService.stepUpWindow`), an action asks for neither again and the password is no longer sent with it.
   * A `confirmPassword` an older console still sends is accepted by the DTOs and ignored. Each use is audited.
   */
  async requireStepUp(admin: PlatformAdminIdentity): Promise<void> {
    // No checker wired is no step-up: refused, never waved through.
    if (!this.stepUps) throw new ForbiddenException({ code: 'step_up_required', message: 'Administrator MFA is not available.' });
    await this.stepUps.assertFreshStepUp(this.cls?.get('platformSessionId'), new Date(), { admin, action: this.cls?.get('platformRoute') ?? 'unknown' });
  }

  /**
   * An administrator changes their own password (owner, 2026-11-29).
   *
   * The route already demands a fresh step-up (password and authenticator code); the current password is checked here
   * again, so a session left open inside its step-up window still cannot change the password without knowing it. The
   * new password follows the setup rule (`ADMIN_PASSWORD_MIN`, at most 200) and must differ from the current one.
   * Every OTHER session of this administrator is ended; the session that made the change stays signed in. Nothing
   * about either password is stored or logged.
   */
  async changePassword(
    adminId: Buffer,
    currentPassword: string,
    newPassword: string,
    keepSessionId: Buffer | undefined,
  ): Promise<{ sessionsEnded: number }> {
    const admin = await this.prisma.platformAdmin.findFirst({
      where: { id: adminId, isActive: true, deletedAt: null, adminState: 'active' },
      select: { id: true, passwordHash: true },
    });
    const ok = admin ? await this.hashing.verify(admin.passwordHash, currentPassword) : await this.hashing.verifyDummy(currentPassword);
    if (!ok || !admin) {
      throw new BadRequestException({ code: 'current_password_incorrect', message: 'The current password is not correct.' });
    }
    if (newPassword.length < ADMIN_PASSWORD_MIN || newPassword.length > 200) {
      throw new BadRequestException({ code: 'password_too_short', message: `The new password needs at least ${ADMIN_PASSWORD_MIN} characters.` });
    }
    if (await this.hashing.verify(admin.passwordHash, newPassword)) {
      throw new BadRequestException({ code: 'password_unchanged', message: 'The new password must be different from the current one.' });
    }
    const passwordHash = await this.hashing.hash(newPassword);
    const now = new Date();
    // The new password ends every step-up window, this session's included: the next decision asks again.
    const [, ended] = await this.prisma.$transaction([
      this.prisma.platformAdmin.update({ where: { id: admin.id }, data: { passwordHash } }),
      this.prisma.platformAdminSession.updateMany({
        where: { adminId: admin.id, revokedAt: null, ...(keepSessionId ? { NOT: { id: keepSessionId } } : {}) },
        data: { revokedAt: now, stepUpAt: null },
      }),
      this.prisma.platformAdminSession.updateMany({ where: { adminId: admin.id, revokedAt: null }, data: { stepUpAt: null } }),
    ]);
    return { sessionsEnded: ended.count };
  }

  /**
   * Create an administrator. **Not reachable from any HTTP route.**
   *
   * Deliberately only callable from the bootstrap CLI. Public registration
   * creates shops; nothing anywhere creates platform administrators except a
   * person with shell access to the server, and no credential is committed to
   * source for one.
   */
  async createAdmin(input: { email: string; name: string; password: string }): Promise<Buffer> {
    const email = normaliseEmail(input.email);
    if (!email.includes('@')) {
      throw new ForbiddenException('A platform administrator needs an email address.');
    }
    const id = newUuidV7Bin();
    await this.prisma.platformAdmin.create({
      data: {
        id,
        email,
        name: input.name,
        passwordHash: await this.hashing.hash(input.password),
      },
    });
    return id;
  }

  /** Constant-time compare, for anything that ever needs to match a secret. */
  static safeEqual(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    if (x.length !== y.length) return false;
    return timingSafeEqual(x, y);
  }
}
