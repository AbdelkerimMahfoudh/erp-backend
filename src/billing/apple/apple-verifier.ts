import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Environment, SignedDataVerifier, VerificationException, VerificationStatus, type JWSTransactionDecodedPayload } from '@apple/app-store-server-library';

export const APPLE_VERIFIER = Symbol('APPLE_VERIFIER');

/** The fields of a signed transaction the server acts on, after its signature has been checked. */
export interface VerifiedTransaction {
  transactionId: string;
  originalTransactionId: string;
  productId: string;
  appAccountToken?: string | null;
  purchaseDate: Date;
  revocationDate?: Date | null;
  environment: string;
}

export interface VerifiedNotification {
  notificationUUID: string;
  notificationType: string;
  subtype?: string | null;
  environment: string;
  /** When Apple signed it: orders a refund and its reversal when they arrive out of order (0143). */
  signedDate?: Date | null;
  transaction?: VerifiedTransaction | null;
}

export interface AppleVerifier {
  verifyTransaction(jws: string): Promise<VerifiedTransaction>;
  verifyNotification(signedPayload: string): Promise<VerifiedNotification>;
}

export function toVerified(p: JWSTransactionDecodedPayload): VerifiedTransaction {
  if (!p.transactionId || !p.productId || !p.purchaseDate) throw new BadRequestException('apple_transaction_incomplete');
  return {
    transactionId: p.transactionId,
    originalTransactionId: p.originalTransactionId ?? p.transactionId,
    productId: p.productId,
    appAccountToken: p.appAccountToken ?? null,
    purchaseDate: new Date(p.purchaseDate),
    revocationDate: p.revocationDate ? new Date(p.revocationDate) : null,
    environment: String(p.environment ?? 'Unknown'),
  };
}

/**
 * Apple's own verification (App Store Server Library): the JWS chain must lead to an Apple root certificate, and the
 * bundle ID and environment must be ours. Configured by environment:
 *
 * - `APPLE_BUNDLE_ID` (e.g. mr.tsxmr.dukanerp), `APPLE_APP_APPLE_ID` (numeric, required in Production);
 * - `APPLE_ENVIRONMENT`: `Sandbox` (default) or `Production`;
 * - `APPLE_ROOT_CA_DIR`: a folder holding Apple's root certificates (AppleRootCA-G3.cer, from apple.com/certificateauthority).
 *
 * Without configuration it refuses every purchase (503), so a server that was never set up grants nothing.
 *
 * - `APPLE_ACCEPT_SANDBOX=1` (Production only): App Review buys with sandbox accounts against the production server, so
 *   a Sandbox-signed transaction is also verified (with Apple's sandbox settings). The purchase service grants it
 *   Sandbox access only (`sandbox_until`, capped; never paid time — docs/123 §4.5).
 */
export class LibraryAppleVerifier implements AppleVerifier {
  private readonly verifiers: SignedDataVerifier[] = [];

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const bundleId = env.APPLE_BUNDLE_ID;
    const dir = env.APPLE_ROOT_CA_DIR;
    const environment = env.APPLE_ENVIRONMENT === 'Production' ? Environment.PRODUCTION : Environment.SANDBOX;
    const appAppleId = env.APPLE_APP_APPLE_ID ? Number(env.APPLE_APP_APPLE_ID) : undefined;
    if (!bundleId || !dir || (environment === Environment.PRODUCTION && !appAppleId)) return;
    const roots = readdirSync(dir).filter((f) => f.endsWith('.cer')).map((f) => readFileSync(join(dir, f)));
    if (!roots.length) return;
    this.verifiers.push(new SignedDataVerifier(roots, true, environment, bundleId, appAppleId));
    if (environment === Environment.PRODUCTION && env.APPLE_ACCEPT_SANDBOX === '1') this.verifiers.push(new SignedDataVerifier(roots, true, Environment.SANDBOX, bundleId));
  }

  /** Tries the configured environment first, then Sandbox when accepted; only a wrong environment moves on. */
  private async each<T>(run: (v: SignedDataVerifier) => Promise<T>): Promise<T> {
    if (!this.verifiers.length) throw new ServiceUnavailableException('apple_purchases_not_configured');
    for (let i = 0; ; i++) {
      try {
        return await run(this.verifiers[i]);
      } catch (e) {
        if (e instanceof VerificationException && e.status === VerificationStatus.INVALID_ENVIRONMENT && i + 1 < this.verifiers.length) continue;
        throw e;
      }
    }
  }

  async verifyTransaction(jws: string): Promise<VerifiedTransaction> {
    try {
      return toVerified(await this.each((v) => v.verifyAndDecodeTransaction(jws)));
    } catch (e) {
      if (e instanceof VerificationException) throw new BadRequestException('apple_signature_invalid');
      throw e;
    }
  }

  async verifyNotification(signedPayload: string): Promise<VerifiedNotification> {
    try {
      const n = await this.each((v) => v.verifyAndDecodeNotification(signedPayload));
      const signed = n.data?.signedTransactionInfo;
      return {
        notificationUUID: String(n.notificationUUID),
        notificationType: String(n.notificationType),
        subtype: n.subtype ? String(n.subtype) : null,
        environment: String(n.data?.environment ?? 'Unknown'),
        signedDate: n.signedDate ? new Date(n.signedDate) : null,
        transaction: signed ? toVerified(await this.each((v) => v.verifyAndDecodeTransaction(signed))) : null,
      };
    } catch (e) {
      if (e instanceof VerificationException) throw new BadRequestException('apple_signature_invalid');
      throw e;
    }
  }
}
