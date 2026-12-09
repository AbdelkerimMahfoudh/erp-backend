// Tests for scripts/audit-gate.js. Run: node --test scripts/
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, runAudit } = require('./audit-gate');

const UNZIPPER_ADVISORY = {
  source: 1252168, name: 'unzipper', dependency: 'unzipper', severity: 'high',
  title: 'unzipper: Zip Slip Arbitrary File Write via Sibling-Prefix Path Validation Bypass',
  url: 'https://github.com/advisories/GHSA-2756-j7rr-9464', range: '<=0.12.3',
};
const advisory = (name, id, severity, title = 'other issue') =>
  ({ source: 1, name, dependency: name, severity, title, url: `https://github.com/advisories/${id}`, range: '*' });

/** The real report shape of 2026-12-09, trimmed to the findings that matter. */
function baseAudit() {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      exceljs: { name: 'exceljs', severity: 'high', isDirect: true, via: ['archiver', 'unzipper', 'uuid'], effects: [], nodes: ['node_modules/exceljs'] },
      unzipper: { name: 'unzipper', severity: 'high', isDirect: false, via: [UNZIPPER_ADVISORY], effects: ['exceljs'], nodes: ['node_modules/unzipper'] },
      archiver: { name: 'archiver', severity: 'moderate', isDirect: false, via: ['uuid'], effects: ['exceljs'], nodes: ['node_modules/archiver'] },
      uuid: { name: 'uuid', severity: 'moderate', isDirect: false, via: [advisory('uuid', 'GHSA-aaaa-bbbb-cccc', 'moderate')], effects: ['exceljs'], nodes: ['node_modules/uuid'] },
    },
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 2, high: 2, critical: 0, total: 4 } },
  };
}
const baseLock = () => ({
  packages: {
    'node_modules/exceljs': { version: '4.4.0' }, 'node_modules/unzipper': { version: '0.10.14' },
    'node_modules/archiver': { version: '5.3.2' }, 'node_modules/uuid': { version: '8.3.2' },
    'node_modules/lodash': { version: '4.17.20' },
  },
});
const baseExceptions = () => [{
  advisory: 'GHSA-2756-j7rr-9464', package: 'unzipper', version: '0.10.14',
  allowDerived: [{ package: 'exceljs', version: '4.4.0' }],
  evidence: 'docs/127 §1.2', reviewBy: '2027-03-09', removeWhen: 'exceljs ships unzipper >= 0.12.4',
}];
const run = (over = {}) => evaluate({ audit: baseAudit(), lock: baseLock(), exceptions: baseExceptions(), today: '2026-12-09', ...over });
const recount = (a) => {
  for (const s of ['high', 'critical']) a.metadata.vulnerabilities[s] = Object.values(a.vulnerabilities).filter((v) => v.severity === s).length;
  return a;
};
const fails = (r, pattern) => { assert.equal(r.ok, false); assert.ok(r.failures.some((f) => pattern.test(f)), r.failures.join('\n')); };

test('the reviewed finding passes, and the log names the exception applied', () => {
  const r = run();
  assert.deepEqual(r.failures, []);
  assert.equal(r.ok, true);
  assert.ok(r.applied.some((a) => a.includes('GHSA-2756-j7rr-9464') && a.includes('unzipper@0.10.14')));
  assert.ok(r.applied.some((a) => a.includes('derived high on exceljs@4.4.0')));
});

test('the committed audit-exceptions.json is valid against the current shape', () => {
  const r = run({ exceptions: require('../audit-exceptions.json') });
  assert.equal(r.ok, true, r.failures.join('\n'));
});

test('an unrelated high finding fails', () => {
  const a = baseAudit();
  a.vulnerabilities.lodash = { name: 'lodash', severity: 'high', via: [advisory('lodash', 'GHSA-xxxx-yyyy-zzzz', 'high')], nodes: ['node_modules/lodash'] };
  fails(run({ audit: recount(a) }), /BLOCKING lodash@4\.17\.20: GHSA-xxxx-yyyy-zzzz high/);
});

test('an unrelated critical finding fails', () => {
  const a = baseAudit();
  a.vulnerabilities.lodash = { name: 'lodash', severity: 'critical', via: [advisory('lodash', 'GHSA-xxxx-yyyy-zzzz', 'critical')], nodes: ['node_modules/lodash'] };
  fails(run({ audit: recount(a) }), /BLOCKING lodash@4\.17\.20: GHSA-xxxx-yyyy-zzzz critical/);
});

