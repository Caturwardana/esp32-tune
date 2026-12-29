// Speeduino INI parser (part 1: types + tokenizer)
//
// Parses enough of the TunerStudio/msEnvelope INI syntax to drive a tuner
// from the browser:
//   - [Constants] page layout: pageSize, pageIdentifier, pageReadCommand,
//     pageValueWrite, burnCommand, endianness
//   - [OutputChannels] realtime channel map: scalar / bits / array
//   - Table & curve definitions (array fields on each page)
// Mirrors what libretune-core's ini/ module does, but only what the browser needs.

export type IniValueKind = 'scalar' | 'array' | 'bits' | 'computed';

export interface IniField {
  name: string;
  kind: IniValueKind;
  type: string;          // U08, S16, ...
  offset: number;        // bytes within page (computed)
  shape?: number[];      // e.g. [16,16] 2D table, [16] 1D bins
  units: string;
  scale: number;
  translate: number;
  lo: number;
  hi: number;
  digits: number;
  bitFrom?: number;
  bitTo?: number;
  bitLabels?: string[];
  page: number;
  computedExpr?: string;  // for computed channels: {expr} -> expr
  /** True for [PcVariables] entries — PC-computed/current-value locals, not
   *  read back from an ECU page. LibreTune marks them `is_pc_variable` and
   *  renders them from the tune cache. */
  isPcVariable?: boolean;
}

export interface IniPage {
  page: number;
  size: number;
  fields: IniField[];
}

/**
 * A component inside an INI [UserDefined] dialog — the same shape LibreTune's
 * core parses from TunerStudio dialogs (`field =`/`checkbox =`/`slider =`/
 * `panel =` lines).
 */
export interface DialogComponent {
  type: 'Field' | 'Checkbox' | 'Slider' | 'Panel' | 'Label';
  label?: string;
  text?: string;
  name?: string;          // constant name for Field/Checkbox/Slider; panel name for Panel
  position?: string;      // North/South/East/West/Center for Panel placement
  flip_value?: boolean;   // Checkbox: checked ⇄ 0 when true
  readOnly?: boolean;     // displayOnlyField: shown read-only by TunerStudio
}

/** A parsed INI [UserDefined] dialog (name -> definition). */
export interface DialogRef {
  name: string;
  title: string;
  components: DialogComponent[];
  topicHelp?: string;
}

/**
 * One `[TableEditor]` table entry (`table = name, mapName, "Title", page`
 * plus nested xBins / yBins / zBins / xyLabels). Mirrors LibreTune's
 * TableDefinition enough for menu→grid resolution: menus reference tables by
 * their *map_name* (e.g. `veTable1Map`), the tuner edits the *zBins* array
 * field. Keeping the source-of-truth mapping lets the web menu open exactly
 * the same grids LibreTune opens — no more guessing from names.
 */
export interface TableDef {
  /** TableDefinition.name (`veTable1Tbl`). */
  name: string;
  /** map_name — what [Menu] subMenu refs point at (`veTable1Map`). */
  mapName: string;
  /** "VE Table" — display title. */
  title: string;
  /** INI page the zBins array lives on. */
  page: number;
  /** xBins array field (e.g. `rpmBins`). */
  xBins?: string;
  /** yBins array field (e.g. `fuelLoadBins`). */
  yBins?: string;
  /** xBins output channel (e.g. `rpm`) — live cursor axis. */
  xChannel?: string;
  /** yBins output channel (e.g. `fuelLoad`). */
  yChannel?: string;
  /** zBins array field (e.g. `veTable`) — the grid the user edits. */
  zBins?: string;
  /** xyLabels = "X Label", "Y Label" */
  xLabel?: string;
  yLabel?: string;
}

