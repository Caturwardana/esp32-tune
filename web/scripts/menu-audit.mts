// menu-audit.mts — measure how much of the reference INI's [Menu] tree the
// web app can open: table / mapped table / curve / dialog-settings, and
// list every leaf that currently has NO handler (a port gap).
// Run: npx tsx scripts/menu-audit.mts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseIni } from '../src/lib/iniParser';
import { resolveMenuRef, resolveDialogFields } from '../src/lib/iniUtils';

const ini = readFileSync(join(import.meta.dirname, '../../reference_speeduino.ini'), 'utf8');
const def = parseIni(ini);
const byName = def.allByName;
const covered: string[] = [];
const missing: string[] = [];

/** Collect curve IDs reachable from a dialog via `panel = <curve-ref>` chains. */
const collectPanelCurves = (dialogName: string, d: any): string[] => {
  const seen = new Set<string>();
  const out = new Set<string>();
  const walk = (t: string) => {
    if (seen.has(t)) return;
    seen.add(t);
    const dlg = d.dialogs.get(t);
    if (!dlg) return;
    for (const comp of dlg.components) {
      if (comp.type !== 'Panel') continue;
      const c = d.curveRefs.get(comp.name);
      if (c) { out.add(c.name); continue; }
      walk(comp.name);
    }
  };
  walk(dialogName);
  return [...out];
};

const sweep = (nodes: any[]) => {
  for (const n of nodes) {
    if (n.type === 'folder') { sweep(n.children || []); continue; }
    if (n.type === 'separator' || n.type === 'special' || n.type === 'dialog') continue;
    const ref = n.ref || '';
    if (!ref) { missing.push('(no ref) ' + n.label); continue; }
    if (byName.get(ref)) { covered.push('TABLE ' + ref); continue; }
    const resolved = resolveMenuRef(ref, byName, def.tableDefs);
    if (resolved) { covered.push('TABLE-MAP ' + ref + '->' + resolved); continue; }
    const c = def.curveRefs.get(ref);
    if (c) {
      const y = byName.get(c.yBinsField);
      if (y && y.kind === 'array') { covered.push('CURVE ' + ref); continue; }
      missing.push('CURVE-PC ' + ref); continue;
    }
    if (ref.startsWith('std_')) { covered.push('SPECIAL ' + ref); continue; }
    const f = resolveDialogFields(ref, def);
    if (f.length) { covered.push('DIALOG ' + ref + ':' + f.length); continue; }
    // Help topics (helpGeneral → "Speeduino Help") route to a note panel.
    if (/^help/i.test(ref)) { covered.push('HELP-NOTE ' + ref); continue; }
    // A dialog whose only content is an embedded [CurveEditor] curve panel
    // (primePW, pwmFan) — open the curve editor for that curve.
    if (def.dialogs.has(ref)) {
      const curves = collectPanelCurves(ref, def);
      if (curves.length) { covered.push('DIALOG-CURVE ' + ref + '->' + curves.join('+')); continue; }
      const dl = def.dialogs.get(ref);
      if (dl && dl.components.some((c: any) => c.type === 'Label' || c.readOnly)) {
        covered.push('DIALOG-NOTE ' + ref); continue;
      }
      missing.push('DIALOG-EMPTY ' + ref); continue;
    }
    missing.push('UNKNOWN ' + ref);
  }
};
sweep(def.menuTree);
console.log('COVERED:', covered.length);
console.log('MISSING:', missing.length);
for (const m of missing) console.log('  -', m);
// Gate: any unreachable [Menu] leaf fails the audit (CI turns this into a red).
if (missing.length > 0) process.exit(1);
