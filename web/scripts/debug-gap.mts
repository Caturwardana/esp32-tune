// debug-gap.mts — walk the menu tree exactly like menu-audit and print what
// each gap node looks like (type, ref with char codes), to find why
// resolveMenuRef behaves differently inside the sweep.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseIni } from '../src/lib/iniParser';
import { resolveMenuRef, resolveDialogFields } from '../src/lib/iniUtils';

const ini = readFileSync(join(import.meta.dirname, '../../reference_speeduino.ini'), 'utf8');
const def = parseIni(ini);
const byName = def.allByName;

const sweep = (nodes: any[], path: string) => {
  for (const n of nodes) {
    if (n.type === 'folder') { sweep(n.children || [], path + '/' + n.label); continue; }
    if (n.type === 'separator' || n.type === 'special' || n.type === 'dialog') continue;
    const ref = n.ref || '';
    const resolved = resolveMenuRef(ref, byName);
    const f = resolveDialogFields(ref, def);
    if (!byName.get(ref) && !resolved && !f.length && !ref.startsWith('std_')) {
      const curveOk = (() => { const c = def.curveRefs.get(ref); return !!(c && byName.get(c.yBinsField)); })();
      console.log(`GAP path=${path} type=${n.type} label=${JSON.stringify(n.label)} ref=${JSON.stringify(ref)} resolved=${JSON.stringify(resolved)} dialogFields=${f.length} curveOk=${curveOk}`);
    }
  }
};
sweep(def.menuTree, '');
