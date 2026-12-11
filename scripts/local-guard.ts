// ===========================================================================
// The guard every LOCAL-ONLY test helper runs first (docs/131).
//
// A helper that reads verification codes or writes test businesses must never
// touch staging or production. It runs only when ALL of these hold:
//
//   - APP_ENV is unset or "development";
//   - NODE_ENV is not "production";
//   - every database URL it could use points at this machine.
// ===========================================================================

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function assertLocalDevelopment(env: NodeJS.ProcessEnv = process.env): string {
  const appEnv = (env.APP_ENV ?? '').trim().toLowerCase();
  if (appEnv !== '' && appEnv !== 'development') {
    throw new Error(`APP_ENV is "${appEnv}". This helper runs on a local development database only.`);
  }
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') {
    throw new Error('NODE_ENV is "production". This helper runs on a local development database only.');
  }
  let database = '';
  for (const key of ['DATABASE_URL', 'APP_DATABASE_URL']) {
    const raw = env[key];
    if (!raw) continue;
    const url = new URL(raw);
    if (!LOCAL_HOSTS.has(url.hostname)) {
      throw new Error(`${key} points at "${url.hostname}", not this machine. Refusing.`);
    }
    database ||= `${url.hostname}:${url.port || '3306'}${url.pathname}`;
  }
  if (!database) throw new Error('DATABASE_URL is not set.');
  return database;
}
