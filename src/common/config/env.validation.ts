import * as Joi from 'joi';

/**
 * Joi schema for environment variables. The app FAILS FAST at boot if any
 * required variable is missing or malformed (no silent misconfiguration).
 * Unknown variables are allowed (e.g. Prisma's DATABASE_URL used only by the CLI).
 *
 * Relationships between variables (what production may not run with) are the
 * production guard's job — `production-guard.ts` — not Joi's.
 */
export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PORT: Joi.number().port().default(3000),

  // Runtime DB connection = the least-privilege application user.
  APP_DATABASE_URL: Joi.string().uri({ scheme: ['mysql'] }).required(),

  // JWT / auth (consumed in Phase 2 but validated now so config is complete).
  JWT_ACCESS_SECRET: Joi.string().min(32).required(),
  JWT_ACCESS_TTL: Joi.string().default('15m'),
  JWT_REFRESH_TTL_DAYS: Joi.number().integer().min(1).default(30),

  // HTTP hardening.
  CORS_ORIGINS: Joi.string().allow('').default(''),
  // The only browser origins that may use the administrator's session; blank: not enforced (common/http/admin-origin.ts).
  ADMIN_ORIGINS: Joi.string().allow('').default(''),
  SWAGGER_ENABLED: Joi.boolean().default(true),
  THROTTLE_TTL_SECONDS: Joi.number().integer().min(1).default(60),
  THROTTLE_LIMIT: Joi.number().integer().min(1).default(120),
  AUTH_THROTTLE_LIMIT: Joi.number().integer().min(1).default(10),
  /** Per-client limit per minute on the code-issuing account routes (docs/64). Raised only for test harnesses. */
  ACCOUNT_THROTTLE_LIMIT: Joi.number().integer().min(1).max(100000).default(5),

  // Logging.
  LOG_LEVEL: Joi.string()
    .valid('fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent')
    .default('info'),

  // ── Messaging + OTP (F1 Stage 4A; the Cloud API since 2026-09-30) ─────────
  // "disabled" is the default. "development-log" is refused in production by
  // MessagingModule. "cloud" is the WhatsApp Business Cloud API ("cloud-api" is
  // the same, kept for existing configurations) and needs the credentials below;
  // the production guard refuses it without them.
  WHATSAPP_CHANNEL: Joi.string().valid('disabled', 'development-log', 'cloud', 'cloud-api').default('disabled'),
  // D181 §4 — independent controls. "test" sends ONLY to the exact numbers of
  // WHATSAPP_TEST_RECIPIENTS; "live" sends to real customers, and only once
  // WHATSAPP_LIVE_SENDS=enabled (production refuses to boot in live mode otherwise).
  WHATSAPP_MODE: Joi.string().valid('test', 'live').default('test'),
  // D225: push delivery. Disabled until the iOS build carries the push entitlement and a provider is chosen: until
  // then the notification centre holds everything and nothing is sent.
  PUSH_CHANNEL: Joi.string().valid('disabled', 'expo').default('disabled'),
  WHATSAPP_TEST_RECIPIENTS: Joi.string().allow('').default(''),
  WHATSAPP_LIVE_SENDS: Joi.string().valid('disabled', 'enabled').default('disabled'),
  // The Meta app's id (not a secret): the live-mode credential check asks the provider about the token with it.
  WHATSAPP_APP_ID: Joi.string().allow('').pattern(/^\d*$/).default(''),
  WHATSAPP_MAX_SENDS_PER_SECOND: Joi.number().integer().min(1).max(80).default(20),
  // Unique recipients per rolling 24 hours, below Meta's ceiling of 250 for an unverified business (headroom for how Meta counts).
  WHATSAPP_PORTFOLIO_RECIPIENT_LIMIT: Joi.number().integer().min(1).max(240).default(200),
  WHATSAPP_RECIPIENT_MIN_INTERVAL_MS: Joi.number().integer().min(0).max(60_000).default(1000),
  WHATSAPP_WEBHOOK_RETENTION_DAYS: Joi.number().integer().min(8).max(365).default(30),
  WHATSAPP_API_BASE_URL: Joi.string().uri({ scheme: ['https', 'http'] }).default('https://graph.facebook.com'),
  WHATSAPP_API_VERSION: Joi.string().pattern(/^v\d+\.\d+$/).default('v26.0'),
  // The sending number's id at the provider — an identifier, not a secret.
  WHATSAPP_PHONE_NUMBER_ID: Joi.string().allow('').default(''),
  // A system-user access token. Secret: server-side configuration only.
  WHATSAPP_ACCESS_TOKEN: Joi.string().allow('').default(''),
  // Delivery-status webhook: the app secret signs every delivery, the verify
  // token answers the provider's subscription check. Both or neither.
  // The webhook's own switch, apart from sending (WHATSAPP_CHANNEL): "enabled" mounts the subscription check and the
  // signed delivery route — receiving only, never a send — once both secrets below are set too. Default: closed.
  WHATSAPP_WEBHOOK: Joi.string().valid('enabled', 'disabled').default('disabled'),
  WHATSAPP_APP_SECRET: Joi.string().allow('').default(''),
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: Joi.string().allow('').default(''),
  WHATSAPP_SEND_TIMEOUT_MS: Joi.number().integer().min(1000).max(60_000).default(10_000),
  // The provider's language codes for the approved templates.
  WHATSAPP_TEMPLATE_LANGUAGE_EN: Joi.string().default('en'),
  WHATSAPP_TEMPLATE_LANGUAGE_FR: Joi.string().default('fr'),
  WHATSAPP_TEMPLATE_LANGUAGE_AR: Joi.string().default('ar'),

  // Server-side pepper for OTP code hashes. Deliberately NO default: a shared
  // fallback would let anyone who reads this repository brute-force a 6-digit
  // code offline from a stolen database. Absent = OTP challenges refuse to
  // activate; the rest of the application still starts.
  OTP_PEPPER: Joi.string().min(32).optional(),
  // Seals platform administrators' TOTP secrets (AES-256-GCM) and keys their recovery codes (0094): 32 bytes, as
  // base64 or 64 hex characters. No default, deliberately — without it no administrator session can complete.
  PLATFORM_MFA_KEY: Joi.string().allow('').default(''),
  // Keys the hashes of employee invitation references (0101, D214); 32+ characters. No default.
  STAFF_INVITATION_KEY: Joi.string().allow('').default(''),
  REFERRAL_KEY: Joi.string().allow('').default(''),

  // Security limits, not Owner-editable settings.
  OTP_TTL_SECONDS: Joi.number().integer().min(60).max(900).default(300),
  OTP_MAX_ATTEMPTS: Joi.number().integer().min(3).max(10).default(5),
  OTP_RESEND_COOLDOWN_SECONDS: Joi.number().integer().min(30).max(600).default(60),
  OTP_MAX_SENDS_PER_WINDOW: Joi.number().integer().min(1).max(10).default(3),
  OTP_SEND_WINDOW_SECONDS: Joi.number().integer().min(60).default(900),
  OTP_MAX_SENDS_PER_DAY: Joi.number().integer().min(1).max(50).default(10),

  // Provider template names, one per registered template (messaging/templates.ts).
  // Empty means "not approved yet": the adapter refuses to send that template.
  WHATSAPP_TEMPLATE_AUTH_OTP: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_ACCOUNT_DELETION: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_ACCOUNT_DELETED: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_CLOSING_REOPENED: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_CLOSING_SALE: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_CLOSING_RECLOSED: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_CLOSING_SUMMARY_PDF: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_CLOSING_MONTHLY_PDF: Joi.string().allow('').default(''),
  /** Headless Chromium for the report PDFs WhatsApp carries; unset = text summaries only. */
  PDF_CHROMIUM_PATH: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_DELIVERY_CHECK: Joi.string().allow('').default(''),
  // The free trial's setup instructions (0095; docs/76): a utility template with a URL button. Optional — production
  // does not require it; while it is empty WhatsApp simply cannot carry these instructions, and says so.
  WHATSAPP_TEMPLATE_PORTAL_INSTRUCTIONS: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_TRIAL_REMINDER: Joi.string().allow('').default(''),
  /** The administrators' alert of a portal payment proof (owner, 2026-11-05). Empty: no alert is sent. */
  WHATSAPP_TEMPLATE_PAYMENT_SUBMITTED: Joi.string().allow('').default(''),
  // 0138: the administrators' alerts — no link, no customer or money details; off until Meta approves each.
  WHATSAPP_TEMPLATE_ADMIN_PROOF: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_ADMIN_OVERDUE: Joi.string().allow('').default(''),
  /** 0130: a branch added in the app is ready for activation (`dukan_branch_activation_ready`). Empty: held, not sent. */
  WHATSAPP_TEMPLATE_BRANCH_ACTIVATION: Joi.string().allow('').default(''),
  /** 0131: the free trial started at registration (`dukan_trial_started`). Empty: held, not sent; the trial runs either way. */
  WHATSAPP_TEMPLATE_TRIAL_STARTED: Joi.string().allow('').default(''),
  /** The same message with a signed-in button (owner, 2026-11-15; `dukan_trial_started_v2`). Set: used in its place. */
  WHATSAPP_TEMPLATE_TRIAL_STARTED_LINK: Joi.string().allow('').default(''),
  /** The administrators' WhatsApp numbers for that alert, comma-separated E.164. Kept in the server's environment only. */
  PAYMENT_ALERT_NUMBERS: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_TRIAL_EXPIRED: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_PAID_REMINDER: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_GRACE_STARTED: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_NO_GRACE: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_GRACE_REMINDER: Joi.string().allow('').default(''),
  WHATSAPP_TEMPLATE_GRACE_ENDED: Joi.string().allow('').default(''),

  // ── Email (correction phase, 2026-10-12; messaging/email-channel.ts) ─────
  // "disabled" is the default. "development-log" is refused in production. "resend" needs a key and a sender on a
  // domain with SPF, DKIM and DMARC (docs/64); no provider is connected without TSX-MR's credentials and approval.
  // "smtp" (D181) is Brevo's SMTP relay: port 587, STARTTLS required, TLS 1.2 minimum.
  EMAIL_CHANNEL: Joi.string().valid('disabled', 'development-log', 'resend', 'smtp').default('disabled'),
  // The fallback sender (no-reply@…), and one sender per class; an empty class falls back to EMAIL_FROM.
  EMAIL_FROM: Joi.string().allow('').default(''),
  EMAIL_FROM_VERIFICATION: Joi.string().allow('').default(''),
  EMAIL_FROM_NOTIFICATIONS: Joi.string().allow('').default(''),
  // Configuration only: no report or receipt email is sent (D111).
  EMAIL_FROM_REPORTS: Joi.string().allow('').default(''),
  EMAIL_FROM_RECEIPTS: Joi.string().allow('').default(''),
  EMAIL_REPLY_TO: Joi.string().allow('').default(''),
  SMTP_HOST: Joi.string().hostname().default('smtp-relay.brevo.com'),
  SMTP_PORT: Joi.number().integer().min(1).max(65535).default(587),
  SMTP_USERNAME: Joi.string().allow('').default(''),
  // Secret: server-side configuration only.
  SMTP_PASSWORD: Joi.string().allow('').default(''),
  SMTP_CONNECTION_TIMEOUT_MS: Joi.number().integer().min(1000).max(60_000).default(10_000),
  SMTP_GREETING_TIMEOUT_MS: Joi.number().integer().min(1000).max(60_000).default(10_000),
  SMTP_SOCKET_TIMEOUT_MS: Joi.number().integer().min(1000).max(120_000).default(20_000),
  // The application's own safety limit per UTC day (Brevo's free plan: 300/day) and the part of it kept for
  // essential email (codes); not a reflection of Brevo's own account count.
  EMAIL_DAILY_SAFETY_LIMIT: Joi.number().integer().min(1).max(1_000_000).default(300),
  EMAIL_DAILY_RESERVE: Joi.number().integer().min(0).max(1_000_000).default(50),
  // Staging only (docs/132): the test addresses and @domains real email may reach. Required there with smtp/resend;
  // must be empty in production (email-allowlist.ts).
  EMAIL_ALLOWED_RECIPIENTS: Joi.string().allow('').default(''),
  EMAIL_RECIPIENT_DAILY_LIMIT: Joi.number().integer().min(1).max(1000).default(20),
  // Message records (D181 §7): metadata kept this long, then deleted.
  MESSAGE_LOG_RETENTION_DAYS: Joi.number().integer().min(7).max(730).default(180),
  // Secret: keys the recipient hashes of the message records (32+ characters). No default, deliberately.
  MESSAGING_HASH_KEY: Joi.string().allow('').default(''),
  // Secret: server-side configuration only.
  RESEND_API_KEY: Joi.string().allow('').default(''),
  RESEND_API_BASE_URL: Joi.string().uri({ scheme: ['https', 'http'] }).default('https://api.resend.com'),
  EMAIL_SEND_TIMEOUT_MS: Joi.number().integer().min(1000).max(60_000).default(10_000),

  // ── The Dukan ERP portal (0099; docs/101) ──────────────────────────────────
  // The authenticated portal's origin (https://dukan.tsxmr.com in production), used ONLY to write the one address the
  // portal instructions and the subscription messages carry: <origin>/subscription — generic, with no token and no
  // identifier in it. Never compared with a request: an Origin or Referer header is whatever a client says, and no
  // check rests on one. Empty: no portal message can be sent, and the status says so. Production refuses anything but
  // an https:// origin with no path, and APP_ENV=production anything but https://dukan.tsxmr.com (production-guard.ts).
  PORTAL_ORIGIN: Joi.string().allow('').default(''),
  // Post-Build-4: set only once the portal is published and verified on its real hostname; holds the account-ready message until then.
  PORTAL_LIVE: Joi.string().valid('enabled', 'disabled', '').default(''),
  // 0131: the free trial starts automatically when a self-registration completes (and at a legacy Owner's next sign-in);
  // no setup link and no account-ready message are issued. `disabled` restores the claim flow without a code change.
  AUTOMATIC_TRIAL: Joi.string().valid('enabled', 'disabled').default('enabled'),

  // ── Customer activation (0102; D217) ──────────────────────────────────────
  // "closed": the console's owner setup invitation, and the actions that give a business access, are allowed for test
  // businesses only. "open": for every business. Unset: closed when NODE_ENV=production, open otherwise. The production
  // preflight refuses "open": real customers are activated only once their release requirements are met.
  CUSTOMER_ACTIVATION: Joi.string().valid('closed', 'open').optional(),
  /** D224: deferred WhatsApp verification for test businesses' accounts. Off unless exactly `on`. */
  PHONE_VERIFICATION_DEFERRAL: Joi.string().valid('off', 'on').optional(),

  // File upload foundation.
  UPLOAD_MAX_BYTES: Joi.number().integer().min(1).default(10 * 1024 * 1024),
  UPLOAD_DIR: Joi.string().default('./uploads'),
}).unknown(true);