/** One node in the INI [Menu] tree — mirrors LibreTune's SidebarNode. */
export interface MenuNode {
  id: string;
  label: string;            // display label (mnemonic & removed)
  rawLabel?: string;        // original label (may contain '&')
  type: 'folder' | 'table' | 'dialog' | 'special' | 'separator';
  /** table/dialog key from INI (subMenu target). */
  ref?: string;
  /** optional INI visibility expression { ... } (not evaluated for now). */
  condition?: string;
  /** special std_* names: std_realtime, std_constants, ... */
  special?: string;
  children?: MenuNode[];
}

/** A 1D curve from INI [CurveEditor] (mirrors LibreTune CurveData). */
export interface CurveRef {
  name: string;              // curve ID from `curve = id, "title"` (map key)
  title: string;             // INI label, e.g. "TPS based AE"
  columnLabel: string[];     // [xLabel, yLabel]
  xBinsField: string;        // array field holding the X bin values (taeBins)
  xChannel?: string;         // realtime channel for the live cursor (e.g. TPSdot/rpm)
  yBinsField: string;        // array field holding the Y values (taeRates, from `yBins =`)
  xAxis: [number, number, number];  // [min, max, divisions]
  yAxis: [number, number, number];
}

export interface EcuDefinition {
  signature: string;
  endianness: 'little' | 'big';
  nPages: number;
  pageSizes: number[];
  readCommand: string;
  writeCommand: string;
  burnCommand: string;
  pageIdentifier: string[];
  pages: IniPage[];
  ochBlockSize: number;
  ochGetCommand: string;
  ochFields: IniField[];
  allByName: Map<string, IniField>;
  /** top-level INI [Menu] tree (categories like LibreTune sidebar). */
  menuTree: MenuNode[];
  menuDialogPage?: number;
  /** INI [CurveEditor] 1D curves (name -> definition). */
  curveRefs: Map<string, CurveRef>;
  /** IniField name -> its factory default value(s) from [ConstantsExtensions]
   *  defaultValue. Lets the settings panel offer/edit values offline (no ECU). */
  defaults: Map<string, number[]>;
  /** INI [UserDefined] dialogs (name -> definition) — what settings menu
   *  items open, exactly like LibreTune's dialog system. */
  dialogs: Map<string, DialogRef>;
  /** INI [TableEditor] entries keyed by map_name (`veTable1Map` → the
   *  `veTable1Tbl` table + zBins grid field). Menus reference map_names. */
  tableDefs: Map<string, TableDef>;
  /** [PcVariables] constants (PC-computed locals; not ECU pages). */
  pcVars: Map<string, IniField>;
}

export const TYPE_SIZE: Record<string, number> = {
  U08: 1, S08: 1, U8: 1, S8: 1,
  U16: 2, S16: 2,
  U32: 4, S32: 4,
};

// ---------------------------------------------------------------------------
// Tokenizing helpers
// ---------------------------------------------------------------------------

// Remove comments (; to end of line, except inside string literals) and
// trailing whitespace per line.
export function stripComments(line: string): string {
  let inStr = false;
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inStr = !inStr;
    if (ch === ';' && !inStr) break;
    out += ch;
  }
  return out.replace(/\s+$/, '');
}

// Split a value line on commas, respecting double-quoted strings as one token.
export function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') { inStr = !inStr; continue; }
    if (ch === ',' && !inStr) { parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts;
}

export function unquote(s: string): string {
  return s.replace(/^"|"$/g, '').trim();
}

/**
 * Split a value line at the top level on **commas OR whitespace** outside
 * quotes/braces/brackets — mirrors LibreTune's `split_ini_line` +
 * `split_on_bare_whitespace` used for menu lines (`subMenu = dwell_tblMap
 * "Dwell Map", {useDwellMap}` has no comma between target and label, so
 * comma-only splitting glued them into one token and broke those menu
 * items). Quoted strings, `{...}` conditions and `[a:b]` ranges stay whole.
 */
