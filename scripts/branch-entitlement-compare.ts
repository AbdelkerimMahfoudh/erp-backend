/**
 * BRANCH_ENTITLEMENTS rollout check (docs/125): for every store, today's decision (`shadow`) beside the one `enforce`
 * would make, and every difference, grouped by why.
 *
 * Run it on a COPY of the database — a restored backup — never on production itself. Reading a business's state is
 * not free of writes: like any request, it rolls a trial's end or records a grace decision that is due. On a copy those
 * writes are harmless; on production they are what the next request would have written anyway, but this script makes
 * no promise to be read-only there, so it refuses unless told it is on a copy.
 *
 * Usage (on the copy):
 *   ENTITLEMENT_COMPARE_ON_COPY=1 npx ts-node scripts/branch-entitlement-compare.ts [--json]
 */
import { PrismaService } from '../src/prisma/prisma.service';
import { systemClock } from '../src/entitlement/clock';
import { EntitlementService } from '../src/entitlement/entitlement.service';
import { BranchEntitlementService } from '../src/entitlement/branch-entitlement.service';
import { branchCanRead, branchCanWrite } from '../src/entitlement/branch-rules';
import { canRead, canWrite } from '../src/entitlement/entitlement-rules';
import { binToUuid } from '../src/common/utils/uuid.util';

export type Decision = { read: boolean; write: boolean };

/** What `shadow` decides today: the business-wide gate, except that a store never opened stays locked. */
export function shadowDecision(business: { read: boolean; write: boolean }, branchState: string): Decision {
  if (branchState === 'locked') return { read: false, write: false };
  return business;
}

/** What `enforce` would decide: the store's own state alone. */
export function enforceDecision(branchState: string): Decision {
  return { read: branchCanRead(branchState as never), write: branchCanWrite(branchState as never) };
}

/** Why the two differ, in words a person can act on. */
export function differenceOf(shadow: Decision, enforce: Decision, businessState: string, branchState: string): string | null {
  if (shadow.read === enforce.read && shadow.write === enforce.write) return null;
  const what = (d: Decision) => (d.write ? 'read+write' : d.read ? 'read only' : 'closed');
  return `${what(shadow)} → ${what(enforce)} (business ${businessState}, store ${branchState})`;
}

async function main() {
  if (process.env.ENTITLEMENT_COMPARE_ON_COPY !== '1' || process.env.NODE_ENV === 'production') {
    console.error('Refused: run this on a restored copy, with ENTITLEMENT_COMPARE_ON_COPY=1 (see the header).');
    process.exit(2);
  }
  const json = process.argv.includes('--json');
  const url = process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL;
  const prisma = new PrismaService({ appDatabaseUrl: url, isDevelopment: false } as never);
  await prisma.$connect();
  const business = new EntitlementService(prisma, { companyId: () => { throw new Error('no tenant in a script'); } } as never, systemClock);
  const branches = new BranchEntitlementService(prisma, systemClock, business);

  const companies = await prisma.company.findMany({ where: { deletedAt: null }, select: { id: true, name: true, isTest: true } });
  const rows: Array<Record<string, unknown>> = [];
  const groups = new Map<string, number>();
  for (const c of companies) {
    const bState = await business.businessState(c.id);
    const biz = { read: canRead(bState), write: canWrite(bState) };
    const stores = await prisma.branch.findMany({ where: { companyId: c.id, deletedAt: null }, select: { id: true, name: true, type: true } });
    for (const s of stores) {
      const st = await branches.stateOf(c.id, s.id);
      if (!st) continue;
      const shadow = shadowDecision(biz, st.state);
      const enforce = enforceDecision(st.state);
      const diff = differenceOf(shadow, enforce, bState, st.state);
      if (diff) groups.set(diff, (groups.get(diff) ?? 0) + 1);
      rows.push({ company: binToUuid(c.id), test: c.isTest, store: binToUuid(s.id), type: s.type, business: bState, branch: st.state, shadow, enforce, difference: diff });
    }
  }
  await prisma.$disconnect();

  if (json) {
    console.log(JSON.stringify({ rows, groups: Object.fromEntries(groups) }, null, 2));
    return;
  }
  const differing = rows.filter((r) => r.difference);
  console.log(`${companies.length} businesses, ${rows.length} branches; ${differing.length} would change under enforce.`);
  for (const [why, n] of [...groups].sort((a, b) => b[1] - a[1])) console.log(`  ${n}× ${why}`);
  for (const r of differing) console.log(`  - company ${r.company}${r.test ? ' (test)' : ''} store ${r.store} [${r.type}]: ${r.difference}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
