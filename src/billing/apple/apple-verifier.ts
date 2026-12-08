import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Environment, SignedDataVerifier, VerificationException, type JWSTransactionDecodedPayload } from '@apple/app-store-server-library';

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
 */
export class LibraryAppleVerifier implements AppleVerifier {
  private readonly verifier: SignedDataVerifier | null;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const bundleId = env.APPLE_BUNDLE_ID;
    const dir = env.APPLE_ROOT_CA_DIR;
    const environment = env.APPLE_ENVIRONMENT === 'Production' ? Environment.PRODUCTION : Environment.SANDBOX;
    const appAppleId = env.APPLE_APP_APPLE_ID ? Number(env.APPLE_APP_APPLE_ID) : undefined;
    if (!bundleId || !dir || (environment === Environment.PRODUCTION && !appAppleId)) {
      this.verifier = null;
      return;
    }
    const roots = readdirSync(dir).filter((f) => f.endsWith('.cer')).map((f) => readFileSync(join(dir, f)));
    this.verifier = roots.length ? new SignedDataVerifier(roots, true, environment, bundleId, appAppleId) : null;
  }

  private ready(): SignedDataVerifier {
    if (!this.verifier) throw new ServiceUnavailableException('apple_purchases_not_configured');
    return this.verifier;
  }

  async verifyTransaction(jws: string): Promise<VerifiedTransaction> {
    try {
      return toVerified(await this.ready().verifyAndDecodeTransaction(jws));
    } catch (e) {
      if (e instanceof VerificationException) throw new BadRequestException('apple_signature_invalid');
      throw e;
    }
  }

  async verifyNotification(signedPayload: string): Promise<VerifiedNotification> {
    try {
      const v = this.ready();
      const n = await v.verifyAndDecodeNotification(signedPayload);
      const signed = n.data?.signedTransactionInfo;
      return {
        notificationUUID: String(n.notificationUUID),
        notificationType: String(n.notificationType),
        subtype: n.subtype ? String(n.subtype) : null,
        environment: String(n.data?.environment ?? 'Unknown'),
        transaction: signed ? toVerified(await v.verifyAndDecodeTransaction(signed)) : null,
      };
    } catch (e) {
      if (e instanceof VerificationException) throw new BadRequestException('apple_signature_invalid');
      throw e;
    }
  }
}
