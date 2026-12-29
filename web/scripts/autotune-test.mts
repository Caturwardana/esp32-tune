// AutoTune core math self-test.
// Verify the browser-side tuner behaves like libretune-core's AutoTune:
//   - lean measured AFR (afr > target) => recommended VE *increases*
//   - rich measured AFR (afr < target) => recommended VE *decreases*
//   - authority clamping scales down large changes early
//   - filtered out-of-range samples produce no recommendation
//   - nearest-bin attribution picks the right cell
// Run: npx tsx scripts/autotune-test.mts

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

const autotune = loadTs('lib/autotune.ts');
const bundle = `${autotune}\nexport { AutoTuner, DEFAULT_AUTOTUNE, nearestBinIndex, cellKey, rpmCurveDelayMs, flowDelayMs, normaliseToAfr };`;
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const { AutoTuner, DEFAULT_AUTOTUNE, nearestBinIndex, cellKey, rpmCurveDelayMs, flowDelayMs, normaliseToAfr } = mod;

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}

// Simple 4x4 VE grid, rpm bins 0..6000, load bins 0..100
const ve = Array.from({ length: 4 }, () => Array(4).fill(50));
const xBins = [0, 2000, 4000, 6000];
const yBins = [0, 30, 60, 100];
// delay OFF for pure correction tests (no correlation needed)
const noDelay = { delayMode: 'off' as const };

console.log('base correction: lean -> more fuel');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 1, minChange: 0.1 }); // full authority fast
  // At rpm 2100 -> x=1, load 35 -> y=1, VE=50. Measured AFR 15.5 target 14.7 -> lean.
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 15.5, 14.7, 80, false, 100);
  check('lean yields a recommendation', !!rec);
  if (rec) {
    check('recommended > current (rich fuel)', rec.recommendedValue > rec.currentValue, `cur=${rec.currentValue} rec=${rec.recommendedValue}`);
    check('correction matches AFR ratio', Math.abs((rec.recommendedValue / rec.currentValue) - (15.5 / 14.7)) < 0.2,
      `ratio=${(rec.recommendedValue / rec.currentValue).toFixed(3)} expect=${(15.5/14.7).toFixed(3)}`);
    check('lands in cell (1,1)', rec.x === 1 && rec.y === 1, `(${rec.x},${rec.y})`);
  }
}

console.log('rich -> less fuel');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 1, minChange: 0.1 });
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 12.5, 14.7, 80, false, 200);
  check('rich yields a recommendation', !!rec);
  if (rec) check('recommended < current (lean fuel)', rec.recommendedValue < rec.currentValue, `rec=${rec.recommendedValue}`);
}

console.log('authority clamp: single sample changes little');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 20, minChange: 0.1 }); // default authority
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 15.5, 14.7, 80, false, 300);
  // With authority = min(1, 1/20) = 0.05, a 5% lean recommends ~0.25% change
  check('clamped change is small', rec && Math.abs(rec.recommendedValue - 50) < 5, `delta=${rec ? (rec.recommendedValue - 50).toFixed(3) : 'n/a'}`);
}

console.log('filter: out-of-range CLT rejected');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 1, minChange: 0.1, cltMin: 60, cltMax: 100 });
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 15.5, 14.7, 5, false, 400);
  check('cold engine rejected', rec === null);
}

console.log('filter: invalid AFR rejected');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 1, minChange: 0.1 });
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 0, 14.7, 80, false, 500);
  check('afr=0 rejected', rec === null);
  const recRail = t.sample(ve, xBins, yBins, 2100, 35, 24, 14.7, 80, false, 600);
  check('afr=24 (beyond rail 19.5) rejected', recRail === null);
}

console.log('filter: fuel-cut rejected');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 1, minChange: 0.1 });
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 17, 14.7, 80, true, 700);
  check('fuel-cut sample rejected', rec === null);
}

console.log('lambda normalisation: lambda 0.88 -> AFR 12.94 both sides');
{
  check('normaliseToAfr(0.88) = 12.936', Math.abs(normaliseToAfr(0.88) - 12.936) < 0.01, `got ${normaliseToAfr(0.88)}`);
  check('normaliseToAfr(14.7) stays 14.7', normaliseToAfr(14.7) === 14.7);
}

