// ===========================================================================
// STAGING ONLY (docs/132): finish a pending registration for one named contact, through the real continuation
// (issue → challenge → code → complete), so a tester stuck outside the code screen can sign in. The automatic trial
// starts exactly as it would in the app. Same guard as the staging fixtures.
//
//   compose --profile tools run --rm --no-deps -e STAGING_FIXTURES_CONFIRM=phonestore_staging \
//     tools npx ts-node --transpile-only scripts/staging-complete-registration.ts +222XXXXXXXX
// ===========================================================================

import { NestFactory } from '@nestjs/core';
import { assertStagingFixtures } from './staging-billing-fixtures';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { RegistrationContinuationService } from '../src/platform/registration-continuation.service';
import { recoverOtp } from '../src/platform/otp-hash';

async function main(): Promise<void> {
  const contact = (process.argv[2] ?? '').trim();
  if (!contact) throw new Error('Name one contact: a +E.164 number or an email.');
  assertStagingFixtures();
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const prisma = app.get(PrismaService);
    const continuation = app.get(RegistrationContinuationService);
    const owner = await prisma.user.findFirst({
      where: contact.includes('@') ? { email: contact.toLowerCase() } : { phone: contact },
      select: { id: true, companyId: true },
    });
    if (!owner) throw new Error('No account for that contact.');
    const issued = await continuation.issue(owner.companyId, owner.id);
    const started = await continuation.startChallenge(issued.token, 'en');
    if (!started.ok) throw new Error(`could not start verification: ${started.reason}`);
    const row = await prisma.contactVerification.findFirstOrThrow({
      where: { destination: started.destination, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    const code = recoverOtp(started.destination, row.codeHash, row.hashVersion, process.env.OTP_PEPPER?.trim() || null);
    if (!code) throw new Error('could not recover the code');
    const done = await continuation.complete(issued.token, code);
    if (!done.ok) throw new Error(`verification failed: ${done.reason}`);
    console.log(`  verified: …${contact.slice(-4)} — sign in with the password chosen at sign-up.`);
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