export function splitSubTok(s: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let inStr = false;
  let braces = 0;
  let brackets = 0;
  const flush = () => { if (cur.trim().length) parts.push(cur.trim()); cur = ''; };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') { inStr = !inStr; cur += ch; continue; }
    if (inStr) { cur += ch; continue; }
    if (ch === '{') { braces++; cur += ch; continue; }
    if (ch === '}') { braces--; cur += ch; continue; }
    if (ch === '[') { brackets++; cur += ch; continue; }
    if (ch === ']') { brackets--; cur += ch; continue; }
    if (braces <= 0 && brackets <= 0 && (ch === ',' || /\s/.test(ch))) { flush(); continue; }
    cur += ch;
  }
  flush();
  return parts;
}

// Strip a trailing inline comment (no string awareness needed for numbers).
export function stripInline(s: string): string {
  const idx = s.indexOf(';');
  return idx >= 0 ? s.slice(0, idx).trim() : s.trim();
}

export function parseNumber(s: string): number {
  return parseFloat(s.trim());
}

// ---------------------------------------------------------------------------
// Menu ref -> table field resolution
// ---------------------------------------------------------------------------
// Speeduino [Menu] subMenu refs name *dialog* targets (veTableDialog,
// sparkTbl, afrTable1Tbl, fuel2Map, ...) but the tuner edits the raw array
// field. Resolve a ref to the real 2D-table field name:
//   1. exact match in allByName,
//   2. strip trailing Dialog/Tbl/Map suffix,
//   3. known Speeduino aliases (sparkTbl -> advTable1, fuelTable2Dialog -> veTable2, ...),
//   4. case/fuzzy fallback.
export const MENU_REF_ALIASES: Record<string, string> = {
  sparkTbl: 'advTable1',
  sparkTable2Dialog: 'advTable2',
  sparkTableDialog: 'advTable1',
  fuelTable2Dialog: 'veTable2',
  fuelTableDialog: 'veTable',
  fuel2Map: 'veTable2',
  fuelMap: 'veTable',
  veTableDialog: 'veTable',
  afrTable1Tbl: 'afrTable',
  afrTable1Dialog: 'afrTable',
  afrTable1Map: 'afrTable',
  afrTableDialog: 'afrTable',
  lambdaTable1Tbl: 'lambdaTable',
  lambdaTable1Dialog: 'lambdaTable',
  lambdaTable1Map: 'lambdaTable',
  lambdaTableDialog: 'lambdaTable',
  boostDialog: 'boostTable',
  boostTbl: 'boostTable',
  boostMap: 'boostTable',
  vvtTableDialog: 'vvtTable',
  vvtTbl: 'vvtTable',
  vvtMap: 'vvtTable',
  vvt2Tbl: 'vvt2Table',
  vvt2Map: 'vvt2Table',
  stagingTableDialog: 'stagingTable',
  stagingMap: 'stagingTable',
  boostDutyLookup: 'boostTableDutyLookup',
  dwell_map: 'dwellTable',
  dwell_tblMap: 'dwellTable',
  dwellTableDialog: 'dwellTable',
  warmup: 'warmup',
};

/**
 * Resolve a [Menu] subMenu ref to an array field name (for editing), or null.
 * Order mirrors LibreTune's menu→grid resolution:
 *   1. exact match in allByName (the ref may already be the zBins array),
 *   2. a `[TableEditor]` map_name → zBins lookup (veTable1Map → veTable),
 *   3. exact match by the table def's own name (veTable1Tbl → its zBins),
 *   4. known Speeduino aliases (sparkTbl -> advTable1, ...),
 *   5. strip common dialog suffixes,
 *   6. case/fuzzy fallback.
 */
