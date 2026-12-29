// Datalog self-test: verify the browser DataLogger behaves like LibreTune's.
//   - rows are only written while recording
//   - column-count mismatch increments malformed, never writes wrong rows
//   - LIVE_TAIL ring buffer keeps only the last N for the graph
//   - CSV export has header + rows and rounds values
// Run: npx tsx scripts/datalog-test.mts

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

const datalog = loadTs('lib/datalog.ts');
const bundle = `${datalog}\nexport { DataLogger, LIVE_TAIL };`;
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const { DataLogger, LIVE_TAIL } = mod;

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}

console.log('record/stop lifecycle');
{
  const d = new DataLogger(['rpm', 'map']);
  d.push([1000, 40]);           // not recording yet
  check('not recording: push ignored', d.size === 0);
  d.start();
  d.push([1000, 40]);
  d.push([1050, 45]);
  const res = d.stop();
  check('records rows while active', d.size === 2);
  check('stop reports rowsWritten=2', res.rowsWritten === 2, `got ${res.rowsWritten}`);
  d.push([9999, 99]);           // after stop
  check('post-stop push ignored', d.size === 2);
}

console.log('malformed rows are dropped, never misaligned');
{
  const d = new DataLogger(['a', 'b']);
  d.start();
  d.push([1]);                  // 1 col vs 2
  d.push([1, 2, 3]);            // 3 cols
  d.push([1, 2]);               // good
  const res = d.stop();
  check('good rows only', d.size === 1);
  check('malformed counted = 2', res.malformed === 2, `got ${res.malformed}`);
}

console.log('LIVE_TAIL ring buffer');
{
  const d = new DataLogger(['x']);
  d.start();
  const N = 3000;
  for (let i = 0; i < N; i++) d.push([i]);
  d.stop();
  check('tail capped at LIVE_TAIL', d.tail.length === LIVE_TAIL, `got ${d.tail.length}`);
  check('tail holds newest sample', d.tail[d.tail.length - 1].values[0] === N - 1);
  check('full session kept for export', d.size === N);
}

console.log('CSV export');
{
  const d = new DataLogger(['rpm', 'map']);
  d.start();
  d.push([1234, 40.123456789]);
  d.push([1300, 41.5]);
  d.stop();
  const csv = d.toCsv();
  const lines = csv.split('\n');
  check('header t_ms,rpm,map', lines[0] === 't_ms,rpm,map', `got ${lines[0]}`);
  check('row count = 3 (header + 2)', lines.length === 3, `got ${lines.length}`);
  check('rounds long decimals', lines[1].endsWith('40.123457'), `got ${lines[1]}`);
  check('map 41.5 kept', lines[2].endsWith('41.5'), `got ${lines[2]}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
