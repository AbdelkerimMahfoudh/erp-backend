#!/usr/bin/env node
/**
 * Production dependency gate (docs/127 §1.4). Replaces `npm audit --omit=dev --audit-level=high`.
 *
 *   node scripts/audit-gate.js
 *
 * Fails on every high or critical advisory in the production tree, except a reviewed entry in
 * audit-exceptions.json that matches the advisory ID, the package and its installed version exactly.
 * A package reported high only through its dependencies (npm's "derived" finding, e.g. exceljs via
 * unzipper) passes only when the entry names it, at its installed version, in `allowDerived`, AND every
 * high or critical advisory behind it is itself excepted.
 *
 * Fails closed: if npm audit cannot run, prints something that is not JSON, reports an error, or returns
 * a structure this script does not recognise, the gate fails. An exception also fails once its
 * `reviewBy` date has passed, when an installed version no longer matches it, or when it matches nothing.
 */
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const BLOCKING = new Set(['high', 'critical']);
const SEVERITIES = new Set(['info', 'low', 'moderate', 'high', 'critical']);
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][\w.+-]*)?$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ghsaOf = (url) => (typeof url === 'string' ? (url.match(/GHSA(?:-[a-z0-9]{4}){3}$/) || [])[0] : undefined);

/** Check the exceptions file's shape. Returns a list of problems. */
function validateExceptions(list) {
  if (!Array.isArray(list)) return ['audit-exceptions.json must be an array'];
  const problems = [];
  const keys = new Set(['advisory', 'package', 'version', 'allowDerived', 'evidence', 'reviewBy', 'removeWhen']);
  list.forEach((e, i) => {
    const at = `exception #${i + 1}`;
    if (!isObj(e)) return problems.push(`${at}: not an object`);
    for (const k of Object.keys(e)) if (!keys.has(k)) problems.push(`${at}: unknown field "${k}"`);
    if (!GHSA.test(e.advisory || '')) problems.push(`${at}: advisory must be a GHSA ID`);
    if (typeof e.package !== 'string' || !e.package) problems.push(`${at}: package is required`);
    if (!SEMVER.test(e.version || '')) problems.push(`${at}: version must be one exact version`);
    if (!DATE.test(e.reviewBy || '') || Number.isNaN(Date.parse(e.reviewBy))) problems.push(`${at}: reviewBy must be YYYY-MM-DD`);
    if (typeof e.evidence !== 'string' || !e.evidence) problems.push(`${at}: evidence is required`);
    if (typeof e.removeWhen !== 'string' || !e.removeWhen) problems.push(`${at}: removeWhen is required`);
    if (e.allowDerived !== undefined) {
      if (!Array.isArray(e.allowDerived)) problems.push(`${at}: allowDerived must be an array`);
      else e.allowDerived.forEach((d, j) => {
        if (!isObj(d) || typeof d.package !== 'string' || !SEMVER.test(d.version || '') || Object.keys(d).length !== 2)
          problems.push(`${at}: allowDerived #${j + 1} must be exactly { package, version }`);
      });
    }
  });
  return problems;
}

/** Check npm audit's report shape (auditReportVersion 2). Returns a list of problems. */
function validateAudit(audit) {
  if (!isObj(audit)) return ['npm audit output is not a JSON object'];
  if (audit.error) return [`npm audit reported an error: ${JSON.stringify(audit.error).slice(0, 300)}`];
  if (audit.auditReportVersion !== 2) return [`unexpected auditReportVersion: ${JSON.stringify(audit.auditReportVersion)}`];
  if (!isObj(audit.vulnerabilities)) return ['npm audit output has no "vulnerabilities" object'];
  const counts = audit.metadata && audit.metadata.vulnerabilities;
  if (!isObj(counts)) return ['npm audit output has no metadata.vulnerabilities counts'];
  const problems = [];
  for (const [name, v] of Object.entries(audit.vulnerabilities)) {
    if (!isObj(v) || v.name !== name || !SEVERITIES.has(v.severity) || !Array.isArray(v.via) || !Array.isArray(v.nodes))
      { problems.push(`unrecognised entry for "${name}"`); continue; }
    for (const via of v.via) {
      if (typeof via === 'string') continue;
      if (!isObj(via) || typeof via.name !== 'string' || !SEVERITIES.has(via.severity) || !ghsaOf(via.url))
        problems.push(`unrecognised advisory under "${name}": ${JSON.stringify(via).slice(0, 200)}`);
    }
  }
  for (const sev of BLOCKING) {
    const listed = Object.values(audit.vulnerabilities).filter((v) => isObj(v) && v.severity === sev).length;
    if (!Number.isInteger(counts[sev]) || counts[sev] !== listed)
      problems.push(`metadata says ${counts[sev]} ${sev} but ${listed} are listed`);
  }
  return problems;
}

