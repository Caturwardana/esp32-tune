// probe.mts — inspect why specific menu targets are gaps.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseIni } from '../src/lib/iniParser';
import { resolveMenuRef } from '../src/lib/iniUtils';

const ini = readFileSync(join(import.meta.dirname, '../../reference_speeduino.ini'), 'utf8');
const def = parseIni(ini);
const byName = def.allByName;

for (const ref of ['gaugeLimits', 'io_summary', 'primePW', 'idleAdvanceSettings', 'pwmFan', 'veTable1Map', 'sparkMap', 'dwell_tblMap', 'stagingMap', 'boostDutyLookup', 'vvtMap', 'vvt2Map', 'wmiMapMap', 'wmiTbl', 'stm32cmd', 'helpGeneral']) {
  const d = def.dialogs.get(ref);
  const field = byName.get(ref);
  const resolved = resolveMenuRef(ref, byName);
  const line = `${ref} | field=${field ? field.kind : '—'} | resolveMenuRef=${resolved || '—'} | dialog=${d ? d.components.map((c) => (c.type === 'Panel' ? 'P:' + c.name : c.type + ':' + (c.name || (c as any).text || ''))).slice(0, 12).join(' ') + ' (n=' + d.components.length + ')' : '—'}`;
  console.log(line);
}
