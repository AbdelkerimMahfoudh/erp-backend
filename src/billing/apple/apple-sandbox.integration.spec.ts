import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { AppStoreServerAPIClient, Environment, GetTransactionHistoryVersion, ProductType } from '@apple/app-store-server-library';
import { BranchEntitlementService } from '../../entitlement/branch-entitlement.service';
import { appleHistoryFromEnv } from './apple-history';
import { ApplePurchaseService } from './apple-purchase.service';
import { LibraryAppleVerifier } from './apple-verifier';

/**
 * GENUINE Apple integration tests (docs/123 §Testing): they call Apple's sandbox and check real signatures. Nothing
 * here is mocked. They are skipped unless APPLE_SANDBOX_TESTS=1, because they need what only the Account Holder can
 * provide, and purchases only a sandbox tester on a device can make:
 *
 *   APPLE_BUNDLE_ID=mr.tsxmr.dukanerp  APPLE_ENVIRONMENT=Sandbox  APPLE_ROOT_CA_DIR=<folder with AppleRootCA-G3.cer>
 *   APPLE_IAP_KEY_PATH=<.p8>  APPLE_IAP_KEY_ID=…  APPLE_IAP_ISSUER_ID=…
 *   APPLE_SANDBOX_PURCHASE_ID   a sandbox transaction made on a device through the app (purchase)
 *   APPLE_SANDBOX_REPEAT_ID     a second purchase of the same product by the same tester (repeat)
 *   APPLE_SANDBOX_REFUNDED_ID   optional: a sandbox purchase refunded from the device (refund events)
 *   PROVISIONING_ROOT_URL       the dev database the app's dev server used, so the intents exist
 *
 * Compare: `apple-purchase.spec.ts` (unit, verifier and database mocked) and `apple-purchase.mysql.spec.ts`
 * (real MySQL, verifier mocked). Only this file proves Apple's side.
 */
const on = process.env.APPLE_SANDBOX_TESTS === '1';
const suite = on ? describe : describe.skip;
const env = process.env;

suite('Apple sandbox (real Apple, real signatures)', () => {
  jest.setTimeout(60_000);
  const client = on ? new AppStoreServerAPIClient(readFileSync(env.APPLE_IAP_KEY_PATH!, 'utf8'), env.APPLE_IAP_KEY_ID!, env.APPLE_IAP_ISSUER_ID!, env.APPLE_BUNDLE_ID!, Environment.SANDBOX) : (null as never);
  const verifier = on ? new LibraryAppleVerifier() : (null as never);
  const root = on && env.PROVISIONING_ROOT_URL ? new PrismaClient({ datasources: { db: { url: env.PROVISIONING_ROOT_URL } } }) : null;
  const clock = { now: () => new Date() };
  const apple = root ? new ApplePurchaseService(root as never, new BranchEntitlementService(root as never, clock), verifier, clock as never, appleHistoryFromEnv()) : null;
  afterAll(() => root?.$disconnect());

  const signedOf = async (id: string) => (await client.getTransactionInfo(id)).signedTransactionInfo!;

  it('Apple accepts our key and sends a TEST notification', async () => {
    const r = await client.requestTestNotification();
    expect(r.testNotificationToken).toBeTruthy();
  });

  it('purchase: a real sandbox transaction verifies, is a non-renewing product of ours, and carries our token', async () => {
    const t = await verifier.verifyTransaction(await signedOf(env.APPLE_SANDBOX_PURCHASE_ID!));
    expect(t.productId).toMatch(/^mr\.tsxmr\.dukanerp\./);
    expect(t.environment).toBe('Sandbox');
    expect(t.appAccountToken).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a tampered signature is refused', async () => {
    const jws = await signedOf(env.APPLE_SANDBOX_PURCHASE_ID!);
    const [h, p, s] = jws.split('.');
    await expect(verifier.verifyTransaction([h, p, s.slice(0, -4) + 'AAAA'].join('.'))).rejects.toThrow();
  });

  it('history: Apple returns both purchases of the same product under NON_RENEWABLE (what the device may not)', async () => {
    const r = await client.getTransactionHistory(env.APPLE_SANDBOX_PURCHASE_ID!, null, { productTypes: [ProductType.NON_RENEWABLE] }, GetTransactionHistoryVersion.V2);
    const ids = await Promise.all((r.signedTransactions ?? []).map(async (s) => (await verifier.verifyTransaction(s)).transactionId));
    expect(ids).toEqual(expect.arrayContaining([env.APPLE_SANDBOX_PURCHASE_ID, env.APPLE_SANDBOX_REPEAT_ID]));
  });

  (env.PROVISIONING_ROOT_URL ? it : it.skip)('recovery and repeat: each real transaction grants once on the dev database, however often it is delivered', async () => {
    for (const id of [env.APPLE_SANDBOX_PURCHASE_ID!, env.APPLE_SANDBOX_REPEAT_ID!]) {
      const t = await verifier.verifyTransaction(await signedOf(id));
      const first = await apple!.recordTransaction(t);
      const again = await apple!.recordTransaction(t);
      expect(first.status).toBe('granted');
      expect(again).toMatchObject({ status: 'granted', fresh: false });
      expect(await root!.branchPeriod.count({ where: { appleTransactionId: id } })).toBe(1);
    }
  });

  (env.APPLE_SANDBOX_REFUNDED_ID ? it : it.skip)('refund: Apple reports the refunded sandbox purchase as revoked', async () => {
    const t = await verifier.verifyTransaction(await signedOf(env.APPLE_SANDBOX_REFUNDED_ID!));
    expect(t.revocationDate).toBeInstanceOf(Date);
    const refunds = await client.getRefundHistory(env.APPLE_SANDBOX_REFUNDED_ID!, null);
    expect(refunds.signedTransactions?.length).toBeGreaterThan(0);
  });
});
