import { AllowlistEmailChannel, assertAllowlistFor, isAllowed, parseAllowlist } from './email-allowlist';
import type { EmailChannel, EmailMessage } from './email-channel';

describe('EMAIL_ALLOWED_RECIPIENTS (staging email confinement; docs/132)', () => {
  const message = (to: string): EmailMessage => ({ to, template: 'verification_code' as never, language: 'en', variables: {}, idempotencyKey: 'k' });

  it('matches exact addresses and whole domains, case-insensitively', () => {
    const list = parseAllowlist(' Tester@Example.com , @dukan.test ');
    expect(isAllowed(list, 'tester@example.com')).toBe(true);
    expect(isAllowed(list, 'TESTER@example.com')).toBe(true);
    expect(isAllowed(list, 'anyone@dukan.test')).toBe(true);
    expect(isAllowed(list, 'other@example.com')).toBe(false);
    expect(isAllowed(list, 'x@sub.dukan.test')).toBe(false);
    expect(isAllowed(list, 'x@notdukan.test')).toBe(false);
  });

  it('refuses a malformed entry', () => {
    expect(() => parseAllowlist('example.com')).toThrow('neither an address nor an @domain');
  });

  it('staging with a real channel must name recipients; production must name none', () => {
    expect(() => assertAllowlistFor('staging', true, '')).toThrow('required on staging');
    expect(() => assertAllowlistFor('staging', true, 'a@b.c')).not.toThrow();
    expect(() => assertAllowlistFor('production', true, 'a@b.c')).toThrow('must be empty in production');
    expect(() => assertAllowlistFor('production', true, '')).not.toThrow();
    expect(() => assertAllowlistFor('', true, '')).not.toThrow();
  });

  it('a recipient off the list never reaches the provider', async () => {
    const sent: string[] = [];
    const inner: EmailChannel = {
      name: 'smtp',
      isEnabled: true,
      send: async (m) => {
        sent.push(m.to);
        return { status: 'accepted', providerMessageId: null, provider: 'smtp' };
      },
    };
    const channel = new AllowlistEmailChannel(inner, 'tester@example.com');
    await expect(channel.send(message('stranger@example.com'))).resolves.toMatchObject({ status: 'failed', reason: 'rejected' });
    await expect(channel.send(message('tester@example.com'))).resolves.toMatchObject({ status: 'accepted' });
    expect(sent).toEqual(['tester@example.com']);
  });
});