export function resolveMenuRef(
  ref: string,
  byName: Map<string, IniField>,
  tableDefs?: Map<string, TableDef>,
): string | null {
  const clean = ref.trim();
  if (byName.has(clean)) return clean;
  if (tableDefs) {
    // Menus reference tables by map_name; the tuner edits the zBins field.
    const byZ = (d: TableDef) => (d.zBins && byName.has(d.zBins) ? d.zBins : null);
    // try as map_name first, then as the table's own name
    const asMap = tableDefs.get(clean);
    if (asMap) { const z = byZ(asMap); if (z) return z; }
    for (const d of tableDefs.values()) {
      if (d.name === clean) { const z = byZ(d); if (z) return z; }
    }
  }
  const alias = MENU_REF_ALIASES[clean];
  if (alias && byName.has(alias)) return alias;
  // strip common dialog suffixes
  for (const re of [/Dialog$/i, /Tbl$/i, /TableDialog$/i, /_map$/i, /Map$/i]) {
    const cand = clean.replace(re, '');
    if (cand && cand !== clean && byName.has(cand)) return cand;
  }
  // case-insensitive exact match
  for (const name of byName.keys()) {
    if (name.toLowerCase() === clean.toLowerCase()) return name;
  }
  return null;
}

/**
 * Flatten a [UserDefined] dialog into the ordered list of constant fields it
 * references — the exact set LibreTune's DialogRenderer would show for the
 * menu item that opens `dialogName`. Recurses into `panel =` components and
 * synthesizes the built-in TunerStudio `std_injection` panel (which the INI
 * never defines but Speeduino's Engine Constants references) — a faithful
 * port of `libretune_core::EcuDefinition::std_panel_definition`.
 * Returns the (label, fieldName) pairs; unknown constant names and pure
 * label/text components are skipped.
 */
export function resolveDialogFields(dialogName: string, def: EcuDefinition): { label: string; name: string }[] {
  const seen = new Set<string>();
  const out: { label: string; name: string }[] = [];

  // Built-in TunerStudio panels, synthesized from the constants present
  // (ordered to match the TS panel the user expects).
  const stdPanels: Record<string, [title: string, fields: [string, string][]]> = {
    std_injection: ['Injection Setup', [
      ['algorithm', 'Control Algorithm'],
      ['reqFuel', 'Required Fuel'],
      ['nCylinders', 'Number of Cylinders'],
      ['twoStroke', 'Engine Stroke'],
      ['engineType', 'Engine Type'],
      ['injType', 'Injector Type'],
      ['divider', 'Injector Divider'],
      ['alternate', 'Injection Timing'],
      ['nInjectors', 'Number of Injectors'],
      ['injOpen', 'Injector Open Time'],
    ]],
    std_ms3Rtc: ['Real Time Clock', [['rtc_trim', 'RTC Trim (ppm)']]],
  };

  const walk = (target: string): void => {
    if (seen.has(target)) return;
    seen.add(target);
    const dialog = def.dialogs.get(target);
    if (dialog) {
      for (const comp of dialog.components) {
        if (comp.type === 'Panel') { walk(comp.name || ''); continue; }
        if (comp.type === 'Field' || comp.type === 'Checkbox' || comp.type === 'Slider') {
          const fname = comp.name || '';
          if (def.allByName.has(fname)) out.push({ label: comp.label || fname, name: fname });
          continue;
        }
        // Label / text / other component types skipped
      }
      return;
    }
    const std = stdPanels[target];
    if (std) {
      for (const [cname, label] of std[1]) {
        if (def.allByName.has(cname)) out.push({ label, name: cname });
      }
    }
  };

  walk(dialogName);
  return out;
}

/**
 * Collect the [CurveEditor] curve IDs reachable from a dialog via
 * `panel = <curve-ref>` chains (primePW → priming_pw_curve, pwmFan →
 * pwm_fan_curve, idleAdvanceSettings → idle_advance_curve + iacClosedLoop).
 * When a menu item opens such a dialog, LibreTune renders the embedded curve
 * editors; on mobile we open the first curve directly.
 */
export function collectPanelCurves(dialogName: string, def: EcuDefinition): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const walk = (target: string): void => {
    if (seen.has(target)) return;
    seen.add(target);
    const dialog = def.dialogs.get(target);
    if (!dialog) return;
    for (const comp of dialog.components) {
      if (comp.type !== 'Panel') continue;
      const c = def.curveRefs.get(comp.name || '');
      if (c) { if (!out.includes(c.name)) out.push(c.name); continue; }
      walk(comp.name || '');
    }
  };
  walk(dialogName);
  return out;
}