/** Installed versions of a package, from the lockfile's node paths npm reported. */
function versionsOf(lock, nodes) {
  return nodes.map((n) => (lock.packages && lock.packages[n] ? lock.packages[n].version : undefined));
}

/**
 * Decide the gate. Pure: everything it needs is passed in.
 * @returns {{ ok: boolean, failures: string[], applied: string[] }}
 */
function evaluate({ audit, lock, exceptions, today }) {
  const failures = [...validateAudit(audit), ...validateExceptions(exceptions)];
  if (!isObj(lock) || !isObj(lock.packages)) failures.push('package-lock.json has no "packages" map');
  if (!DATE.test(today || '')) failures.push(`bad date: ${today}`);
  if (failures.length) return { ok: false, failures, applied: [] };

  const vulns = audit.vulnerabilities;
  const used = new Set();
  const applied = [];

  // Installed version of each package, and fail on any ambiguity.
  const installed = (name) => {
    const v = vulns[name];
    const versions = [...new Set(versionsOf(lock, v ? v.nodes : []))];
    return versions.length === 1 && versions[0] ? versions[0] : undefined;
  };

  // Expiry and drift are checked for every entry, whether or not it matches today.
  for (const e of exceptions) {
    if (today > e.reviewBy) failures.push(`${e.advisory} (${e.package}): review date ${e.reviewBy} has passed; review it again or remove it`);
  }

  const memo = new Map();
  /** Is this package's finding fully covered? Records why not in `why`. */
  const covered = (name, why, stack = []) => {
    if (memo.has(name)) return memo.get(name);
    if (stack.includes(name)) return false;
    const v = vulns[name];
    if (!v) { why.push(`"${name}" is referenced but not listed`); return false; }
    if (!BLOCKING.has(v.severity)) { memo.set(name, true); return true; }
    const version = installed(name);
    if (!version) { why.push(`${name}: installed version is unknown or not unique (${v.nodes.join(', ')})`); memo.set(name, false); return false; }
    let ok = true;
    let blockingCause = false;
    for (const via of v.via) {
      if (typeof via === 'string') {
        const parent = vulns[via];
        if (parent && BLOCKING.has(parent.severity)) {
          blockingCause = true;
          if (!covered(via, why, [...stack, name])) ok = false;
        } else if (!parent) { why.push(`${name}: "${via}" is referenced but not listed`); ok = false; }
        continue;
      }
      if (!BLOCKING.has(via.severity)) continue;
      blockingCause = true;
      const id = ghsaOf(via.url);
      const entry = exceptions.find((e) => e.advisory === id && e.package === name);
      if (!entry) { why.push(`${name}@${version}: ${id} ${via.severity} — ${via.title}`); ok = false; continue; }
      if (entry.version !== version) {
        why.push(`${name}: ${id} is excepted for ${entry.version} but ${version} is installed; review it again`);
        ok = false; continue;
      }
      used.add(entry);
      applied.push(`${id} on ${name}@${version} (review by ${entry.reviewBy}; evidence: ${entry.evidence})`);
    }
    if (!blockingCause) { why.push(`${name}: ${v.severity} with no high or critical cause this gate can check`); ok = false; }
    // A derived finding (high only because of what it depends on) must also be named in an entry.
    const derivedOnly = v.via.every((via) => typeof via === 'string' || !BLOCKING.has(via.severity));
    if (ok && derivedOnly) {
      const named = exceptions.filter((e) => (e.allowDerived || []).some((d) => d.package === name));
      const exact = named.filter((e) => e.allowDerived.some((d) => d.package === name && d.version === version));
      if (!exact.length) {
        why.push(named.length
          ? `${name}: derived finding is allowed for ${named[0].allowDerived.find((d) => d.package === name).version} but ${version} is installed`
          : `${name}@${version}: derived ${v.severity} finding is not named in any exception's allowDerived`);
        ok = false;
      } else {
        exact.forEach((e) => used.add(e));
        applied.push(`derived ${v.severity} on ${name}@${version}, all causes excepted`);
      }
    }
    memo.set(name, ok);
    return ok;
  };

  for (const [name, v] of Object.entries(vulns)) {
    if (!BLOCKING.has(v.severity)) continue;
    const why = [];
    if (!covered(name, why)) failures.push(...why.map((w) => `BLOCKING ${w}`));
  }

  // Version drift and staleness for entries that matched nothing.
  for (const e of exceptions) {
    if (used.has(e)) continue;
    const lockVersions = Object.entries(lock.packages)
      .filter(([p]) => p === `node_modules/${e.package}` || p.endsWith(`/node_modules/${e.package}`))
      .map(([, m]) => m.version);
    failures.push(lockVersions.length && !lockVersions.includes(e.version)
      ? `${e.advisory} (${e.package}): excepted for ${e.version} but ${lockVersions.join(', ')} is installed; review it again`
      : `${e.advisory} (${e.package}@${e.version}): matches no current finding; remove the stale exception`);
  }
  for (const e of exceptions) for (const d of e.allowDerived || []) {
    const v = lock.packages[`node_modules/${d.package}`];
    if (used.has(e) && (!v || v.version !== d.version) && !failures.some((f) => f.includes(d.package)))
      failures.push(`${e.advisory}: allowDerived ${d.package}@${d.version} but ${v ? v.version : 'nothing'} is installed`);
  }

  return { ok: failures.length === 0, failures: [...new Set(failures)], applied: [...new Set(applied)] };
}

