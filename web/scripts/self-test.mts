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
const bundle = `${iniUtils}\n//---- parser ----\n${iniParser}\nexport { parseIni };`;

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
