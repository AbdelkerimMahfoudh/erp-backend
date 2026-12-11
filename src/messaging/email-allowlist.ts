import type { DeliveryResult } from './whatsapp-channel';
import type { EmailChannel, EmailMessage } from './email-channel';

/**
 * Who a non-production environment may email (staging; docs/132).
 *
 * `EMAIL_ALLOWED_RECIPIENTS` is a comma-separated list of exact addresses (`tester@example.com`) and whole domains
 * (`@example.com`). Empty means no filter, which only production may have: a staging server that sends real email must
 * name its test recipients, or it refuses to start ({@link assertAllowlistFor}).
 */
export function parseAllowlist(raw: string | undefined | null): { addresses: Set<string>; domains: Set<string> } {
  const addresses = new Set<string>();
  const domains = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith('@')) {
      if (entry.length > 1) domains.add(entry.slice(1));
    } else if (entry.includes('@')) {
      addresses.add(entry);
    } else {
      throw new Error(`EMAIL_ALLOWED_RECIPIENTS: "${part.trim()}" is neither an address nor an @domain.`);
    }
  }
  return { addresses, domains };
}

export function isAllowed(list: { addresses: Set<string>; domains: Set<string> }, to: string): boolean {
  const address = to.trim().toLowerCase();
  if (list.addresses.has(address)) return true;
  const at = address.lastIndexOf('@');
  return at > 0 && list.domains.has(address.slice(at + 1));
}

/** A real channel outside production must have an allowlist; production never has one. */
export function assertAllowlistFor(appEnv: string, realChannel: boolean, raw: string | undefined | null): void {
  const env = (appEnv ?? '').trim().toLowerCase();
  const list = parseAllowlist(raw);
  const empty = list.addresses.size === 0 && list.domains.size === 0;
  if (env === 'production' && !empty) {
    throw new Error('EMAIL_ALLOWED_RECIPIENTS must be empty in production: it would silently drop real customers’ email.');
  }
  if (env === 'staging' && realChannel && empty) {
    throw new Error('EMAIL_ALLOWED_RECIPIENTS is required on staging with a real email channel: name the test recipients.');
  }
}

/** Refuses, without contacting the provider or spending the daily quota, any recipient not on the list. */
export class AllowlistEmailChannel implements EmailChannel {
  private readonly list: { addresses: Set<string>; domains: Set<string> };

  constructor(
    private readonly inner: EmailChannel,
    raw: string,
  ) {
    this.list = parseAllowlist(raw);
  }

  get name(): string {
    return this.inner.name;
  }

  get isEnabled(): boolean {
    return this.inner.isEnabled;
  }

  async send(message: EmailMessage): Promise<DeliveryResult> {
    if (!isAllowed(this.list, message.to)) {
      return { status: 'failed', reason: 'rejected', detail: 'recipient not on EMAIL_ALLOWED_RECIPIENTS', provider: this.inner.name };
    }
    return this.inner.send(message);
  }
}
