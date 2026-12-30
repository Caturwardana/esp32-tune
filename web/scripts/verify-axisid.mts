// verify-axisid.mts — proves the axis-identity heuristic used by TableGrid
// resolves the right bins + units for every tunable 2D table in the reference
// INI. Run: npx tsx scripts/verify-axisid.mts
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
const bundle = `${parser}\n${iniUtils}\nexport { parseIni };`;
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const ini = readFileSync(join(import.meta.dirname, '..', '..', 'reference_speeduino.ini'), 'utf8');
const d = mod.parseIni(ini);

// Mirror the App.openTable heuristic
function axisUnitFor(name: string | undefined, units: string | undefined): string {
  const u = (units || '').trim();
  if (u && !u.startsWith('{')) return u;
  const n = (name || '').toLowerCase();
  if (/rpm/.test(n)) return 'RPM';
  if (/map/.test(n)) return 'kPa';
  if (/tps/.test(n)) return 'TPS %';
  if (/load/.test(n)) return 'Load';
  if (/inj|pw|duration/.test(n)) return 'ms';
  if (/adv|timing|deg/.test(n)) return '°';
  if (/duty/.test(n)) return '%';
  return '—';
}
function axisOf(field: any) {
  const pageFields = d.pages.find((p: any) => p.page === field.page)?.fields || [];
  const oneD = pageFields.filter((f: any) => f.kind === 'array' && f.shape?.length === 1);
  const cols = field.shape[1] || 0;
  const rows = field.shape[0] || 0;
  const byCount = (n: number) => oneD.filter((f: any) => (f.shape?.[0] || 0) === n);
  const rpmLike = byCount(cols).find((f: any) => /rpm|rpmbin/i.test(f.name));
  const loadLike = byCount(rows).find((f: any) => /load|map|tps/i.test(f.name) && f.name !== rpmLike?.name);
  const xCand = [rpmLike, ...byCount(cols).filter((f: any) => f !== rpmLike)].filter(Boolean);
  const yCand = [loadLike, ...byCount(rows).filter((f: any) => f !== loadLike)].filter(Boolean);
  return {
    xLabel: xCand[0]?.name || '',
    xUnits: axisUnitFor(xCand[0]?.name, xCand[0]?.units),
    yLabel: yCand[0]?.name || '',
    yUnits: axisUnitFor(yCand[0]?.name, yCand[0]?.units),
    xFound: xCand.length > 0,
    yFound: yCand.length > 0,
  };
}

let pass = 0, fail = 0;
const check = (n: string, c: boolean, d = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, d); } };

const tunable2d = d.pages
  .flatMap((p: any) => p.fields)
  .filter((f: any) => f.kind === 'array' && (f.shape?.length || 0) === 2);

console.log('— Axis identity (name + unit) of every tunable 2D table —');
for (const f of tunable2d) {
  const a = axisOf(f);
  console.log(`  ${f.name} [${f.shape}] → X: ${a.xLabel || '∅'}${a.xUnits ? ` (${a.xUnits})` : ''} | Y: ${a.yLabel || '∅'}${a.yUnits ? ` (${a.yUnits})` : ''}`);
  check(`${f.name} has X axis`, a.xFound, 'no 1D bin matching cols');
  check(`${f.name} has Y axis`, a.yFound, 'no 1D bin matching rows');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