/** Run npm audit; any failure to get a usable report is returned as a parse failure (fail closed). */
function runAudit(cwd) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = spawnSync(npm, ['audit', '--omit=dev', '--json'], { cwd, encoding: 'utf8', maxBuffer: 64 << 20, shell: process.platform === 'win32' });
  if (r.error) return { problem: `npm audit could not run: ${r.error.message}` };
  // npm exits 1 when it finds advisories; anything else is not a usable result.
  if (r.status !== 0 && r.status !== 1) return { problem: `npm audit exited ${r.status}: ${(r.stderr || '').slice(0, 300)}` };
  try { return { audit: JSON.parse(r.stdout) }; } catch { return { problem: `npm audit output is not JSON: ${(r.stdout || '').slice(0, 200)}` }; }
}

function main() {
  const root = join(__dirname, '..');
  const fail = (lines) => { for (const l of lines) console.error(`✗ ${l}`); console.error('\nDependency gate FAILED.'); process.exit(1); };
  let exceptions, lock;
  try { exceptions = JSON.parse(readFileSync(join(root, 'audit-exceptions.json'), 'utf8')); } catch (e) { fail([`audit-exceptions.json: ${e.message}`]); }
  try { lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')); } catch (e) { fail([`package-lock.json: ${e.message}`]); }
  const { audit, problem } = runAudit(root);
  if (problem) fail([problem]);
  const today = new Date().toISOString().slice(0, 10);
  const r = evaluate({ audit, lock, exceptions, today });
  for (const a of r.applied) console.log(`! exception applied: ${a}`);
  if (!r.ok) fail(r.failures);
  console.log(`Dependency gate passed (${today}): no unexcepted high or critical advisory in production dependencies.`);
}

module.exports = { evaluate, validateAudit, validateExceptions, runAudit };
if (require.main === module) main();