console.log('cell lock: locked cells never recommended/applied');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 1, minChange: 0.1 });
  t.lockCell(1, 1, true);
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 15.5, 14.7, 80, false, 800);
  check('locked cell yields no recommendation', rec === null);
  t.lockCell(1, 1, false);
  const rec2 = t.sample(ve, xBins, yBins, 2100, 35, 15.5, 14.7, 80, false, 900);
  check('unlocked cell yields recommendation again', rec2 !== null);
}

console.log('delay correlation: AFR attributed to the cell `delay` ms ago');
{
  // delay fixed 300 ms. At t=100 the engine is at (2100, 35) -> cell (1,1).
  // Later, use a current sample at a different cell (4100, 75) -> cell (2,2);
  // the delayed AFR read now corresponds to the OLD cell (1,1) at t=100+300.
  const t = new AutoTuner({ delayMode: 'fixed', delayMs: 300, baseWeight: 1, minChange: 0.1, strictDelayMatch: false, maxRpmJump: 5000, maxLoadJump: 200 });
  t.sample(ve, xBins, yBins, 2100, 35, 14.7, 14.7, 80, false, 100);   // seed history at (1,1)
  t.sample(ve, xBins, yBins, 2100, 35, 14.7, 14.7, 80, false, 100);   // identical-ish
  const rec = t.sample(ve, xBins, yBins, 4100, 75, 14.5, 14.7, 80, false, 400);
  // The 4100/75 current sample: delay 300 -> target time 100 -> (1,1) cell.
  check('delayed sample updates cell (1,1)', rec !== null && rec.x === 1 && rec.y === 1, rec ? `(${rec.x},${rec.y})` : 'null');
}

console.log('nearest bin lookup');
{
  check('rpm 3900 -> bin 2', nearestBinIndex(xBins, 3900) === 2, `got ${nearestBinIndex(xBins, 3900)}`);
  check('rpm 4900 -> bin 2 (nearest 4000)', nearestBinIndex(xBins, 4900) === 2, `got ${nearestBinIndex(xBins, 4900)}`);
  check('rpm 1000 -> bin 1', nearestBinIndex(xBins, 1000) === 0 || nearestBinIndex(xBins, 1000) === 1);
  check('above max -> last', nearestBinIndex(xBins, 9000) === 3);
  check('below min -> 0', nearestBinIndex(xBins, -10) === 0);
}

console.log('delay model functions');
{
  check('rpm curve idle 800 -> 200ms', Math.abs(rpmCurveDelayMs(800) - 200) < 0.01, `got ${rpmCurveDelayMs(800)}`);
  check('rpm curve redline 6000 -> 50ms', Math.abs(rpmCurveDelayMs(6000) - 50) < 0.01, `got ${rpmCurveDelayMs(6000)}`);
  const f = flowDelayMs(800, 40, 200, 120);
  check('flow model anchored at (800,40)=200ms', Math.abs(f - 200) < 0.01, `got ${f}`);
  const fHigh = flowDelayMs(6000, 100, 200, 120);
  check('flow delay shorter at high flow', fHigh < 200, `got ${fHigh}`);
}

console.log('apply respects authority max (mag %)');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 1, minChange: 0.1, applyAuthorityMax: 0.05 }); // 5% cap
  // Force a huge target difference: afr 18 vs target 9 (still in rail) => ~2x -> delta ~+100%
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 18, 9, 80, false, 1000);
  check('rec exists', !!rec);
  if (rec) {
    const g = t.apply(rec, ve.map((r) => [...r]));
    const y = rec.y, x = rec.x;
    const delta = g[y][x] - 50;
    check('applied change capped at 5% (2.5 VE)', Math.abs(delta) <= 50 * 0.05 + 0.001, `delta=${delta}`);
    check('value increased (still rich->fuel)', g[y][x] > 50, `v=${g[y][x]}`);
  }
}

console.log('apply skips locked cells');
{
  const t = new AutoTuner({ ...noDelay, baseWeight: 1, minChange: 0.1 });
  const rec = t.sample(ve, xBins, yBins, 2100, 35, 15.5, 14.7, 80, false, 1100);
  check('rec exists before lock', !!rec);
  if (rec) {
    t.lockCell(rec.y, rec.x, true);
    const g = t.apply(rec, ve.map((r) => [...r]));
    check('apply leaves locked cell unchanged', g[rec.y][rec.x] === 50, `v=${g[rec.y][rec.x]}`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
