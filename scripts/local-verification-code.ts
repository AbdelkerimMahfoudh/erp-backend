// ===========================================================================
// Read the latest verification code for ONE contact on a LOCAL database.
//
//   npx ts-node scripts/local-verification-code.ts <email-or-number>
//
// Local development sends no email or WhatsApp: codes go to the development
// outbox. This is the local twin of scripts/staging-verification-code.ts, with
// the same rules: one contact you already named, never a list, and it refuses
// anywhere but a database on this machine (scripts/local-guard.ts).
// ===========================================================================

import { config as loadEnv } from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { recoverOtp } from '../src/platform/otp-hash';
import { assertLocalDevelopment } from './local-guard';

loadEnv({ path: '.env', override: true });

async function main() {
  assertLocalDevelopment();

  const raw = process.argv[2]?.trim();
  if (!raw) throw new Error('Usage: npx ts-node scripts/local-verification-code.ts <email-or-number>');

  const destination = raw.includes('@')
    ? raw.toLowerCase()
    : (await import('../src/auth/identifier')).normalisePhone(raw) ?? raw;

  const prisma = new PrismaClient();
  try {
    const row = await prisma.contactVerification.findFirst({
      where: { destination, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) {
      console.log('No unexpired unused code for that contact.');
      return;
    }
    const code = recoverOtp(destination, row.codeHash, row.hashVersion, process.env.OTP_PEPPER?.trim() || null);
    if (!code) {
      console.log('A code exists but could not be re-derived (is OTP_PEPPER the one the API ran with?).');
      return;
    }
    console.log(`\n  contact : ${destination}\n  code    : ${code}\n  expires : ${row.expiresAt.toISOString()}\n`);
    console.log('  Local development: nothing was sent by email or WhatsApp.\n');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
