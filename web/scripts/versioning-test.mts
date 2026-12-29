// versioning diff/id self-test (pure functions only — no IndexedDB here).
// Run: npx tsx scripts/versioning-test.mts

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

// Rebuild the module without IndexedDB (browser-only); the pure functions
// snapshotId/diffBetween don't touch it, but `openDb` top-level reference is
// lazy so importing the module is safe as long as we don't call it.
const src = loadTs('lib/versioning.ts');
// strip the TuneHistory class body from the source to avoid needing indexedDB
const cut = src.replace(/export class TuneHistory \{[\s\S]*?\n\}/, '');
const bundle = `${cut}\nexport { snapshotId, diffBetween };`;
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const { snapshotId, diffBetween } = mod;

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}

console.log('— snapshotId —');
const s1 = { signature: 'speeduino', date: '2026-01-01T00:00:00Z', message: 'm', branch: 'main', pages: { 2: [1, 2, 3] } };
const s2 = { ...s1, message: 'other' };
check('deterministic same input', snapshotId(s1) === snapshotId(s1));
check('different message -> different id', snapshotId(s1) !== snapshotId(s2));
check('id is 8 hex chars', /^[0-9a-f]{8}$/.test(snapshotId(s1)));

console.log('— diffBetween —');
const a = { 2: [1, 2, 3, 4] };
const b = { 2: [1, 9, 3, 4] };
const d = diffBetween(a, b);
check('detects one changed byte', d.length === 1 && d[0].changedBytes === 1);
check('reports page', d[0].page === 2);
check('max delta', d[0].maxDelta === 7);

const d2 = diffBetween(a, b)[0];
check('range covers index 1', d2.changedRanges[0][0] === 1 && d2.changedRanges[0][1] === 1);

const e = { 2: [1, 2, 3, 4] };
const f = { 2: [1, 2, 4, 4], 3: [9] };
const d3 = diffBetween(e, f);
check('two pages changed', d3.length === 2);

const same = diffBetween(a, { 2: [...a[2]] });
check('identical -> no diffs', same.length === 0);

const growth = diffBetween({ 2: [1, 2, 3] }, { 2: [1, 2, 3, 4] });
check('growth counted as changed', growth.length === 1 && growth[0].changedBytes === 1 && growth[0].changedRanges[0][1] === 3);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
