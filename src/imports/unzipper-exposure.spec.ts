import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * The reviewed unzipper exception (docs/127 §1, GHSA-2756-j7rr-9464) holds only while Dukan never reaches the
 * affected code: unzipper's `Extract` (lib/extract.js) and `Open.*().extract` (lib/Open/directory.js), which write
 * archive entries to disk behind a string-prefix path check. Spreadsheets are read in memory by
 * `workbook.xlsx.load` (jszip).
 *
 * This is a guard against the KNOWN ways in: it matches source patterns (imports, extractor calls, exceljs's
 * streaming reader). It is not proof that arbitrary code cannot reach the vulnerable functions: dynamic
 * requires, aliases, or a new dependency that calls unzipper would not be caught. The evidence for the
 * exception is the review in docs/127 §1.2; this spec stops the known regressions.
 */
const SRC = join(__dirname, '..');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.ts$/.test(n) && !/\.spec\.ts$/.test(n) ? [p] : [];
  });
const source = files(SRC).map((p) => ({ path: relative(SRC, p).replace(/\\/g, '/'), code: readFileSync(p, 'utf8') }));

/** Ways into the affected functions: unzipper itself, its extractors, and exceljs's streaming reader (unzipper's only caller). */
const REACHES = [
  ['unzipper imported', /(?:from\s+|require\(\s*|import\(\s*)['"]unzipper(?:\/[^'"]*)?['"]/],
  ['an unzipper extractor called', /\bExtract\s*\(|\bOpen\s*\.\s*(?:file|url|s3|s3_v3|buffer|custom)\s*\(|\.extract\s*\(\s*\{\s*path\s*:/],
  ['exceljs streaming reader', /exceljs\/(?:lib|dist\/es5)\/stream|\bstream\s*\.\s*xlsx\b|\bWorkbookReader\b/],
] as const;

describe('unzipper exception (GHSA-2756-j7rr-9464): the affected extraction code stays unreached', () => {
  it.each(REACHES)('no application module uses: %s', (_name, pattern) => {
    expect(source.filter((f) => pattern.test(f.code)).map((f) => f.path)).toEqual([]);
  });

  it('exceljs is opened in one place, and that place reads the workbook in memory with xlsx.load', () => {
    const users = source.filter((f) => /['"]exceljs['"]/.test(f.code)).map((f) => f.path);
    expect(users).toEqual(['imports/sheet-reader.ts']);
    const reader = source.find((f) => f.path === 'imports/sheet-reader.ts')!.code;
    expect(reader).toMatch(/\.xlsx\.load\(/);
    expect(reader).not.toMatch(/\.xlsx\.read\(|createInputStream|readFile\(/);
  });

  it('the checks themselves catch each way in', () => {
    const samples = [
      "import * as unzipper from 'unzipper';",
      "fs.createReadStream(f).pipe(unzipper.Extract({ path: dir }));",
      'await (await Open.file(f)).extract({ path: dir });',
      "const { WorkbookReader } = ExcelJS.stream.xlsx;",
    ];
    for (const code of samples) expect(REACHES.some(([, p]) => p.test(code))).toBe(true);
  });
});
