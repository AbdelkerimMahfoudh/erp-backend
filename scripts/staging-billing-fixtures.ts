// ===========================================================================
// The labelled "[TEST - simulated Apple] …" businesses of local-billing-fixtures.ts, on the STAGING database
// (docs/132). The scenarios, services and labels are the same; only the guard differs. Run inside staging's tools
// container, never anywhere else:
//
//   deploy/staging/compose --profile tools run --rm --no-deps -e STAGING_FIXTURES_CONFIRM=phonestore_staging \
//     tools npx ts-node --transpile-only scripts/staging-billing-fixtures.ts [--apply]
//
// Their purchases are SIMULATED (no Apple signature, marked Sandbox): they are not real Sandbox purchases.
// ===========================================================================

import { runBillingFixtures } from './local-billing-fixtures';

const STAGING_DB = 'phonestore_staging';

/** Refuses unless this is staging's own API environment, pointed at staging's own database, and confirmed by name. */
export function assertStagingFixtures(env: NodeJS.ProcessEnv = process.env): string {
  const problems: string[] = [];
  if ((env.APP_ENV ?? '').trim().toLowerCase() !== 'staging') problems.push(`APP_ENV is "${env.APP_ENV ?? ''}", not staging`);
  if ((env.PUBLIC_API_ORIGIN ?? '').trim() !== 'https://staging-api.tsxmr.com') problems.push('PUBLIC_API_ORIGIN is not https://staging-api.tsxmr.com');
  if (env.STAGING_FIXTURES_CONFIRM !== STAGING_DB) problems.push(`STAGING_FIXTURES_CONFIRM must be ${STAGING_DB}`);
  const urls = ['DATABASE_URL', 'APP_DATABASE_URL'].map((k) => [k, env[k]] as const).filter(([, v]) => v);
  if (urls.length === 0) problems.push('no DATABASE_URL');
  for (const [k, v] of urls) {
    let u: URL;
    try {
      u = new URL(v!);
    } catch {
      problems.push(`${k} is not a URL`);
      continue;
    }
    if (u.hostname !== 'db') problems.push(`${k} host is ${u.hostname}, not staging's own "db"`);
    if (u.pathname.replace(/^\//, '') !== STAGING_DB) problems.push(`${k} database is not ${STAGING_DB}`);
  }
  if (problems.length) throw new Error(`Refusing staging fixtures:\n  - ${problems.join('\n  - ')}`);
  return `${STAGING_DB} on staging`;
}

if (require.main === module) {
  runBillingFixtures(assertStagingFixtures, 'STAGING billing fixtures (simulated Apple)', 'staging', 'staging.fixtures.dukan.test').catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
