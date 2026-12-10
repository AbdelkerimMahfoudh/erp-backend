/** Longest Sandbox access a store can hold on production, from now (App Review needs days, not months). */
export const SANDBOX_MAX_DAYS_DEFAULT = 14;

/**
 * How a transaction grants (docs/123 §4.5). On a development or staging server (`APPLE_ENVIRONMENT=Sandbox`) a Sandbox
 * purchase is the real thing under test: it grants paid time like production would. On the production server a Sandbox
 * purchase (App Review, TestFlight) costs nothing, so it grants **Sandbox access** only: `sandbox_until`, capped at
 * `APPLE_SANDBOX_MAX_DAYS` from now, never paid time. Production refuses Sandbox altogether unless APPLE_ACCEPT_SANDBOX=1.
 */
export function grantMode(environment: string, now: Date, env: NodeJS.ProcessEnv = process.env): { kind: 'paid' } | { kind: 'sandbox'; maxUntil: Date } | { kind: 'refused' } {
  if (env.APPLE_ENVIRONMENT !== 'Production' || environment !== 'Sandbox') return { kind: 'paid' };
  if (env.APPLE_ACCEPT_SANDBOX !== '1') return { kind: 'refused' };
  const days = Number(env.APPLE_SANDBOX_MAX_DAYS) > 0 ? Number(env.APPLE_SANDBOX_MAX_DAYS) : SANDBOX_MAX_DAYS_DEFAULT;
  return { kind: 'sandbox', maxUntil: new Date(now.getTime() + days * 86_400_000) };
}

/** True on the production server when App Review's Sandbox purchases are accepted: Sandbox coverage then counts for Sandbox seats. */
export function sandboxCoverageApplies(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.APPLE_ENVIRONMENT === 'Production' && env.APPLE_ACCEPT_SANDBOX === '1';
}
