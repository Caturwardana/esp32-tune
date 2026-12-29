// Counts [CurveEditor] curves parsed from the real reference_speeduino.ini
// and lists a couple, so the parser is validated against the actual file.
// Run: npx tsx scripts/curve-count.mts
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseIni } from '../src/lib/iniParser';

const iniPath = join(import.meta.dirname, '..', '..', 'reference_speeduino.ini');
const ini = readFileSync(iniPath, 'utf8');
const def = parseIni(ini);

console.log('curves parsed:', def.curveRefs.size);
let missing = 0;
for (const [id, c] of def.curveRefs) {
  const y = def.allByName.get(c.yBinsField);
  if (!y || y.kind !== 'array') { missing++; console.log('  ✗ Y missing for', id, '->', c.yBinsField); }
  if (c.xBinsField && !def.allByName.has(c.xBinsField)) { missing++; console.log('  ✗ X missing for', id, '->', c.xBinsField); }
}
console.log('curves with resolvable X/Y arrays missing:', missing);
for (const [id, c] of [...def.curveRefs].slice(0, 3)) {
  console.log(`  - ${id}: ${c.title} (y=${c.yBinsField}, x=${c.xBinsField || '(none)'})`);
}
