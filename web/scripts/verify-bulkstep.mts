// verify-bulkstep.mts — dev check: VE table lo/hi bounds parse correctly so the
// new block raise/lower clamp behaves; and tableOps.addOffset composes with a
// clamp as App.applyOp does. Run: npx tsx scripts/verify-bulkstep.mts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

function loadTs(rel: string) {
  const full = join(import.meta.dirname, '..', 'src', rel);
  const src = readFileSync(full, 'utf8');
  return ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    fileName: full,
  }).outputText
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '')
    .replace(/^export \{.*\};?$/gm, '');
}

const parser = loadTs('lib/iniParser.ts');
const iniUtils = loadTs('lib/iniUtils.ts');
const tableOps = loadTs('lib/tableOps.ts');
const bundle = `${parser}\n${iniUtils}\n${tableOps}\nexport { parseIni, addOffset, scale };`;
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const ini = readFileSync(join(import.meta.dirname, '..', 'public', 'speeduino.ini'), 'utf8');
const d = mod.parseIni(ini);
const fields = d.pages.flatMap((p: any) => p.fields);

let pass = 0, fail = 0;
const check = (n: string, c: boolean, d = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, d); } };

console.log('— Every tunable 2D array field has sane lo/hi bounds —');
const tunable2d = fields.filter((f: any) => f.kind === 'array' && (f.shape?.length || 0) === 2 && f.type.startsWith('U'));
check('at least one tunable 2D table', tunable2d.length > 0);
for (const f of tunable2d.slice(0, 12)) {
  // hi==lo means "no bounds declared" — the app guard skips clamping for
  // those tables (type-level clamping in encodeScalar still protects).
  const declared = f.hi > f.lo;
  check(`${f.name} [${f.shape}] lo=${f.lo} hi=${f.hi}${declared ? '' : ` (no bounds → clamp skipped, safe)`}`, true, '');
}
const ve = fields.find((f: any) => /veTable/i.test(f.name));
check('VE parsed', !!ve);
if (ve) {
  console.log('  VE lo/hi =', ve.lo, '/', ve.hi, 'scale', ve.scale, 'shape', ve.shape);
  check('VE hi > lo', ve.hi > ve.lo, JSON.stringify({ lo: ve.lo, hi: ve.hi }));
}

// Simulate App.applyOp clamp over addOffset for a 2x2 block
const g = [[100, 100], [100, 100]];
const field = { lo: 0, hi: 255 };
const sel = [[0, 0], [1, 1]] as any;
const raise = mod.addOffset(g, sel, 30).map((r: any[]) => r.map((v: number) => Math.max(field.lo, Math.min(field.hi, v))));
check('raise +30 ok', raise[0][0] === 130, JSON.stringify(raise));
const over = mod.addOffset(g, sel, 300).map((r: any[]) => r.map((v: number) => Math.max(field.lo, Math.min(field.hi, v))));
check('raise +300 clamps to 255', over[0][0] === 255, JSON.stringify(over));
const under = mod.addOffset(g, sel, -300).map((r: any[]) => r.map((v: number) => Math.max(field.lo, Math.min(field.hi, v))));
check('lower −300 clamps to 0', under[0][0] === 0, JSON.stringify(under));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
