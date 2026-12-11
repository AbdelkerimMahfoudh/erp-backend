// ===========================================================================
// Labelled TEST businesses for checking Plans on a phone (docs/131).
// LOCAL DATABASE ONLY (scripts/local-guard.ts).
//
//   npx ts-node scripts/local-billing-fixtures.ts            # lists what it would make
//   npx ts-node scripts/local-billing-fixtures.ts --apply    # asks for one password, then makes them
//
// Every business is named "[TEST - simulated Apple] …": its Apple purchases are SIMULATED, never bought from Apple, and its Owner signs in with
// <scenario>@fixtures.dukan.test and the password you type (or FIXTURE_OWNER_PASSWORD).
// Nothing here writes a billing row by hand: registration, contact
// verification, Apple purchases, refunds and reversals all go through the real
// services. Only Apple's signature is skipped: the verifier hands the service
// the transaction it would have verified, exactly as the MySQL specs do. Every
// transaction is marked Sandbox. A business that already exists is left alone.
// ===========================================================================

import { config as loadEnv } from 'dotenv';
loadEnv({ path: '.env', override: true });
process.env.APPLE_SEATS_ENABLED = '1';

import { NestFactory } from '@nestjs/core';
import { createInterface } from './fixture-support';
import { assertLocalDevelopment } from './local-guard';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { RegistrationService } from '../src/platform/registration.service';
import { RegistrationContinuationService } from '../src/platform/registration-continuation.service';
import { recoverOtp } from '../src/platform/otp-hash';
import { startAutomaticTrialTx } from '../src/platform/trial/automatic-trial';
import { PlatformAuditService } from '../src/platform/platform-audit.service';
import { AppConfigService } from '../src/common/config/app-config.service';
import { BranchEntitlementService } from '../src/entitlement/branch-entitlement.service';
import { EntitlementService } from '../src/entitlement/entitlement.service';
import { ApplePurchaseService } from '../src/billing/apple/apple-purchase.service';
import type { VerifiedTransaction } from '../src/billing/apple/apple-verifier';
import { seatProductId, storeProductId } from '../src/billing/apple-products';
import { binToUuid } from '../src/common/utils/uuid.util';

const APPLY = process.argv.includes('--apply');
const DAY = 86_400_000;

interface Scenario {
  key: string;
  name: string;
  expect: string;
}

const SCENARIOS: Scenario[] = [
  { key: 't1-paid', name: '[TEST - simulated Apple] 1 Paid 3 months', expect: 'Paid for 3 months in one piece; seats offered.' },
  { key: 't2-split', name: '[TEST - simulated Apple] 2 Split coverage', expect: 'Paid month 1 / Not paid month 2 (refunded) / Paid month 3.' },
  { key: 't3-reversed', name: '[TEST - simulated Apple] 3 Refund reversed', expect: 'Month 2 refunded then reversed: one continuous range again; purchase list shows restored dates.' },
  { key: 't4-gap-today', name: '[TEST - simulated Apple] 4 Inside a gap', expect: 'Trial long over; today falls in a refunded month: store read-only now, paid again in about 4 weeks.' },
  { key: 't5-ends-soon', name: '[TEST - simulated Apple] 5 Renews soon', expect: 'Trial ended 25 days ago, then one paid month: renewal reminder, ends in about 5 days.' },
  { key: 't6-held-seat', name: '[TEST - simulated Apple] 6 Held seat', expect: 'A 3-month seat bought, then store month 3 refunded: the seat is held, not started.' },
  { key: 't7-seat', name: '[TEST - simulated Apple] 7 Active seat', expect: 'Store paid 3 months with one 1-month seat running.' },
];

async function readPassword(): Promise<string> {
  const fromEnv = process.env.FIXTURE_OWNER_PASSWORD;
  if (fromEnv && fromEnv.length >= 8) return fromEnv;
  if (fromEnv) throw new Error('FIXTURE_OWNER_PASSWORD is too short (8 characters minimum).');
  const rl = createInterface();
  try {
    const answer = await rl.question('Password for every [TEST] Owner (8+ characters, not one you use elsewhere): ');
    if (!answer || answer.length < 8) throw new Error('Refusing: password too short.');
    return answer;
  } finally {
    rl.close();
  }
}

/**
 * Makes the labelled businesses on the database `guard` approves. Run directly, this file uses the local guard only;
 * scripts/staging-billing-fixtures.ts is the one other caller, with its own staging guard (docs/132).
 */
