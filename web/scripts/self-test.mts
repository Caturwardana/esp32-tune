// Quick validation of the INI parser + protocol against the real speeduino.ini.
// Run: npx tsx scripts/self-test.mts   (tsx needed) or via vitest.
// Here we compile inline with node + typescript transpile.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

// Transpile the parser + deps to JS in-memory and eval.
function loadTs(rel: string) {
  const full = join(import.meta.dirname, '..', 'src', rel);
  const src = readFileSync(full, 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    fileName: full,
  }).outputText;
  // strip import/export for a crude single-module merge
  return js
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '')
    .replace(/^export \{.*\};?$/gm, '');
}

const iniUtils = loadTs('lib/iniUtils.ts');
const iniParser = loadTs('lib/iniParser.ts');
const bundle = `${iniUtils}\n//---- parser ----\n${iniParser}\nexport { parseIni, resolveMenuRef };`;

const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const iniText = readFileSync(join(import.meta.dirname, '..', '..', 'reference_speeduino.ini'), 'utf8');
const def = mod.parseIni(iniText);

console.log('signature   =', def.signature);
console.log('endianness  =', def.endianness);
console.log('nPages      =', def.nPages, ' sizes =', def.pageSizes.slice(0, 5), '...');
console.log('readCommand =', def.readCommand);
console.log('writeCmd    =', def.writeCommand);
console.log('burnCommand =', def.burnCommand);
console.log('pageId[0..2]=', def.pageIdentifier.slice(0, 3));
console.log('ochBlockSize=', def.ochBlockSize, ' ochGetCmd =', def.ochGetCommand);

// Page 2 should have veTable[16x16], rpmBins[16], fuelLoadBins[16]
const p2 = def.pages.find((p: any) => p.page === 2);
console.log('\nPage 2 fields:', p2?.fields?.length);
for (const f of p2?.fields ?? []) {
  if (['veTable', 'rpmBins', 'fuelLoadBins', 'advTable1', 'mapBins1'].includes(f.name)) {
    console.log('  ', f.name, f.kind, f.type, 'off', f.offset, 'shape', f.shape, 'scale', f.scale, 'tr', f.translate, 'units', f.units);
  }
}

// Output channels (OCH) count + sample
console.log('\nOCH channels:', def.ochFields.length);
const wanted = ['secl', 'status1', 'rpm', 'map', 'clt', 'iat', 'afr', 'batteryVoltage', 'sq']; // + 'status2'
for (const n of wanted) {
  const f = def.allByName.get(n);
  console.log(' ', n, f ? `${f.kind} @${f.offset} ${f.type}` : 'NOT FOUND');
}

// Check we found some real tables
const tableFields = def.pages.flatMap((p: any) => p.fields).filter((f: any) => f.kind === 'array' && (f.shape?.length === 2));
console.log('\n2D table fields found:', tableFields.length);
console.log(' sample:', tableFields.slice(0, 8).map((f: any) => f.name).join(', '));

// Menu tree (LibreTune-style category sidebar)
const tree = def.menuTree || [];
const topLabels = tree.filter((n: any) => n.type === 'folder').map((n: any) => n.label);
console.log('\n[Menu] top-level folders:', topLabels.join(' | '));
console.log(' tree depth check: first 3 folders kids =',
  tree.filter((n: any) => n.type === 'folder').slice(0, 3).map((n: any) =>
    (n.children || []).length + ' items'));
const allMenuRefs: string[] = [];
(function collect(ns: any) {
  for (const n of ns) {
    if (n.ref) allMenuRefs.push(n.ref);
    if (n.children) collect(n.children);
  }
})(tree);
// Resolve a menu ref to a real field name using the same shared resolver the
// mobile UI uses (aliases + strip suffix + case fallback).
const resolveRef = (r: string) => (mod.resolveMenuRef
  ? mod.resolveMenuRef(r, def.allByName)
  : (def.allByName.has(r) ? r : null));
const resolvableRefs = allMenuRefs.filter((r) => resolveRef(r));
console.log('menu items that resolve to real fields:', allMenuRefs.length, 'refs,',
  resolvableRefs.length, 'resolvable (sample:', resolvableRefs.slice(0, 8).join(', ') + ')');

// Export summary check via exit code
let fails = 0;
function ok(cond: boolean, name: string) {
  if (!cond) { fails++; console.log('  ✗', name); }
  else console.log('  ✓', name);
}
console.log('\nmenu-tree assertions:');
ok(def.signature.length > 0, 'signature present');
ok(def.nPages > 0, 'pages present');
ok(def.ochBlockSize > 0, 'ochBlockSize present');
ok(def.menuTree.length > 0, 'menuTree parsed (top-level nodes)');
ok(topLabels.length >= 4, 'at least 4 top-level folders: ' + topLabels.join(', '));
ok(topLabels.some((l: any) => /tuning|fuel|spark|idle/si.test(l)), 'has Tuning/Fuel/Spark/Idle-like folder');
ok(!topLabels.some((l: any) => l.includes('&')), 'no & mnemonics in folder labels');
// Not every dialog ref has a real array field (settings dialogs, curves, etc.).
// Core 2D tables must resolve though.
const coreTables = ['veTable', 'advTable1', 'afrTable', 'lambdaTable', 'boostTable', 'vvtTable'];
const resolveName = (r: string) => {
  if (def.allByName.has(r)) return r;
  for (const re of [/Dialog$/i, /Tbl$/i, /Map$/i]) {
    const cand = r.replace(re, '');
    if (cand && cand !== r && def.allByName.has(cand)) return cand;
  }
  return null;
};
const coreHit = coreTables.filter((c) => resolveName(c)).length;
ok(resolvableRefs.length >= 3, 'menu refs that resolve to real fields: ' + resolvableRefs.length);
ok(coreHit === coreTables.length,
  `core fuel/spark/afr/lambda/boost/vvt tables resolve: ${coreHit}/${coreTables.length}`);
console.log(`\n${fails === 0 ? 'ALL OK' : fails + ' FAILED'}`);
process.exit(fails ? 1 : 0);
