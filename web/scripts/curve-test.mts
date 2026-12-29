// Curve [CurveEditor] parser + read/write self-test.
// Verifies: INI [CurveEditor] blocks parse into curveRefs; DemoHub resolves
// the bins/values through the real readArray path; writeCurve round-trips.
// Run: npx tsx scripts/curve-test.mts   (tsx direct ESM — full module graph)

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseIni } from '../src/lib/iniParser';
import { resolveDialogFields } from '../src/lib/iniUtils';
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

// Offline constants: parse [ConstantsExtensions] defaultValue, and DemoHub
// (not connected) reads them back + can stage writes offline.
const INI2 = `
[MegaTune]
signature = "speeduino offline-test"

[Constants]
page = 1
pageSize = 256
sparkMode = scalar, U08, 0, "", 1, 0, 0, 4, 0
nInjectors = scalar, U08, 1, "", 1, 0, 1, 8, 0
stoich    = scalar, U16, 2, "AFR", 0.1, 0, 7, 18, 1

[ConstantsExtensions]
defaultValue = sparkMode, 0
defaultValue = nInjectors, 4
defaultValue = stoich, 14.7
`;
console.log('— offline constants ([ConstantsExtensions]) —');
const def2 = parseIni(INI2);
check('defaults: sparkMode=0', def2.defaults.get('sparkMode')?.[0] === 0);
check('defaults: nInjectors=4', def2.defaults.get('nInjectors')?.[0] === 4);
check('defaults: stoich=14.7', Math.abs((def2.defaults.get('stoich')?.[0] ?? 0) - 14.7) < 1e-9);
const hub2 = new DemoHub(50);
await hub2.parseIniText(INI2);
// DemoHub not connected: readConstantState falls back to defaults.
const st0 = await hub2.readConstantState();
check('offline read: sparkMode default', st0.sparkMode === 0);
check('offline read: nInjectors default', st0.nInjectors === 4);
// Staging a write offline marks values; demo writes through to in-memory page.
await hub2.writeConstantState({ sparkMode: 2, nInjectors: 6 });
const st1 = await hub2.readConstantState();
check('offline staged: sparkMode=2', st1.sparkMode === 2);
check('offline staged: nInjectors=6', st1.nInjectors === 6);

// Dialog-based constants: a [UserDefined] dialog with a nested panel —
// resolveDialogFields must flatten exactly its own fields (not all 400).
const INI3 = `
[MegaTune]
signature = "speeduino dialog-test"

[Constants]
page = 1
pageSize = 256
algorithm = bits, U08, 0, [0], 1, 0, 0, 3, 0
reqFuel = scalar, U08, 1, "ms", 0.1, 0, 0, 30, 1
nCylinders = scalar, U08, 2, "", 1, 0, 1, 8, 0
pinLayout = scalar, U08, 3, "", 1, 0, 0, 255, 0
stoich = scalar, S16, 4, "AFR", 0.1, 0, 7, 18, 1
otherConst = scalar, U08, 6, "", 1, 0, 0, 255, 0

[UserDefined]
dialog = injDialog, "Injection Setup", xAxis
  field = "Control Algorithm", algorithm
  field = "Required Fuel", reqFuel
  checkbox = "Use stoich", stoich
dialog = engineDialog, "Engine Constants", border
  panel = injDialog, West
  field = "Board Layout", pinLayout
`;
const def3 = parseIni(INI3);
check('dialogs parsed', def3.dialogs.size === 2);
check('dialog title', def3.dialogs.get('engineDialog')?.title === 'Engine Constants');
const flat = resolveDialogFields('engineDialog', def3);
check('engineDialog flattens panel+field -> 4', flat.length === 4);
check('engineDialog contains reqFuel (from panel list)', flat.some((x) => x.name === 'reqFuel'));
check('engineDialog contains algorithm (from panel list)', flat.some((x) => x.name === 'algorithm'));
check('engineDialog contains pinLayout (own field)', flat.some((x) => x.name === 'pinLayout'));
check('engineDialog excludes unrelated const', !flat.some((x) => x.name === 'otherConst'));
check('panel labels carried', flat.find((x) => x.name === 'pinLayout')?.label === 'Board Layout');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