export async function runBillingFixtures(guard: () => string, title: string, idPrefix = 'local', emailDomain = 'fixtures.dukan.test'): Promise<void> {
  const database = guard();
  console.log(`\n  ${title} — ${database}${APPLY ? '' : '   (dry run)'}\n`);

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const prisma = app.get(PrismaService);
  const registration = app.get(RegistrationService);
  const continuation = app.get(RegistrationContinuationService);
  const business = app.get(EntitlementService);
  const config = app.get(AppConfigService);
  const audit = app.get(PlatformAuditService);
  /** Scenarios whose 7-day trial started this many days ago (see verifyWithTrialAt). */
  const TRIAL_DAYS_AGO: Record<string, number> = { 't4-gap-today': 40, 't5-ends-soon': 32 };

  let seq = 0;
  /** The purchase services on a clock of our choosing, so a scenario can start in the past. */
  function servicesAt(at: Date) {
    const clock = { now: () => at };
    const signed = new Map<string, VerifiedTransaction>();
    const verifier = { verifyTransaction: async (j: string) => signed.get(j)!, verifyNotification: async () => { throw new Error('unused'); } };
    const branches = new BranchEntitlementService(prisma, clock, business);
    const apple = new ApplePurchaseService(prisma, branches, verifier as never, clock);
    const tx = (token: string, productId: string): VerifiedTransaction => {
      const id = `9900${Date.now()}${seq++}`;
      return { transactionId: id, originalTransactionId: id, productId, appAccountToken: token, purchaseDate: at, environment: 'Sandbox' };
    };
    return { apple, tx };
  }

  type Biz = { id: Buffer; owner: string; store: string };

  async function buyStoreMonth(b: Biz, at: Date): Promise<string> {
    const { apple, tx } = servicesAt(at);
    const product = storeProductId('electronics', 1);
    const { appAccountToken } = await apple.createIntent(b.id, b.owner, product, { kind: 'store', branchId: b.store });
    const t = tx(appAccountToken, product);
    const r = await apple.recordTransaction(t);
    if (r.status !== 'granted') throw new Error(`store purchase not granted: ${r.status} ${r.rejectReason ?? ''}`);
    return t.transactionId;
  }

  /**
   * t4 and t5 need a business whose free trial ended weeks ago. The trial normally starts at the moment the Owner's
   * contact is verified, so for these two the automatic start is held back during verification and the SAME function
   * (startAutomaticTrialTx) is then called with the past date. Only this script's in-process config is touched.
   */
  async function verifyWithTrialAt(issuedToken: string, code: string, companyId: Buffer, ownerId: Buffer, trialAt: Date) {
    // An own property shadows the class getter; deleting it restores the getter.
    Object.defineProperty(config, 'automaticTrial', { get: () => false, configurable: true });
    try {
      const done = await continuation.complete(issuedToken, code);
      if (!done.ok) throw new Error(`verification failed: ${done.reason}`);
    } finally {
      delete (config as unknown as Record<string, unknown>).automaticTrial;
    }
    const started = await prisma.$transaction((tx) =>
      startAutomaticTrialTx(tx, { companyId, ownerUserId: ownerId, now: () => trialAt, source: 'registration', audit }),
    );
    if (!started.started) throw new Error(`backdated trial not started: ${started.reason}`);
  }

  async function make(s: Scenario, password: string): Promise<Biz> {
    const email = `${s.key}@${emailDomain}`;
    const made = await registration.register({
      idempotencyKey: `${idPrefix}-fixture-${email}`, ownerName: `Test Owner ${s.key}`, businessName: s.name,
      // As the app's own signup does (registration-flow.service): eligible for the free trial, which starts
      // automatically when the Owner's contact is verified below (0131). Without it the business stays pending
      // and the app shows "access closed" whatever its stores have paid.
      branchName: 'Main Store', email, password, language: 'en', trialEligible: true,
    } as never);
    const id = Buffer.from(made.companyId.replace(/-/g, ''), 'hex');
    const ownerId = Buffer.from(made.ownerUserId.replace(/-/g, ''), 'hex');

    // The Owner's email, verified through the real challenge (the code is recovered from the dev outbox's hash).
    const issued = await continuation.issue(id, ownerId);
    const started = await continuation.startChallenge(issued.token, 'en');
    if (!started.ok) throw new Error(`could not start verification: ${started.reason}`);
    const row = await prisma.contactVerification.findFirstOrThrow({ where: { destination: email, consumedAt: null }, orderBy: { createdAt: 'desc' } });
    const code = recoverOtp(email, row.codeHash, row.hashVersion, process.env.OTP_PEPPER?.trim() || null);
    if (!code) throw new Error('could not recover the verification code');
    const trialAt = TRIAL_DAYS_AGO[s.key];
    if (trialAt === undefined) {
      const done = await continuation.complete(issued.token, code);
      if (!done.ok) throw new Error(`verification failed: ${done.reason}`);
    } else {
      await verifyWithTrialAt(issued.token, code, id, ownerId, new Date(Date.now() - trialAt * DAY));
    }
    await prisma.authSession.updateMany({ where: { userId: ownerId, revokedAt: null }, data: { revokedAt: new Date() } });

    const store = (await prisma.branch.findFirstOrThrow({ where: { companyId: id, type: 'store' } })).id;
    return { id, owner: binToUuid(ownerId), store: binToUuid(store) };
  }

  async function apply(s: Scenario, b: Biz): Promise<void> {
    const now = new Date();
    switch (s.key) {
      case 't1-paid':
        for (let i = 0; i < 3; i++) await buyStoreMonth(b, now);
        return;
      case 't2-split':
      case 't3-reversed': {
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push(await buyStoreMonth(b, now));
        const { apple } = servicesAt(now);
        await apple.recordRefund(ids[1], now, now);
        if (s.key === 't3-reversed') await apple.recordRefundReversed(ids[1], new Date(now.getTime() + 1000));
        return;
      }
      case 't4-gap-today': {
        // Trial from day −40 to −33; months bought on day −40 follow it: −33..−3, −3..+28 (refunded), +28..+59.
        const t0 = new Date(now.getTime() - 40 * DAY);
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push(await buyStoreMonth(b, t0));
        await servicesAt(t0).apple.recordRefund(ids[1], t0, t0);
        return;
      }
      case 't5-ends-soon':
        // Trial from day −32 to −25; one month bought on day −32 runs −25..about +5.
        await buyStoreMonth(b, new Date(now.getTime() - 32 * DAY));
        return;
      case 't6-held-seat': {
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push(await buyStoreMonth(b, now));
        const { apple, tx } = servicesAt(now);
        const { appAccountToken } = await apple.createIntent(b.id, b.owner, seatProductId(3), { kind: 'seat', branchId: b.store });
        await apple.recordRefund(ids[2], now, now); // paid end moves back to month 2: a 3-month seat no longer fits
        const r = await apple.recordTransaction(tx(appAccountToken, seatProductId(3)));
        if (r.rejectReason !== 'seat_coverage_changed') throw new Error(`expected a held seat, got ${r.status} ${r.rejectReason ?? ''}`);
        return;
      }
      case 't7-seat': {
        for (let i = 0; i < 3; i++) await buyStoreMonth(b, now);
        const { apple, tx } = servicesAt(now);
        const { appAccountToken } = await apple.createIntent(b.id, b.owner, seatProductId(1), { kind: 'seat', branchId: b.store });
        const r = await apple.recordTransaction(tx(appAccountToken, seatProductId(1)));
        if (r.status !== 'granted') throw new Error(`seat not granted: ${r.status} ${r.rejectReason ?? ''}`);
        return;
      }
    }
  }

  try {
    const password = APPLY ? await readPassword() : '';
    for (const s of SCENARIOS) {
      const email = `${s.key}@${emailDomain}`;
      const exists = await prisma.user.findFirst({ where: { email }, select: { id: true } });
      const label = `  ${s.name.padEnd(44)} ${email.padEnd(36)}`;
      if (exists) { console.log(`${label} already present — left alone`); continue; }
      if (!APPLY) { console.log(`${label} would be made: ${s.expect}`); continue; }
      const b = await make(s, password);
      await apply(s, b);
      console.log(`${label} made — ${s.expect}`);
    }
    if (!APPLY) console.log('\n  Nothing was written. Pass --apply to make them.\n');
    else console.log('\n  Sign in with the email shown and the password you typed. Every purchase is a Sandbox test row.\n');
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  runBillingFixtures(assertLocalDevelopment, 'local billing fixtures').catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