test('mixed: a second, unreviewed advisory on unzipper fails, and so does exceljs behind it', () => {
  const a = baseAudit();
  a.vulnerabilities.unzipper.via.push(advisory('unzipper', 'GHSA-2222-3333-4444', 'high'));
  const r = run({ audit: a });
  fails(r, /BLOCKING unzipper@0\.10\.14: GHSA-2222-3333-4444/);
  assert.ok(!r.failures.some((f) => f.includes('GHSA-2756-j7rr-9464')), 'the reviewed one alone is not the cause');
});

test('mixed: a new advisory of exceljs\'s own fails', () => {
  const a = baseAudit();
  a.vulnerabilities.exceljs.via.push(advisory('exceljs', 'GHSA-5555-6666-7777', 'high'));
  fails(run({ audit: a }), /BLOCKING exceljs@4\.4\.0: GHSA-5555-6666-7777/);
});

test('mixed: exceljs\'s other parent turning high fails the derived finding', () => {
  const a = baseAudit();
  a.vulnerabilities.uuid.severity = 'high';
  a.vulnerabilities.uuid.via = [advisory('uuid', 'GHSA-8888-9999-cccc', 'high')];
  fails(run({ audit: recount(a) }), /BLOCKING uuid@8\.3\.2: GHSA-8888-9999-cccc/);
});

test('the derived exceljs finding fails when no exception names it', () => {
  const ex = baseExceptions(); delete ex[0].allowDerived;
  fails(run({ exceptions: ex }), /exceljs@4\.4\.0: derived high finding is not named/);
});

test('the derived exceljs finding fails at another exceljs version', () => {
  const lock = baseLock(); lock.packages['node_modules/exceljs'].version = '4.4.1';
  fails(run({ lock }), /exceljs: derived finding is allowed for 4\.4\.0 but 4\.4\.1 is installed/);
});

test('an expired exception fails', () => {
  fails(run({ today: '2027-03-10' }), /review date 2027-03-09 has passed/);
  assert.equal(run({ today: '2027-03-09' }).ok, true, 'still valid on the review date itself');
});

test('version drift fails: the same advisory on another unzipper version', () => {
  const lock = baseLock(); lock.packages['node_modules/unzipper'].version = '0.10.15';
  fails(run({ lock }), /excepted for 0\.10\.14 but 0\.10\.15 is installed/);
});

test('a stale exception fails once the advisory is gone', () => {
  const a = baseAudit();
  delete a.vulnerabilities.unzipper; delete a.vulnerabilities.exceljs;
  fails(run({ audit: recount(a) }), /matches no current finding; remove the stale exception/);
});

test('an advisory ID match on the wrong package does not count', () => {
  const ex = baseExceptions(); ex[0].package = 'exceljs';
  fails(run({ exceptions: ex }), /BLOCKING unzipper@0\.10\.14: GHSA-2756-j7rr-9464/);
});

test('malformed exceptions fail', () => {
  for (const bad of [
    {}, [{ ...baseExceptions()[0], version: '^0.10.14' }], [{ ...baseExceptions()[0], reviewBy: 'March' }],
    [{ ...baseExceptions()[0], advisory: 'CVE-2026-59972' }], [{ ...baseExceptions()[0], severity: 'any' }],
    [{ ...baseExceptions()[0], removeWhen: '' }],
  ]) assert.equal(run({ exceptions: bad }).ok, false, JSON.stringify(bad));
});

test('audit errors and unexpected output fail closed', () => {
  const cases = {
    'error object': { error: { code: 'ENOLOCK', summary: 'no lockfile' } },
    'null': null,
    'array': [],
    'version 1 report': { ...baseAudit(), auditReportVersion: 1 },
    'no vulnerabilities': { auditReportVersion: 2, metadata: baseAudit().metadata },
    'no counts': { ...baseAudit(), metadata: {} },
    'counts disagree': { ...baseAudit(), metadata: { vulnerabilities: { high: 0, critical: 0 } } },
    'unknown severity': (() => { const a = baseAudit(); a.vulnerabilities.unzipper.severity = 'severe'; return a; })(),
    'advisory without GHSA URL': (() => { const a = baseAudit(); a.vulnerabilities.unzipper.via[0] = { ...UNZIPPER_ADVISORY, url: '' }; return a; })(),
    'entry without nodes': (() => { const a = baseAudit(); delete a.vulnerabilities.unzipper.nodes; return a; })(),
  };
  for (const [name, audit] of Object.entries(cases)) assert.equal(run({ audit }).ok, false, name);
});

test('an unknown installed version fails closed', () => {
  const lock = baseLock(); delete lock.packages['node_modules/unzipper'];
  fails(run({ lock }), /unzipper: installed version is unknown/);
  assert.equal(run({ lock: {} }).ok, false);
});

test('npm audit that cannot run is reported, not treated as clean', () => {
  const r = runAudit(require('node:path').join(__dirname, 'no-such-directory'));
  assert.ok(r.problem && !r.audit, JSON.stringify(r));
});
