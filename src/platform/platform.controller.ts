import { ConflictException, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { IsUUID } from 'class-validator';
import { adminAccountLabel } from '../common/account-label';
import { claimedBy } from './owner-identity/owner-identity';
import type { PlatformAdminIdentity } from './platform-admin.service';
import { AccessBasisDto, parseBasis } from './access-basis';
import { finishDraft } from './provisioning-draft';
import { PaymentProofsService } from './payment-proofs.service';
import { priceList } from '../billing/period-offers';
import { normaliseEmail, normalisePhone } from '../auth/identifier';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNumberString,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { IsArabicName, IsLatinName, NormalizeName, NormalizeOptionalName } from '../common/bilingual-name';
import { RequirePermissions } from '../rbac/require-permissions.decorator';
import { Public } from '../common/decorators/public.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { binToUuid, uuidToBin, isUuid } from '../common/utils/uuid.util';
import { buildEntitlement, type EntitlementState, type SubscriptionStatus } from '../entitlement/entitlement-rules';
import { graceEpisodesOf, graceFactsFrom, type GraceEpisodeRow } from '../entitlement/grace-facts';
import {
  ADMIN_SESSION_COOKIE,
  AdminOriginGuard, PlatformAdminGuard,
  readCookie,
  type AdminRequest,
} from './platform-admin.guard';
import { STEP_UP_TTL_MS } from './platform-mfa.service';
import { TrialSetupService } from './trial/trial-setup.service';
import { PlatformAdminService, ADMIN_SESSION_TTL_HOURS } from './platform-admin.service';
import { AllowPendingMfa } from './platform-admin.guard';
import { PortalHandoffService, HANDOFF_TTL_SECONDS, PORTAL_SESSION_TTL_HOURS } from './portal-handoff.service';
import { PORTAL_SESSION_COOKIE, cookieSecure } from '../common/http/cookies';
import { paymentInstructions } from './payment-instructions';
import { PlatformAuditService } from './platform-audit.service';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service';
import { RegistrationService } from './registration.service';
import { OwnerInvitationService, OWNER_PASSWORD_MIN_LENGTH } from './owner-invitation.service';
import { BillingService } from '../billing/billing.service';
import { ACTIVITIES, type Activity } from '../entitlement/activity';
import { EntitlementService } from '../entitlement/entitlement.service';
import { TenantContext } from '../common/tenant/tenant-context.service';
import { randomBytes } from 'node:crypto';
import { RegistrationFlowService } from './registration-flow.service';
import { ContinueConfirmDto, ContinueStartDto, RegisterDto } from './registration.dto';
import { IsIdempotencyKey } from '../common/decorators/idempotency-key.decorator';
import { trialFactsOf, trialSummaryOf, type TrialClaimFacts } from './trial/trial-rules';
import { ProvisioningService } from './provisioning.service';
import { AccountProvisioningService } from './account-provisioning.service';
import { DeferralDto } from './account-provisioning.controller';
import { BranchEntitlementService } from '../entitlement/branch-entitlement.service';
import { Type } from 'class-transformer';

/**
 * The platform-control API.
 *
 * Hidden from the tenant-facing Swagger document: an operations surface is not
 * something the shop API's documentation should advertise.
 *
 * ## What `@Public()` means on an administrator route
 *
 * It is **not** "anyone may call this". `@Public()` only tells the global
 * TENANT authentication guard to stand down — that guard looks for a shop's
 * JWT, and an administrator does not have one, so without this every
 * administrator request is rejected before {@link PlatformAdminGuard} ever
 * runs. (It was, and the live check caught it: thirteen routes returning 401 to
 * a perfectly good administrator session.)
 *
 * Authorisation is then done entirely by `PlatformAdminGuard`, which reads a
 * different credential from a different table. The existing provisioning
 * controller uses exactly this pairing for exactly this reason.
 *
 * The two genuinely public routes — registration and administrator sign-in —
 * carry no `PlatformAdminGuard` and are both rate-limited.
 */

/**
 * Registration and admin sign-in are both unauthenticated. Both are throttled — and the app's registration routes
 * (`auth/register*`, 0095) by this same limit, so neither door is the cheaper one to hammer.
 */
export const PUBLIC_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

/**
 * Spending an Owner's setup code (0075, D217), by either door — the website's `platform/owner-invitation/accept` or the
 * app's `auth/owner-setup` — in one budget per address, so neither is the cheaper one to try codes on.
 */
export const OWNER_SETUP_THROTTLE = {
  default: {
    ...PUBLIC_THROTTLE.default,
    generateKey: (_context: unknown, tracker: string, throttler: string) => `owner-setup-${throttler}-${tracker}`,
  },
};

/** A step of a business registering itself, as both doors expose it. */
export type RegistrationStep = 'register' | 'verify-start' | 'verify-confirm';

/**
 * The registration's limit, per step and per address, whichever door a request comes through (C15; review finding
 * R2-2). The throttler keys a limit by controller and handler, so `platform/register*` and `auth/register*` each kept
 * their own — one address got twice PUBLIC_THROTTLE, for every code it could have sent. Keyed by the step instead,
 * the two doors spend one budget.
 */
export function registrationThrottle(step: RegistrationStep) {
  return {
    default: {
      ...PUBLIC_THROTTLE.default,
      generateKey: (_context: unknown, tracker: string, throttler: string) => `registration-${step}-${throttler}-${tracker}`,
    },
  };
}

/** The free trial's facts as a company row carries them (0095) — what the console's states are computed with. */
const TRIAL_FACTS = {
  trialEligibility: { select: { closedAt: true } },
  trialClaim: { select: { claimedAt: true, startedAt: true, endsAt: true } },
} as const;

/** The subscription's columns the entitlement rules read: what a console row's state is computed from. */
const SUBSCRIPTION_FACTS = {
  status: true,
  currentPeriodEnd: true,
  isComplimentary: true,
  complimentaryUntil: true,
  subscribedBranchCount: true,
  additionalSeats: true,
} as const;

/** A business as a console list reads it: its zone, its subscription and its free trial's rows. */
interface ListedBusiness {
  id: Buffer;
  timezone: string;
  subscription: {
    status: SubscriptionStatus;
    currentPeriodEnd: Date | null;
    isComplimentary: boolean;
    complimentaryUntil: Date | null;
    subscribedBranchCount: number;
    additionalSeats: number;
  } | null;
  trialEligibility: { closedAt: Date | null } | null;
  trialClaim: TrialClaimFacts | null;
}

class AdminSignInDto {
  @IsEmail() @MaxLength(160) email: string;
  @IsString() @MinLength(1) @MaxLength(200) password: string;
}

/** Changing the password needs a step-up made this recently, whatever is left of the five-minute window. */
const FRESH_STEP_UP_FOR_PASSWORD_MS = 2 * 60_000;

class AdminChangePasswordDto {
  @IsString() @MinLength(1) @MaxLength(200) currentPassword: string;
  @IsString() @MinLength(1) @MaxLength(200) newPassword: string;
}

class GrantDto {
  @IsInt() @Min(1) days: number;
  @IsString() @MinLength(1) @MaxLength(500) reason: string;
  @IsOptional() @IsInt() expectedVersion?: number;
  /** Step-up. High-impact actions do not run on a warm session alone. */
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

class ReasonDto {
  @IsString() @MinLength(1) @MaxLength(500) reason: string;
  @IsOptional() @IsInt() expectedVersion?: number;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

class ExtendDto {
  @IsInt() @Min(1) months: number;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
  @IsOptional() @IsInt() expectedVersion?: number;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

class ApproveDto {
  /** Exactly one of `months` and `periodEnd`. The service refuses both and neither. */
  @IsOptional() @IsInt() @Min(1) months?: number;
  /** ISO instant, in the future. */
  @IsOptional() @IsString() @MaxLength(40) periodEnd?: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
  @IsOptional() @IsInt() expectedVersion?: number;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

class PeriodDto {
  /** ISO instant. Shortening the period needs `reason`; the service enforces it. */
  @IsString() @MinLength(4) @MaxLength(40) periodEnd: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
  @IsOptional() @IsInt() expectedVersion?: number;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

/**
 * What the console's keys are stored under, apart from the public registrations' — so an administrator's key can
 * never replay somebody's own registration, nor the other way round.
 */
export const ADMIN_KEY_PREFIX = 'admin:';

/**
 * A business created by an administrator for a shop — the same record public
 * registration leaves behind, minus the password, which nobody chooses here.
 */
export class ResumeProvisioningDto {
  @IsString() @MinLength(1) confirmPassword!: string;
  @IsString() @MinLength(1) @MaxLength(500) reason!: string;
}

export class CreateBusinessDto {
  /**
   * The administrator's own key, so a retry cannot create a second business: the registration's rule (C11), short
   * enough that the key stored with its prefix still fits its column, whole.
   */
  @IsString() @IsIdempotencyKey(ADMIN_KEY_PREFIX) idempotencyKey: string;
  /** D225: the Latin names are required, the Arabic ones optional (D227). */
  @IsString() @NormalizeName() @IsLatinName() ownerName: string;
  @IsOptional() @NormalizeOptionalName() @IsArabicName() ownerNameAr?: string | null;
  @IsOptional() @NormalizeOptionalName() @IsLatinName() businessName?: string | null;
  @IsOptional() @NormalizeOptionalName() @IsArabicName() businessNameAr?: string | null;
  /** The first store's names. No Latin name is "Main Store" / "المتجر الرئيسي". */
  // D227: a completed Owner account has at least one store, so its first store is required here too.
  @IsString() @NormalizeName() @IsLatinName() branchName!: string;
  @IsOptional() @NormalizeOptionalName() @IsArabicName() branchNameAr?: string | null;
  /** What the first branch does (D154): electronics when not said. */
  @IsOptional() @IsIn(ACTIVITIES) activity?: Activity;
  @IsOptional() @IsString() @MaxLength(120) city?: string;
  /** At least one of `email` and `phone`: it is what the Owner signs in with. */
  @IsOptional() @IsString() @MaxLength(160) email?: string;
  @IsOptional() @IsString() @MaxLength(24) phone?: string;
  @IsIn(['en', 'ar', 'fr']) language: 'en' | 'ar' | 'fr';
  /** Why it has access (D227): required, and refused before anything is created. */
  @ValidateNested() @Type(() => AccessBasisDto) access: AccessBasisDto;
  /** A persistent test business (D217), marked in the same transaction that creates it. */
  @IsOptional() @IsBoolean() isTest?: boolean;
  /**
   * The Owner's WhatsApp verification (D224): `required` unless said. `deferred_by_platform` only by a superadmin with
   * MFA and a fresh step-up, while the server's switch allows it — checked by the server
   * ({@link AccountProvisioningService.assertMayDefer}). Per account: the business is an ordinary one.
   */
  @IsOptional() @IsIn(['required', 'deferred_by_platform']) verification?: 'required' | 'deferred_by_platform';
  @IsOptional() @ValidateNested() @Type(() => DeferralDto) deferral?: DeferralDto;
  @IsString() @MinLength(1) @MaxLength(500) reason: string;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

/** Set or clear a business's test status (D217). */
class TestStatusDto {
  @IsBoolean() isTest: boolean;
  @IsString() @MinLength(1) @MaxLength(500) reason: string;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

/** A store from the console: granted under a test business's grant, or a customer's priced request (D217). */
class ConsoleStoreDto {
  /** D225: the Latin name, and optionally the Arabic one (D227). */
  @IsString() @NormalizeName() @IsLatinName() name: string;
  @IsOptional() @NormalizeOptionalName() @IsArabicName() nameAr?: string | null;
  @IsOptional() @IsIn(ACTIVITIES) activity?: Activity;
  /** Needed only when the business's access does not already cover another store (D227). */
  @IsOptional() @ValidateNested() @Type(() => AccessBasisDto) access?: AccessBasisDto;
  /** The exact priced request this basis answers, as the refusal named it. */
  @IsOptional() @IsUUID() requestId?: string;
  @IsString() @MinLength(1) @MaxLength(500) reason: string;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

class StoreGrantExtendDto {
  @IsString() @MaxLength(40) until: string;
  @IsString() @MinLength(1) @MaxLength(500) reason: string;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

class InvitationDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

export class AcceptInvitationDto {
  /** The opaque invitation. Never logged. */
  @IsString() @MinLength(16) @MaxLength(200) token: string;
  @IsString() @MinLength(OWNER_PASSWORD_MIN_LENGTH) @MaxLength(200) password: string;
}

class PaymentDto {
  /** A string, so no float ever rounds somebody's money on the way in. */
  @IsNumberString() amount: string;
  @IsString() paidAt: string;
  @IsOptional() @IsIn(['manual', 'bank_transfer', 'mobile_money']) channel?:
    | 'manual'
    | 'bank_transfer'
    | 'mobile_money';
  @IsOptional() @IsString() @MaxLength(120) reference?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  @IsOptional() confirm?: boolean;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
  /** 0134: what the payment is for. With it, the server prices it (all but other) — the amount sent must match. */
  @IsOptional() @IsIn(['subscription', 'store_activation', 'extra_seats', 'other']) category?: 'subscription' | 'store_activation' | 'extra_seats' | 'other';
  @IsOptional() @IsIn([1, 3, 12]) months?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) branches?: string[];
  @IsOptional() @IsInt() @Min(1) @Max(50) seats?: number;
}

export class PlanVersionDto {
  /** The electronics store price. */
  @IsInt() @Min(0) branchMonthly: number;
  /** The money services agent price, and the price of a branch doing both (D154). All three are required: a version prices every activity. */
  @IsInt() @Min(0) agentMonthly: number;
  @IsInt() @Min(0) bothMonthly: number;
  @IsInt() @Min(0) includedStaffPerBranch: number;
  @IsInt() @Min(0) extraStaffMonthly: number;
  /** ISO date. Must be in the future — a past price would rewrite history. */
  @IsString() effectiveFrom: string;
  @IsString() @MinLength(1) @MaxLength(500) reason: string;
  @IsOptional() @IsString() @MaxLength(200) confirmPassword?: string;
}

@ApiExcludeController()
@Controller({ path: 'platform', version: '1' })
export class PlatformController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admins: PlatformAdminService,
    private readonly audit: PlatformAuditService,
    private readonly lifecycle: SubscriptionLifecycleService,
    private readonly registration: RegistrationService,
    private readonly billing: BillingService,
    private readonly entitlement: EntitlementService,
    private readonly tenant: TenantContext,
    private readonly handoff: PortalHandoffService,
    private readonly invitations: OwnerInvitationService,
    private readonly flow: RegistrationFlowService,
    private readonly provisioning: ProvisioningService,
    private readonly testProvisioning: AccountProvisioningService,
    @Optional() private readonly trialSetup?: TrialSetupService,
    /** 0132: each store's own state; absent where a test builds the controller by hand. */
    @Optional() private readonly branchStatus?: BranchEntitlementService,
    /** 0134: the one price list, for a categorised payment; absent where a test builds the controller by hand. */
    @Optional() private readonly proofs?: PaymentProofsService,
  ) {}

  // ── Public: a shop signs itself up ───────────────────────────────────────

  /*
   * The three registration routes hand their bodies to the one flow they share
   * with the app's `auth/register*` (0095): the same refusal before anything is
   * saved, the same continuation, the same session, and the same free trial
   * eligibility — eligible, never started.
   */

  @Public()
  @Throttle(registrationThrottle('register'))
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() dto: RegisterDto, @Req() req: Request) {
    return this.flow.register(dto, { source: 'website_registration', ip: req.ip });
  }

  // ── Finishing a registration ─────────────────────────────────────────────

  /** Send the code for THIS registration, and bind the challenge to it. */
  @Public()
  @Throttle(registrationThrottle('verify-start'))
  @Post('register/verify/start')
  @HttpCode(HttpStatus.OK)
  async continueStart(@Body() dto: ContinueStartDto, @Req() req: Request) {
    return this.flow.startVerification(dto, req.ip ?? null);
  }

  /** Prove the code and finish, receiving one ordinary Owner session. */
  @Public()
  @Throttle(registrationThrottle('verify-confirm'))
  @Post('register/verify/confirm')
  @HttpCode(HttpStatus.OK)
  async continueConfirm(@Body() dto: ContinueConfirmDto, @Req() req: Request) {
    return this.flow.confirmVerification(dto, { ip: req.ip, userAgent: req.headers['user-agent'] });
  }

  // ── Administrator sign-in ────────────────────────────────────────────────

  @Public()
  @UseGuards(AdminOriginGuard)
  @Throttle(PUBLIC_THROTTLE)
  @Post('admin/sign-in')
  @HttpCode(HttpStatus.OK)
  async adminSignIn(
    @Body() dto: AdminSignInDto,
    @Req() req: AdminRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.admins.signIn(dto.email, dto.password, {
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });

    /*
     * HttpOnly, so no script on the page can read it — the administration
     * portal can reach every business on the platform, and a token in
     * `localStorage` would put that behind any injected script.
     */
    res.cookie(ADMIN_SESSION_COOKIE, result.sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure(),
      maxAge: ADMIN_SESSION_TTL_HOURS * 60 * 60 * 1000,
      path: '/',
    });

    await this.audit.record({
      admin: { id: Buffer.from(result.admin.id, 'hex'), email: result.admin.email, name: result.admin.name },
      action: 'admin.sign_in',
      targetType: 'PlatformAdmin',
      targetLabel: result.admin.email,
      ip: req.ip ?? null,
    });

    // The token is NOT in the body. It is in the cookie and nowhere else,
    // except outside production where the harness needs it.
    return {
      admin: result.admin,
      expiresAt: result.expiresAt.toISOString(),
      // The session is PENDING until its second factor is verified (0094): a code, or enrolment with the server's token.
      mfa: result.mfa,
      ...(process.env.NODE_ENV !== 'production' ? { sessionToken: result.sessionToken } : {}),
    };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @AllowPendingMfa()
  @Post('admin/sign-out')
  @HttpCode(HttpStatus.NO_CONTENT)
  async adminSignOut(@Req() req: AdminRequest, @Res({ passthrough: true }) res: Response) {
    // The session that authenticated THIS request, whichever way it arrived. An open step-up window ends with it.
    const window = req.platformSessionId ? await this.prisma.platformAdminSession.findUnique({ where: { id: req.platformSessionId }, select: { stepUpAt: true } }) : null;
    await this.admins.signOut(req.platformSessionToken);
    if (window?.stepUpAt && req.platformAdmin && Date.now() - window.stepUpAt.getTime() < STEP_UP_TTL_MS) {
      const admin = req.platformAdmin;
      await this.audit.record({ admin, action: 'admin.step_up.revoked', targetType: 'PlatformAdmin', targetId: admin.id, targetLabel: admin.email, reason: 'Signed out', ip: req.ip ?? null });
    }
    res.clearCookie(ADMIN_SESSION_COOKIE, { path: '/' });
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Get('admin/me')
  me(@Req() req: AdminRequest) {
    const a = req.platformAdmin!;
    return { id: binToUuid(a.id), email: a.email, name: a.name };
  }

  /**
   * The signed-in administrator changes their own password (owner, 2026-11-29). A fresh step-up first, then the
   * current password again; the administrator's other sessions end, this one stays. Audited without either password.
   */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Throttle({ default: { limit: 5, ttl: 15 * 60_000 } })
  @Post('admin/password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async adminChangePassword(@Body() dto: AdminChangePasswordDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    // A NEW code from the authenticator, not just an open window (owner, 2026-11-29): the step-up must be recent.
    const window = req.platformSessionId
      ? await this.prisma.platformAdminSession.findUnique({ where: { id: req.platformSessionId }, select: { stepUpAt: true } })
      : null;
    if (!window?.stepUpAt || Date.now() - window.stepUpAt.getTime() > FRESH_STEP_UP_FOR_PASSWORD_MS) {
      throw new ForbiddenException({ code: 'step_up_required', message: 'Confirm with a new code from your authenticator.' });
    }
    const { sessionsEnded } = await this.admins.changePassword(admin.id, dto.currentPassword, dto.newPassword, req.platformSessionId);
    await this.audit.record({
      admin,
      action: 'admin.password.changed',
      targetType: 'PlatformAdmin',
      targetId: admin.id,
      targetLabel: admin.email,
      reason: `Other sessions ended: ${sessionsEnded}`,
      ip: req.ip ?? null,
    });
  }

  /**
   * A business as the console's lists show it (C8, C18): the state it is judged by — by the rules the shop itself is
   * judged by, its free trial's facts included — and its trial cut to a row: the status, the end once claimed, and the
   * business's own zone, normalised as the trial's view normalises it (an unknown zone reads UTC and is reported once).
   * One reading for the pending queue and the businesses list, so the two never disagree about a business. No
   * subscription row reads as the entitlement reads it: expired, with no trial. Its recorded grace decisions (0099)
   * decide its grace as they decide the business's own.
   */
  private listed(business: ListedBusiness, now: Date, episodes: readonly GraceEpisodeRow[], activeBranchCount = 0) {
    const sub = business.subscription;
    if (!sub) return { state: 'expired' as EntitlementState, trial: null, complimentary: null, grace: null };
    const trial = trialFactsOf(business.trialEligibility, business.trialClaim);
    // As the evaluation does: a business with trial rows has its zone checked.
    const timeZone =
      business.trialEligibility || business.trialClaim ? this.entitlement.trialZone(business.id, business.timezone) : undefined;
    const grace = graceFactsFrom(episodes, sub.currentPeriodEnd);
    const ent = buildEntitlement({ ...sub, trial, timeZone, grace }, { seatsUsed: 0, activeBranchCount }, now);
    return { state: ent.state, trial: trialSummaryOf(ent.trial), complimentary: ent.complimentary, grace: ent.grace };
  }

  // ── Dashboard ────────────────────────────────────────────────────────────

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Get('dashboard')
  async dashboard() {
    const now = new Date();
    // The platform's customers only (D217): a test business keeps its own reports and history, and stays out of these.
    const customer = { isTest: false };
    const subs = await this.prisma.subscription.findMany({
      where: { company: customer },
      select: {
        status: true,
        currentPeriodEnd: true,
        isComplimentary: true,
        complimentaryUntil: true,
        subscribedBranchCount: true,
        additionalSeats: true,
        companyId: true,
        company: { select: TRIAL_FACTS },
      },
    });
    const episodes = await graceEpisodesOf(this.prisma, subs.map((x) => x.companyId));

    // Counted from the SAME rules the app enforces, never a second
    // interpretation of the dates — the free trial's facts included (0095), so
    // a business in its trial is counted as one, not as pending or expired —
    // and its recorded grace decisions (0099), so a refused grace is not counted as grace.
    const tally: Record<string, number> = {};
    for (const { company, companyId, ...s } of subs) {
      const e = buildEntitlement(
        {
          ...s,
          status: s.status,
          trial: trialFactsOf(company.trialEligibility, company.trialClaim),
          grace: graceFactsFrom(episodes.get(companyId.toString('hex')) ?? [], s.currentPeriodEnd),
        },
        { seatsUsed: 0, activeBranchCount: 0 },
        now,
      );
      tally[e.state] = (tally[e.state] ?? 0) + 1;
    }

    const [businesses, branches, activeUsers, pendingSeatRequests, pendingStaff, testBusinesses] = await Promise.all([
      this.prisma.company.count({ where: customer }),
      this.prisma.branch.count({ where: { company: customer } }),
      this.prisma.user.count({ where: { isActive: true, deletedAt: null, company: customer } }),
      // Waiting for a payment to be confirmed (docs/21, 2026-10-05).
      this.prisma.seatAllocation.count({ where: { status: 'pending_payment', company: customer } }),
      // Created from Team, not yet activated: waiting on a contact, a payment, or both.
      this.prisma.user.count({ where: { deletedAt: null, activatedAt: null, invitedAt: { not: null }, company: customer } }),
      // Said apart, so the console shows they exist and that they are not counted above.
      this.prisma.company.count({ where: { isTest: true } }),
    ]);

    return {
      byState: {
        pending: tally.pending ?? 0,
        active: tally.active ?? 0,
        grace: tally.grace ?? 0,
        complimentary: tally.complimentary ?? 0,
        suspended: tally.suspended ?? 0,
        expired: tally.expired ?? 0,
        cancelled: tally.cancelled ?? 0,
        rejected: tally.rejected ?? 0,
        trial_available: tally.trial_available ?? 0,
        trial_active: tally.trial_active ?? 0,
        trial_expired: tally.trial_expired ?? 0,
      },
      businesses,
      branches,
      activeUsers,
      pendingSeatRequests,
      pendingStaff,
      testBusinesses,
      /*
       * No revenue figure. Payment history is incomplete by construction —
       * this checkpoint records manual payments only, and no provider is
       * integrated — so any total would be a number that looks authoritative
       * and is not.
       */
      revenue: null,
      calculatedAt: now.toISOString(),
    };
  }

  // ── Businesses ───────────────────────────────────────────────────────────

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Get('businesses')
  async businesses(
    @Query('q') q?: string,
    @Query('state') state?: string,
    @Query('page') page?: string,
    @Query('verification') verification?: string,
  ) {
    const take = 25;
    const skip = Math.max(0, (Number(page) || 1) - 1) * take;
    const term = q?.trim();

    const where: Record<string, unknown> = term
      ? {
          OR: [
            // D225: either of the business's names, and either of its people's.
            { name: { contains: term } },
            { nameAr: { contains: term } },
            { publicStoreId: { contains: term } },
            { users: { some: { OR: [{ name: { contains: term } }, { nameAr: { contains: term } }] } } },
            { branches: { some: { OR: [{ name: { contains: term } }, { nameAr: { contains: term } }] } } },
            { users: { some: { email: { contains: term } } } },
            { users: { some: { phone: { contains: term } } } },
          ],
        }
      : {};
    // D224: the businesses with at least one account whose WhatsApp verification is deferred.
    if (verification === 'deferred') where.users = { some: { phoneVerification: 'deferred_by_platform', deletedAt: null } };

    /*
     * A state is derived from dates, so it cannot be a SQL predicate. With a
     * state filter, every business matching the search is read and the page
     * is cut from the filtered list — otherwise the filter used to run on ONE
     * page of unfiltered rows, and "3 of 40" meant nothing. The platform
     * counts businesses in the hundreds; reading them once is nothing.
     */
    const [rows, total] = await Promise.all([
      this.prisma.company.findMany({
        where,
        ...(state ? {} : { skip, take }),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          nameAr: true,
          publicStoreId: true,
          city: true,
          createdAt: true,
          timezone: true,
          isTest: true,
          provisioningState: true,
          subscription: true,
          ...TRIAL_FACTS,
          _count: { select: { branches: true, users: true } },
          // For the label only: the Owner by role and every active store, each in an explicit, stable order.
          branches: { where: { isActive: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { name: true } },
          users: {
            where: { deletedAt: null, userBranches: { some: { role: { key: 'owner' } } } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: 1,
            // The Owner's number only once verified (owner, 2026-11-05): the list shows it, and the search above finds it.
            select: { name: true, phone: true, phoneVerifiedAt: true },
          },
        },
      }),
      this.prisma.company.count({ where }),
    ]);

    const now = new Date();
    const episodes = await graceEpisodesOf(this.prisma, rows.map((c) => c.id));
    const mapped = rows.map((c) => {
      const sub = c.subscription;
      // The free trial's facts with the row (0095): the state the shop itself is judged by, never a second reading —
      // read as the pending queue reads it (C18).
      const listed = this.listed(c, now, episodes.get(c.id.toString('hex')) ?? [], c._count.branches);
      return {
        id: binToUuid(c.id),
        name: c.name,
        nameAr: c.nameAr,
        // D227: for this list only, and never stored. The console words it in the operator's language.
        accountLabel: adminAccountLabel(c.users[0]?.name ?? null, c.branches),
        /** The Owner's WhatsApp number when verified, else null — never an unverified one (owner, 2026-11-05). */
        ownerPhone: c.users[0]?.phoneVerifiedAt ? c.users[0].phone ?? null : null,
        publicStoreId: c.publicStoreId,
        city: c.city,
        createdAt: c.createdAt.toISOString(),
        /** A persistent test business (D217): shown as one wherever it is listed. */
        isTest: c.isTest,
        /** D227: not an ordinary account yet; the console offers to resume it. */
        provisioningDraft: c.provisioningState === 'draft',
        branches: c._count.branches,
        users: c._count.users,
        state: listed.state,
        status: sub?.status ?? 'activated',
        periodEnd: sub?.currentPeriodEnd?.toISOString() ?? null,
        // The grant with its own dates (docs/73 §11.5): the list says when a complimentary business's access ends.
        complimentary: listed.complimentary,
        // The trial with its end and the business's zone (C18): a row with a trial shows its dates in that zone.
        trial: listed.trial,
        // The grace after its paid end (0099): running, ended, or none because the allowance was used.
        grace: listed.grace,
        version: sub?.version ?? 0,
      };
    });

    if (!state) return { rows: mapped, total, page: Number(page) || 1, pageSize: take };

    const inState = mapped.filter((r) => r.state === state);
    return {
      rows: inState.slice(skip, skip + take),
      total: inState.length,
      page: Number(page) || 1,
      pageSize: take,
    };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Get('businesses/:id')
  async business(@Param('id') id: string) {
    if (!isUuid(id)) return { error: 'Unknown business' };
    const companyId = uuidToBin(id);

    /*
     * The evaluation first (D176). At a free trial's end it records the expiry and puts in force what was paid for
     * during the trial — a store opened, the subscription's version moved — so the page is read after it: the store
     * is listed, the claim shows its expiry record, and the version the console sends back with its next action is
     * the current one rather than one the activation already moved past.
     */
    const evaluated = await this.entitlement.forCompany(companyId);

    const company = await this.prisma.company.findUniqueOrThrow({
      where: { id: companyId },
      select: {
        id: true,
        name: true,
        nameAr: true,
        publicStoreId: true,
        city: true,
        createdAt: true,
        timezone: true,
        isTest: true,
        subscription: true,
        branches: { select: { id: true, name: true, nameAr: true, type: true, activity: true, activityNext: true } },
        // The free trial as recorded (0095): the eligibility and the claim, for the console to show — never to change.
        trialEligibility: { select: { registrationMethod: true, createdAt: true, closedAt: true, closedReason: true } },
        trialClaim: { select: { claimedAt: true, startedAt: true, endsAt: true, expiryRecordedAt: true } },
        /*
         * Owner CONTACT and verification state only.
         *
         * Note what is absent, deliberately: no sales, no IMEIs, no cost
         * prices, no margins, no expenses. A platform administrator
         * administers the platform. Being able to see a shop's takings is not
         * part of that, and the query simply cannot return them.
         */
        users: {
          where: { deletedAt: null },
          select: {
            id: true,
            name: true,
            nameAr: true,
            email: true,
            phone: true,
            emailVerifiedAt: true,
            phoneVerifiedAt: true,
            phoneVerification: true,
            isActive: true,
            lastLoginAt: true,
            invitedAt: true,
            activatedAt: true,
            userBranches: { select: { branchId: true, role: { select: { key: true } } } },
          },
          take: 50,
        },
      },
    });

    const sub = company.subscription;
    // The real census, store by store (docs/21, 2026-10-05) — the same figures
    // the shop's own app and the invoice are built from.
    const ent = sub ? evaluated : null;
    const pricing = sub ? await this.billing.pricingFor(companyId) : null;

    const timeline = await this.lifecycle.timeline(id);
    // Provisioning and activation, separately (D217): the Owner's setup and invitation, the contacts' state.
    const setup = await this.provisioning.status(companyId);

    // 0132 (docs/122): each store's own state and dates — the console's and the portal's per-store status.
    const storeStatus = this.branchStatus ? await this.branchStatus.listForCompany(companyId) : [];
    return {
      storeStatus,
      id: binToUuid(company.id),
      name: company.name,
      nameAr: company.nameAr,
      publicStoreId: company.publicStoreId,
      city: company.city,
      createdAt: company.createdAt.toISOString(),
      isTest: company.isTest,
      setup,
      branches: company.branches.map((b) => ({
        id: binToUuid(b.id),
        name: b.name,
        nameAr: b.nameAr,
        type: b.type,
        activity: b.activity,
        /** A downgrade waiting for the next renewal (D154), or null. */
        activityNext: b.activityNext,
      })),
      people: company.users.map((u) => ({
        id: binToUuid(u.id),
        name: u.name,
        nameAr: u.nameAr,
        email: u.email,
        phone: u.phone,
        emailVerified: u.emailVerifiedAt !== null,
        phoneVerified: u.phoneVerifiedAt !== null,
        /** D224: `required`, `deferred_by_platform` (NOT verified) or `verified` — the database's own state. */
        phoneVerification: u.phoneVerification,
        role: u.userBranches[0]?.role.key ?? null,
        branchIds: u.userBranches.map((ub) => binToUuid(ub.branchId)),
        isActive: u.isActive,
        /** `pending`: created from Team and not yet activated by the server (0086). */
        status: !u.isActive ? (u.invitedAt && !u.activatedAt ? 'pending' : 'inactive') : 'active',
        lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
      })),
      entitlement: ent,
      pricing,
      version: sub?.version ?? 0,
      /*
       * The free trial's recorded facts (0095): both null for a business the
       * console created, or one that existed before the trial. The dates are
       * UTC instants; `timeZone` is the business's own, for showing them. No
       * console action creates, extends or shortens a trial.
       */
      trial: {
        eligibility: company.trialEligibility
          ? {
              registrationMethod: company.trialEligibility.registrationMethod,
              createdAt: company.trialEligibility.createdAt.toISOString(),
              closedAt: company.trialEligibility.closedAt?.toISOString() ?? null,
              closedReason: company.trialEligibility.closedReason,
            }
          : null,
        claim: company.trialClaim
          ? {
              claimedAt: company.trialClaim.claimedAt.toISOString(),
              startedAt: company.trialClaim.startedAt.toISOString(),
              endsAt: company.trialClaim.endsAt.toISOString(),
              expiryRecordedAt: company.trialClaim.expiryRecordedAt?.toISOString() ?? null,
            }
          : null,
        timeZone: this.entitlement.trialZone(companyId, company.timezone),
      },
      ...timeline,
    };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Get('pending')
  async pending() {
    const rows = await this.prisma.registrationAttempt.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const ids = rows.map((r) => r.companyId).filter((b): b is Buffer => b !== null);
    // The businesses behind the applications, with what their state and their trial are computed from (C8).
    const businesses = await this.prisma.company.findMany({
      where: { id: { in: ids } },
      select: { id: true, timezone: true, provisioningState: true, subscription: { select: SUBSCRIPTION_FACTS }, ...TRIAL_FACTS },
    });
    const byCompany = new Map(businesses.map((c) => [c.id.toString('hex'), c]));
    const episodes = await graceEpisodesOf(this.prisma, ids);

    const now = new Date();
    // A draft is an administrator's unfinished work, not an application waiting for anybody.
    const applications = rows.filter((r) => !(r.companyId && byCompany.get(r.companyId.toString('hex'))?.provisioningState === 'draft'));
    return applications.map((r) => {
      const business = r.companyId ? byCompany.get(r.companyId.toString('hex')) : undefined;
      /*
       * The state computed for the business, its free trial's included — a business using its trial is not shown as
       * a plain pending application (review finding R4-13) — and the trial with its end and its zone. Both null for
       * an application that left no business.
       */
      const listed = business ? this.listed(business, now, episodes.get(business.id.toString('hex')) ?? []) : null;
      return {
        id: binToUuid(r.id),
        companyId: r.companyId ? binToUuid(r.companyId) : null,
        businessName: r.businessName,
        ownerName: r.ownerName,
        city: r.city,
        email: r.email,
        phone: r.phone,
        language: r.language,
        registeredAt: r.createdAt.toISOString(),
        status: r.companyId ? (business?.subscription?.status ?? 'unknown') : 'incomplete',
        state: listed?.state ?? null,
        trial: listed?.trial ?? null,
      };
    });
  }

  // ── A business the platform creates for a shop ──────────────────────────

  /**
   * Create a business and its Owner on a shop's behalf, and hand back the
   * Owner's one-time invitation.
   *
   * The same provisioning as public registration — company, first branch,
   * roles with their permissions, Owner, `pending_activation` subscription —
   * with one difference: the password is random and known to nobody, and the
   * invitation returned here is the only way to replace it. Approval is a
   * separate, separately audited act; creating a business grants it nothing.
   *
   * Idempotent by the administrator's key. A retry recognises the business it
   * already made and returns it **without a new invitation**: a credential is
   * minted for an explicit request, never for a network hiccup. "Regenerate"
   * is the route below.
   *
   * A test business (D217) is marked in the transaction that creates it. While
   * customer activation is closed, only a test business is created here.
   *
   * The business and its invitation are two steps, and the answer says which
   * happened: should the invitation fail after the business was made, the
   * business is returned with `invitation: null` and `setup` saying no
   * invitation exists — the console then offers to issue one — and a retry
   * finds the business, never a second.
   */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses')
  @HttpCode(HttpStatus.CREATED)
  async createBusiness(@Body() dto: CreateBusinessDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    const isTest = dto.isTest === true;
    await this.provisioning.assertMayCreate(isTest, { admin, ip: req.ip }, dto.businessName ?? dto.branchName ?? dto.ownerName);
    const basis = parseBasis(dto.access, isTest, new Date());
    const deferOwner = dto.verification === 'deferred_by_platform';
    const actor = { admin, sessionId: req.platformSessionId, ip: req.ip ?? null };
    // Every condition before anything is written: a refused deferral creates no business.
    const deferral = deferOwner ? this.testProvisioning.parseDeferral(dto.deferral) : null;
    if (deferOwner) await this.testProvisioning.assertMayDefer(actor, { id: null, name: dto.businessName ?? dto.ownerName }, 'phone_verification.defer');

    // D227: this form never opens another business for an existing Owner. The console then offers to add a store to theirs.
    if (!isTest) {
      const taken = await this.existingOwner(dto);
      if (taken) throw new ConflictException({ code: 'existing_owner', message: 'This contact already belongs to an Owner.', companyId: binToUuid(taken.companyId) });
    }

    const result = await this.registration.register({
      idempotencyKey: `${ADMIN_KEY_PREFIX}${dto.idempotencyKey}`,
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
      // Unusable on purpose. The invitation is what sets the real one.
      password: randomBytes(48).toString('base64url'),
      language: dto.language,
      actor: admin.email,
      note: isTest
        ? 'Test business created by the platform. Awaiting access.'
        : 'Created by the platform for the shop. Awaiting approval.',
      isTest,
      testMarkedBy: isTest ? admin.email : undefined,
      provisioningDraft: {
        kind: basis.kind,
        reason: basis.kind === 'grant' ? basis.reason : dto.reason,
        ...(basis.kind === 'grant'
          ? { days: basis.days }
          : { amount: basis.amount, paidAt: basis.paidAt.toISOString(), reference: basis.reference, channel: basis.channel, months: basis.months }),
        ...(deferral ? { deferral } : {}),
      },
    });

    // A retry finds the same account, audited once, and resumes it.
    if (!result.created) return this.finishProvisioning(result, dto.reason, { admin, sessionId: req.platformSessionId, ip: req.ip ?? null });

    await this.audit.record({
      admin,
      action: 'business.create',
      targetType: 'Company',
      targetId: uuidToBin(result.companyId),
      targetLabel: dto.businessName ?? dto.branchName ?? null,
      reason: dto.reason,
      after: {
        publicStoreId: result.publicStoreId,
        ownerName: dto.ownerName,
        ownerNameAr: dto.ownerNameAr,
        businessNameAr: dto.businessNameAr,
        city: dto.city ?? null,
        language: dto.language,
        activity: result.activity,
        status: result.status,
        isTest,
        ownerPhoneVerification: deferOwner ? 'deferred_by_platform' : 'required',
      },
      ip: req.ip ?? null,
    });

    return this.finishProvisioning(result, dto.reason, { admin, sessionId: req.platformSessionId, ip: req.ip ?? null });
  }

  /** Resume a draft from the console: the request it holds, under the same rules. A finished account answers as finished. */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/resume-provisioning')
  @HttpCode(HttpStatus.OK)
  async resumeProvisioning(@Param('id') id: string, @Body() dto: ResumeProvisioningDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    const result = await this.registration.describe(uuidToBin(id), false);
    return this.finishProvisioning(result, dto.reason, { admin, sessionId: req.platformSessionId, ip: req.ip ?? null });
  }

  /**
   * The state machine's last steps (`provisioning-draft.ts`). The invitation and every other outward effect come only
   * after the account is complete, and only from the one call that completed it.
   */
  private async finishProvisioning(
    result: Awaited<ReturnType<RegistrationService['register']>>,
    reason: string,
    actor: { admin: PlatformAdminIdentity; sessionId?: Buffer; ip: string | null },
  ) {
    const { admin, ip } = actor;
    const ctx = { admin, ip: ip ?? undefined };
    const id = uuidToBin(result.companyId);
    const done = await finishDraft(this.prisma, this.lifecycle as never, id, result.companyId, ctx);
    const setup = async () => this.provisioning.status(id);
    if (!done.complete) return { ...result, provisioningDraft: true, invitation: null, setup: await setup() };
    if (!done.completedNow) return { ...result, provisioningDraft: false, invitation: null, setup: await setup() };

    if (done.basis?.deferral) {
      // The deferred Owner's setup code replaces the setup invitation: one way in, never two.
      const deferred = await this.testProvisioning.deferOwner(result.companyId, done.basis.deferral as never, actor as never);
      return {
        ...result,
        provisioningDraft: false,
        invitation: null,
        setupCode: deferred.setupCode,
        ownerPhoneVerification: 'deferred_by_platform' as const,
        setup: await setup(),
      };
    }

    let invitation;
    try {
      invitation = await this.invitations.issue(result.companyId, { admin, ip, reason });
    } catch {
      // The account is complete; its invitation is not. Said, not hidden: the console issues one from the business.
      return { ...result, provisioningDraft: false, invitation: null, invitationFailed: true, setup: await setup() };
    }
    return {
      ...result,
      provisioningDraft: false,
      invitation: {
        token: invitation.token,
        expiresAt: invitation.expiresAt.toISOString(),
        delivery: invitation.delivery,
        owner: invitation.owner,
      },
      setup: await setup(),
    };
  }

  private async existingOwner(dto: { phone?: string; email?: string }) {
    const phone = dto.phone?.trim() ? normalisePhone(dto.phone) : null;
    const email = dto.email?.trim() ? normaliseEmail(dto.email) : null;
    return (phone && (await claimedBy(this.prisma, 'phone', phone))) || (email && (await claimedBy(this.prisma, 'email', email))) || null;
  }

  /**
   * Set or clear a business's test status (D217): an administrator's decision, with a reason, audited. Refused where
   * it would mix test and real (`ProvisioningService.setTestStatus`).
   */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/test-status')
  @HttpCode(HttpStatus.OK)
  async testStatus(@Param('id') id: string, @Body() dto: TestStatusDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    return this.provisioning.setTestStatus(id, { isTest: dto.isTest, reason: dto.reason }, { admin, ip: req.ip });
  }

  /**
   * A store for a business (the owner's decision of 2026-10-20): a test business's opens at once, at no charge, under
   * its administrative grant; a customer's is the priced request its Owner would file, opened by a real payment.
   */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/stores')
  @HttpCode(HttpStatus.OK)
  async consoleStore(@Param('id') id: string, @Body() dto: ConsoleStoreDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    return this.provisioning.openStore(
      id,
      { name: dto.name, nameAr: dto.nameAr, activity: dto.activity, reason: dto.reason, access: dto.access, requestId: dto.requestId },
      { admin, ip: req.ip },
    );
  }

  /** A store's free time lengthened: the one way it moves (D227). */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/stores/:requestId/extend-grant')
  @HttpCode(HttpStatus.OK)
  async extendStoreGrant(@Param('id') id: string, @Param('requestId') requestId: string, @Body() dto: StoreGrantExtendDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    return this.provisioning.extendStoreGrant(id, requestId, { until: new Date(dto.until), reason: dto.reason }, { admin, ip: req.ip });
  }

  /**
   * The account-ready message again, with a new single-use link (post-Build-4): for an Owner whose link was delayed,
   * expired or lost. The portal's checks and daily limit apply; the earlier links stop working.
   */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/account-ready/resend')
  @HttpCode(HttpStatus.OK)
  async resendAccountReady(@Param('id') id: string, @Body() _dto: InvitationDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    if (!isUuid(id)) throw new NotFoundException('No business has that id.');
    if (!this.trialSetup) throw new ServiceUnavailableException('The account-ready message is not available on this server.');
    return this.trialSetup.adminResend(uuidToBin(id), { admin, ip: req.ip ?? null });
  }

  /** A fresh invitation for the Owner. Every unspent one is revoked by it. */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/owner-invitation')
  @HttpCode(HttpStatus.CREATED)
  async ownerInvitation(@Param('id') id: string, @Body() dto: InvitationDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    await this.provisioning.assertMayActivate(id, 'owner_invitation.issue', { admin, ip: req.ip });
    const invitation = await this.invitations.issue(id, { admin, ip: req.ip, reason: dto.reason });
    return {
      token: invitation.token,
      expiresAt: invitation.expiresAt.toISOString(),
      delivery: invitation.delivery,
      owner: invitation.owner,
      replaced: invitation.replaced,
    };
  }

  /**
   * The Owner spends their invitation and sets a password.
   *
   * Public because it runs before any session exists; throttled and
   * non-enumerating because it is public. It issues no session: the Owner
   * then signs in exactly as anybody does, and the subscription decides what
   * they may do.
   */
  @Public()
  @Throttle(OWNER_SETUP_THROTTLE)
  @Post('owner-invitation/accept')
  @HttpCode(HttpStatus.OK)
  async acceptOwnerInvitation(@Body() dto: AcceptInvitationDto, @Req() req: Request) {
    const result = await this.invitations.accept(dto.token, dto.password, {
      ip: req.ip,
      // A customer's invitation is not spent while customer activation is closed (D217) — refused like any other.
      mayAccept: (companyId) => this.provisioning.mayAcceptInvitation(companyId),
    });
    return { ...result, next: 'sign_in' };
  }

  // ── Lifecycle actions ────────────────────────────────────────────────────

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/approve')
  @HttpCode(HttpStatus.OK)
  async approve(@Param('id') id: string, @Body() dto: ApproveDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    await this.provisioning.assertMayActivate(id, 'subscription.approve', { admin, ip: req.ip });
    const r = await this.lifecycle.approve(
      id,
      {
        months: dto.months,
        periodEnd: dto.periodEnd === undefined ? undefined : new Date(dto.periodEnd),
        reason: dto.reason,
        expectedVersion: dto.expectedVersion,
      },
      { admin, ip: req.ip },
    );
    return {
      applied: r.applied,
      version: r.subscription.version,
      status: r.subscription.status,
      periodEnd: r.subscription.currentPeriodEnd?.toISOString() ?? null,
    };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/reject')
  @HttpCode(HttpStatus.OK)
  async reject(@Param('id') id: string, @Body() dto: ReasonDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    const r = await this.lifecycle.reject(
      id,
      { reason: dto.reason, expectedVersion: dto.expectedVersion },
      { admin, ip: req.ip },
    );
    return { applied: r.applied, version: r.subscription.version, status: r.subscription.status };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/period')
  @HttpCode(HttpStatus.OK)
  async setPeriod(@Param('id') id: string, @Body() dto: PeriodDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    await this.provisioning.assertMayActivate(id, 'subscription.period', { admin, ip: req.ip });
    const r = await this.lifecycle.setPeriodEnd(
      id,
      { periodEnd: new Date(dto.periodEnd), reason: dto.reason, expectedVersion: dto.expectedVersion },
      { admin, ip: req.ip },
    );
    return {
      applied: r.applied,
      version: r.subscription.version,
      status: r.subscription.status,
      periodEnd: r.subscription.currentPeriodEnd?.toISOString() ?? null,
    };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/activate-grant')
  @HttpCode(HttpStatus.OK)
  async activateGrant(@Param('id') id: string, @Body() dto: GrantDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    await this.provisioning.assertMayActivate(id, 'subscription.activate_grant', { admin, ip: req.ip });
    const r = await this.lifecycle.activateByGrant(
      id,
      { days: dto.days, reason: dto.reason, expectedVersion: dto.expectedVersion },
      { admin, ip: req.ip },
    );
    return { applied: r.applied, version: r.subscription.version, status: r.subscription.status };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/extend')
  @HttpCode(HttpStatus.OK)
  async extend(@Param('id') id: string, @Body() dto: ExtendDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    await this.provisioning.assertMayActivate(id, 'subscription.extend', { admin, ip: req.ip });
    const r = await this.lifecycle.extend(
      id,
      { months: dto.months, reason: dto.reason, expectedVersion: dto.expectedVersion },
      { admin, ip: req.ip },
    );
    return {
      applied: r.applied,
      version: r.subscription.version,
      periodEnd: r.subscription.currentPeriodEnd?.toISOString() ?? null,
    };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/suspend')
  @HttpCode(HttpStatus.OK)
  async suspend(@Param('id') id: string, @Body() dto: ReasonDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    const r = await this.lifecycle.suspend(
      id,
      { reason: dto.reason, expectedVersion: dto.expectedVersion },
      { admin, ip: req.ip },
    );
    return { applied: r.applied, version: r.subscription.version, status: r.subscription.status };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/reinstate')
  @HttpCode(HttpStatus.OK)
  async reinstate(@Param('id') id: string, @Body() dto: ReasonDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    await this.provisioning.assertMayActivate(id, 'subscription.reinstate', { admin, ip: req.ip });
    const r = await this.lifecycle.reinstate(
      id,
      { reason: dto.reason, expectedVersion: dto.expectedVersion },
      { admin, ip: req.ip },
    );
    return { applied: r.applied, version: r.subscription.version, status: r.subscription.status };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(@Param('id') id: string, @Body() dto: ReasonDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    const r = await this.lifecycle.cancel(
      id,
      { reason: dto.reason, expectedVersion: dto.expectedVersion },
      { admin, ip: req.ip },
    );
    return { applied: r.applied, version: r.subscription.version, status: r.subscription.status };
  }

  /** 0134: the server's price for a categorised payment, while the administrator fills Record payment. Reads only. */
  @Public()
  @UseGuards(PlatformAdminGuard)
  @Get('businesses/:id/payment-price')
  async paymentPrice(
    @Param('id') id: string,
    @Query('category') category: string,
    @Query('months') months?: string,
    @Query('branches') branches?: string,
    @Query('seats') seats?: string,
  ) {
    if (!isUuid(id) || !this.proofs) throw new BadRequestException({ code: 'category_unavailable', message: 'This payment cannot be priced here.' });
    if (!['subscription', 'store_activation', 'extra_seats', 'other'].includes(category)) throw new BadRequestException({ code: 'category_invalid', message: 'Choose what this payment is for.' });
    const priced = await this.proofs.priceFor(uuidToBin(id), {
      category: category as 'subscription',
      months: months ? Number(months) : undefined,
      branches: branches ? branches.split(',').map((x) => x.trim()).filter(Boolean) : undefined,
      seats: seats ? Number(seats) : undefined,
    });
    return { category, price: priced, prices: priceList() };
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('businesses/:id/payments')
  @HttpCode(HttpStatus.CREATED)
  async payment(@Param('id') id: string, @Body() dto: PaymentDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);
    if (isUuid(id)) await this.provisioning.assertMayTakePayment(uuidToBin(id), 'subscription.payment', { admin, ip: req.ip });
    // 0134: a categorised payment is priced by the server; its amount must be that price (an adjustment states its own).
    let details: Record<string, unknown> | undefined;
    if (dto.category) {
      if (dto.category === 'other') {
        if (!dto.note?.trim()) throw new BadRequestException({ code: 'note_required', message: 'Say what this payment is for.' });
        details = { note: dto.note.trim() };
      } else {
        if (!this.proofs || !isUuid(id)) throw new BadRequestException({ code: 'category_unavailable', message: 'This payment cannot be priced here.' });
        const priced = await this.proofs.priceFor(uuidToBin(id), { category: dto.category, months: dto.months, branches: dto.branches, seats: dto.seats });
        if (priced && Number(dto.amount) !== priced.total) {
          throw new BadRequestException({ code: 'amount_not_price', message: 'The amount must be ' + priced.total + ' MRU for this choice.', price: priced.total });
        }
        details = priced ?? undefined;
      }
    }
    const { payment: p, applied } = await this.lifecycle.recordPayment(
      id,
      {
        amount: dto.amount,
        category: dto.category,
        details,
        paidAt: new Date(dto.paidAt),
        channel: dto.channel,
        reference: dto.reference,
        note: dto.note,
        confirm: dto.confirm === true,
      },
      { admin, ip: req.ip },
    );
    return {
      id: binToUuid(p.id),
      amount: p.amount.toString(),
      currency: p.currency,
      confirmedAt: p.confirmedAt?.toISOString() ?? null,
      /** False when this request matched a payment already recorded: nothing new was written. */
      applied,
      recordedBy: p.recordedBy,
      recordedAt: p.createdAt.toISOString(),
      /** Stated on every response, so no caller can infer otherwise. */
      providerVerified: false,
    };
  }

  // ── The customer portal ──────────────────────────────────────────────────

  /**
   * Everything an Owner's account page shows.
   *
   * A TENANT route, not an administrator one: it runs on the shop's own JWT
   * and answers only about that shop. It is deliberately reachable in every
   * subscription state — pending, suspended and expired included — because it
   * is where somebody goes to find out WHY they cannot get in.
   *
   * It returns no operational data. Identity, subscription, price, history.
   */
  // The Owner's alone (0099; D132's deferred rule): what the shop is charged, what it owes and how its trial and grace
  // stand. `settings.manage` is the company-wide administration permission the Owner alone holds, as the handoff reads it.
  @Get('my-subscription')
  @RequirePermissions('settings.manage')
  async mySubscription() {
    const companyId = this.tenant.companyId();

    // The evaluation first (D176): at the free trial's end it may open a store paid for during the trial, and the
    // stores listed and priced below must include it.
    const entitlement = await this.entitlement.forCompany(companyId);
    const [company, pricing] = await Promise.all([
      this.prisma.company.findUniqueOrThrow({
        where: { id: companyId },
        select: {
          name: true,
          city: true,
          createdAt: true,
          timezone: true,
          branches: {
            where: { isActive: true },
            select: { id: true, name: true, type: true, activity: true, activityNext: true, activityChangedAt: true },
            orderBy: { createdAt: 'asc' },
          },
        },
      }),
      this.billing.pricingFor(companyId),
    ]);

    const timeline = await this.lifecycle.timeline(binToUuid(companyId));

    const owner = await this.prisma.user.findFirst({
      where: { companyId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { name: true, email: true, phone: true, emailVerifiedAt: true, phoneVerifiedAt: true },
    });

    // 0132 (docs/122): each store's own state and dates — the console's and the portal's per-store status.
    const storeStatus = this.branchStatus ? await this.branchStatus.listForCompany(companyId) : [];
    return {
      storeStatus,
      /*
       * The business's configured zone, normalised as the trial's view normalises it — an unknown one reads UTC (C18):
       * the zone the account page shows this business's dates in when no trial view carries one.
       */
      timeZone: this.entitlement.trialZone(companyId, company.timezone),
      business: {
        name: company.name,
        city: company.city,
        createdAt: company.createdAt.toISOString(),
        // The id is the UUID the Owner names a branch by when asking for
        // another activity (D154); never a binary id. No operational data.
        branches: company.branches.map((b) => ({
          id: binToUuid(b.id),
          name: b.name,
          type: b.type,
          activity: b.activity,
          activityNext: b.activityNext,
          activityChangedAt: b.activityChangedAt?.toISOString() ?? null,
        })),
      },
      owner: owner
        ? {
            name: owner.name,
            email: owner.email,
            phone: owner.phone,
            emailVerified: owner.emailVerifiedAt !== null,
            phoneVerified: owner.phoneVerifiedAt !== null,
          }
        : null,
      entitlement,
      pricing,
      ...timeline,
    };
  }


  // ── The mobile → website portal handoff ──────────────────────────────────

  /**
   * Mint a one-time ticket that opens the subscription portal signed in.
   *
   * **Owner only.** It moves authority the caller already holds onto one other
   * surface, for ninety seconds, once — and the surface it opens is the account
   * itself: what the shop is charged, what it owes, and how to pay. A Manager
   * runs a branch and an Employee sells; neither is the person who settles the
   * bill, and the CP8 acceptance found both minting tickets happily.
   *
   * `settings.manage` is the gate because it is the company-wide administration
   * permission, held by the Owner alone and — by `permission-scope.ts` — never
   * delegatable to a branch. No new permission key was invented for this: one
   * more key means a catalogue migration, and the authority already exists.
   *
   * The ticket is returned in the BODY, never in a URL the app then builds by
   * hand. The app hands it straight to the browser as a single query parameter
   * on the exchange endpoint, and the exchange endpoint redirects to a clean
   * URL before the page renders.
   */
  @Post('portal-handoff')
  @RequirePermissions('settings.manage')
  @HttpCode(HttpStatus.CREATED)
  async createPortalHandoff() {
    const companyId = this.tenant.companyId();
    // Fail-closed: an authenticated route always has a user.
    const userId = this.tenant.requireUserId();

    const { token, expiresAt } = await this.handoff.issue(companyId, userId);
    return { token, expiresAt, expiresInSeconds: HANDOFF_TTL_SECONDS };
  }

  /**
   * Spend a ticket and land in the portal, signed in.
   *
   * Public because the browser arrives holding nothing else — the ticket IS the
   * credential, and it is worth exactly one portal session.
   *
   * Three things happen here in order, and the order is the point:
   *
   *  1. the ticket is consumed atomically, so a second tap gets nothing;
   *  2. an `HttpOnly` cookie is set, which no script on the page can read;
   *  3. the browser is redirected to a CLEAN url.
   *
   * Step 3 is what keeps the ticket out of `document.referrer`, out of the
   * address bar, and out of browser history. It is already spent by then, but a
   * spent credential sitting in history is still a credential sitting in
   * history.
   */
  @Public()
  @Get('portal-session')
  async exchangePortalHandoff(
    @Query('t') token: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    /*
     * `Referrer-Policy: no-referrer` on THIS response, so the redirect cannot
     * carry the ticket to the destination as a referrer.
     */
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');

    /*
     * A ticket is one string. The query parser makes `?t[]=…` an array and
     * `?t[a]=…` an object: either is a ticket that does not work, answered like
     * every other — never a server error (C16).
     */
    const result = await this.handoff.exchange(typeof token === 'string' ? token : '', {
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });

    if (!result.ok) {
      /*
       * One destination for every failure. Expired, replayed, forged and
       * belonging-to-a-disabled-user all land in the same place, so the page
       * cannot be used to tell live tickets from dead ones. The app shows a
       * plain "open the portal again" action; the account is untouched.
       */
      return res.redirect(302, '/account?handoff=failed');
    }

    res.cookie(PORTAL_SESSION_COOKIE, result.accessToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure(),
      maxAge: PORTAL_SESSION_TTL_HOURS * 60 * 60 * 1000,
      path: '/',
    });

    // Clean URL. The ticket does not survive into the address bar.
    return res.redirect(302, '/account?welcome=1');
  }

  /**
   * End a portal session.
   *
   * Clearing the cookie is enough for the browser; the underlying session row
   * expires on its own.
   */
  @Public()
  @Post('portal-sign-out')
  @HttpCode(HttpStatus.NO_CONTENT)
  portalSignOut(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(PORTAL_SESSION_COOKIE, { path: '/' });
  }

  /**
   * How to pay, for an authenticated Owner — the website's account page.
   *
   * **Instructions, not an integration.** Reading this calls no provider,
   * creates no payment row, reports nothing, confirms nothing and moves no
   * subscription. A shop pays out-of-band and a person confirms it. Until a
   * provider is offered with a real code it answers `available: false` with
   * no provider and no code (2026-10-05); the mobile app never reads it.
   */
  @Get('payment-instructions')
  @RequirePermissions('settings.manage')
  async paymentInstructions() {
    const companyId = this.tenant.companyId();
    const pricing = await this.billing.pricingFor(companyId);

    return {
      ...paymentInstructions(),
      // The same server-calculated figure the portal already shows, so the
      // modal can never quote a different number from the page behind it.
      amount: pricing,
    };
  }

  // ── Pricing administration ───────────────────────────────────────────────

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Get('plans')
  async plans() {
    const rows = await this.prisma.planVersion.findMany({
      where: { planKey: 'standard' },
      orderBy: { effectiveFrom: 'asc' },
    });
    const now = new Date();
    return rows.map((r) => ({
      id: binToUuid(r.id),
      version: r.version,
      branchMonthly: r.branchMonthly,
      agentMonthly: r.agentMonthly,
      bothMonthly: r.bothMonthly,
      includedStaffPerBranch: r.includedStaffPerBranch,
      extraStaffMonthly: r.extraStaffMonthly,
      effectiveFrom: r.effectiveFrom.toISOString(),
      reason: r.reason,
      createdBy: r.createdBy,
      state: r.effectiveFrom.getTime() <= now.getTime() ? 'in_force' : 'scheduled',
    }));
  }

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Post('plans')
  @HttpCode(HttpStatus.CREATED)
  async schedulePlan(@Body() dto: PlanVersionDto, @Req() req: AdminRequest) {
    const admin = req.platformAdmin!;
    await this.admins.requireStepUp(admin);

    const created = await this.billing.schedulePlanVersion({
      branchMonthly: dto.branchMonthly,
      agentMonthly: dto.agentMonthly,
      bothMonthly: dto.bothMonthly,
      includedStaffPerBranch: dto.includedStaffPerBranch,
      extraStaffMonthly: dto.extraStaffMonthly,
      effectiveFrom: new Date(dto.effectiveFrom),
      reason: dto.reason,
      createdBy: admin.email,
    });

    await this.audit.record({
      admin,
      action: 'plan.schedule',
      targetType: 'PlanVersion',
      targetLabel: `standard v${created.version}`,
      reason: dto.reason,
      after: created,
      ip: req.ip ?? null,
    });

    return created;
  }

  // ── Audit ────────────────────────────────────────────────────────────────

  @Public()
  @UseGuards(PlatformAdminGuard)
  @Get('audit')
  async auditLog(@Query('action') action?: string, @Query('page') page?: string) {
    const take = 50;
    const skip = Math.max(0, (Number(page) || 1) - 1) * take;
    const rows = await this.prisma.platformAuditEvent.findMany({
      where: action ? { action } : {},
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    });
    return rows.map((r) => ({
      id: binToUuid(r.id),
      actor: r.actor,
      action: r.action,
      targetType: r.targetType,
      targetLabel: r.targetLabel,
      reason: r.reason,
      before: r.beforeJson,
      after: r.afterJson,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
