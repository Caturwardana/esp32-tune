// Curve [CurveEditor] parser + read/write self-test.
// Verifies: INI [CurveEditor] blocks parse into curveRefs; DemoHub resolves
// the bins/values through the real readArray path; writeCurve round-trips.
// Run: npx tsx scripts/curve-test.mts   (tsx direct ESM — full module graph)

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseIni } from '../src/lib/iniParser';
import { DemoHub } from '../src/lib/demoHub';

const INI = `
[MegaTune]
signature = "speeduino curve-test"

[Constants]
page = 1
pageSize = 256
; taeBins[4] %/s scale 10
taeBins    = array, U08, 23, [ 4], "%/s", 10.0, 0.0, 0, 2550, 0
taeRates   = array, U08, 27, [ 4], "%", 1.0, 0.0, 0, 255, 0

[CurveEditor]
curve = time_accel_tpsdot_curve, "TPS based AE"
    columnLabel = "TPSdot", "Added"
    xAxis = 0, 1200, 6
    yAxis = 0, 250, 4
    xBins = taeBins, TPSdot
    yBins = taeRates
`;

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}

console.log('— [CurveEditor] parsing —');
const def = parseIni(INI);
const curve = def.curveRefs.get('time_accel_tpsdot_curve');
check('curveRefs has the curve', !!curve);
check('title parsed', curve?.title === 'TPS based AE');
check('xAxis parsed', !!curve && curve.xAxis[0] === 0 && curve.xAxis[1] === 1200 && curve.xAxis[2] === 6);
check('yAxis parsed', !!curve && curve.yAxis[0] === 0 && curve.yAxis[1] === 250 && curve.yAxis[2] === 4);
check('xBinsField + channel', !!curve && curve.xBinsField === 'taeBins' && curve.xChannel === 'TPSdot');
check('columnLabel', !!curve && curve.columnLabel[0] === 'TPSdot' && curve.columnLabel[1] === 'Added');
check('bins array parsed from Constants page', def.allByName.has('taeBins') && def.allByName.has('taeRates'));

console.log('— readCurve / writeCurve (DemoHub) —');
const hub = new DemoHub(50);
await hub.parseIniText(INI);
const read = await hub.readCurve('time_accel_tpsdot_curve');
check('read: 4 points', read.xBins.length === 4 && read.yBins.length === 4);
check('read: arrays are finite', read.xBins.every(Number.isFinite) && read.yBins.every(Number.isFinite));

// Write then read back (writeCurve writes only the Y bins; X bins are the
// firmware-fixed bin positions, read-only as in LibreTune).
const writeY = [10, 60, 40, 90];
await hub.writeCurve('time_accel_tpsdot_curve', [0, 400, 800, 1200], writeY);
const back = await hub.readCurve('time_accel_tpsdot_curve');
check('write/read Y round-trips', writeY.every((v, i) => back.yBins[i] === v));
check('X bins remain read-only (size preserved)', back.xBins.length === writeY.length);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
