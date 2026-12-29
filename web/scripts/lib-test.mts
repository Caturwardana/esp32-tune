// units.ts + tableOps.ts self-test (follows the autotune-test.mts pattern:
// loads the TS source, strips imports/exports, evaluates, asserts).
// Run: npx tsx scripts/lib-test.mts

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

const units = loadTs('lib/units.ts');
const tableOps = loadTs('lib/tableOps.ts');
const bundle = `${units}\n${tableOps}\nexport { stoichAfr, UNITS, displayChannel, setEqual, addOffset, scale, interpolate, interpolateLinear, smooth, rebin };`;
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const {
  stoichAfr, UNITS, displayChannel,
  setEqual, addOffset, scale, interpolate, interpolateLinear, smooth, rebin,
} = mod;

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}
function near(a: number, b: number, eps = 1e-9) { return Math.abs(a - b) <= eps; }

console.log('— units —');
check('stoich gasoline 14.7', near(stoichAfr(), 14.7));
check('stoich E85 9.8', near(stoichAfr('E85'), 9.8));
check('C→F freezing', near(UNITS.celsiusToFahrenheit(0), 32));
check('F→C boiling', near(UNITS.fahrenheitToCelsius(212), 100));
check('kPa→PSI standard', near(UNITS.kpaToPsi(101.325), 14.6959, 1e-3));
check('psi→kPa roundtrip', near(UNITS.psiToKpa(UNITS.kpaToPsi(250)), 250, 1e-6));
check('lambda 1.0 → 14.7 AFR', near(UNITS.lambdaToAfr(1.0), 14.7));
check('afr 12 → lambda 0.816', near(UNITS.afrToLambda(12), 12 / 14.7, 1e-6));
check('kmh→mph 100 → 62.14', near(UNITS.kmhToMph(100), 62.137, 1e-3));
check('mph→kmh roundtrip', near(UNITS.mphToKmh(UNITS.kmhToMph(88)), 88, 1e-6));
check('imperial coolant shows °F', displayChannel('coolant', 100, 'imperial').unit === '°F');
check('imperial coolant 100C→212F', near(displayChannel('coolant', 100, 'imperial').v, 212));
check('metric map shows kPa', displayChannel('map', 100, 'metric').unit === 'kPa');
check('imperial map → psi', near(displayChannel('map', 101, 'imperial').v, UNITS.kpaToPsi(101)));
check('random channel passes through', near(displayChannel('rpm', 3000, 'imperial').v, 3000) && displayChannel('rpm', 3000, 'imperial').unit === undefined);

console.log('— tableOps —');
// setEqual within bounds
const g = [[1, 2, 3], [4, 5, 6]];
const eq = setEqual(g, [[0, 1], [1, 2]], 9);
check('setEqual sets selected', eq[0][1] === 9 && eq[1][2] === 9 && eq[0][0] === 1);
check('setEqual out-of-range no-op', setEqual(g, [[9, 9], [0, 0]], 7)[0][0] === 7);

const add = addOffset(g, [[0, 0], [1, 1]], 10);
check('addOffset', add[0][0] === 11 && add[1][1] === 15 && add[0][2] === 3);

const sc = scale(g, [[0, 1]], 2);
check('scale', sc[0][1] === 4 && sc[1][1] === 5);

const ip = interpolate([[0, 0], [0, 10]], [[0, 0], [0, 1], [1, 0], [1, 1]]);
check('interpolate center midpoint', near(ip[0][1], 0) && near(ip[1][0], 0) && near(ip[1][1], 10));

const gl = [[0, 10], [0, 10]];
const il = interpolateLinear(gl, [[0, 0], [0, 1], [1, 0], [1, 1]], 'row');
check('interpolateLinear row fills', near(il[0][1], 10) && near(il[1][0], 0) && near(il[1][1], 10));

const sm = smooth([[10, 10], [10, 10]], [[0, 0], [1, 1]], 1);
check('smooth constant stays constant', near(sm[0][0], 10));
const sm2 = smooth([[0, 0], [0, 100]], [[1, 1]], 1);
check('smooth corner mixes neighbours', sm2[1][1] > 30 && sm2[1][1] < 50);

const reb = rebin([0, 10], [0, 10], [[0, 100], [0, 100]], [0, 5, 10], [0, 5, 10], true);
check('rebin bilinear mid value 50', near(reb.z[1][1], 50, 1e-6));
const reb2 = rebin([0, 10], [0, 10], [[1, 2]], [0, 10], [0, 10], false);
check('rebin copy no-interp', reb2.z[0][0] === 1 && reb2.z[0][1] === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
