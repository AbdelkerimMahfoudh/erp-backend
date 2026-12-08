import { readFileSync } from 'node:fs';
import { AppStoreServerAPIClient, Environment, GetTransactionHistoryVersion, ProductType } from '@apple/app-store-server-library';

export const APPLE_HISTORY = Symbol('APPLE_HISTORY');

/**
 * Apple's own record of a customer's purchases (App Store Server API, Get Transaction History v2, NON_RENEWABLE).
 *
 * Needed because StoreKit on the device is not a complete record for non-renewing subscriptions: `currentEntitlements`
 * holds only the latest transaction of each product, and `Transaction.all` does not list them (Apple documentation,
 * checked 2026-12-08; docs/123 §Restore). Returns the signed transactions as Apple sent them; each is verified before use.
 */
export interface AppleHistory {
  /** Every non-renewing transaction of the customer who made `anyTransactionId`, oldest first. */
  signedTransactionsOf(anyTransactionId: string): Promise<string[]>;
}

/**
 * Configured by `APPLE_IAP_KEY_PATH` (the .p8 In-App Purchase key), `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID`,
 * `APPLE_BUNDLE_ID` and `APPLE_ENVIRONMENT`. Returns null when not configured: restore then relies on the app's own
 * transactions and our records.
 */
export function appleHistoryFromEnv(env: NodeJS.ProcessEnv = process.env): AppleHistory | null {
  const { APPLE_IAP_KEY_PATH: keyPath, APPLE_IAP_KEY_ID: keyId, APPLE_IAP_ISSUER_ID: issuerId, APPLE_BUNDLE_ID: bundleId } = env;
  if (!keyPath || !keyId || !issuerId || !bundleId) return null;
  const environment = env.APPLE_ENVIRONMENT === 'Production' ? Environment.PRODUCTION : Environment.SANDBOX;
  const client = new AppStoreServerAPIClient(readFileSync(keyPath, 'utf8'), keyId, issuerId, bundleId, environment);
  return {
    async signedTransactionsOf(anyTransactionId: string) {
      const out: string[] = [];
      let revision: string | null = null;
      // Pages of 20; a business's history is short, the cap only guards against a loop.
      for (let page = 0; page < 50; page++) {
        const r = await client.getTransactionHistory(anyTransactionId, revision, { productTypes: [ProductType.NON_RENEWABLE] }, GetTransactionHistoryVersion.V2);
        out.push(...(r.signedTransactions ?? []));
        if (!r.hasMore || !r.revision) break;
        revision = r.revision;
      }
      return out;
    },
  };
}
