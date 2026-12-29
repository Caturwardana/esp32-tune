// Speeduino INI parser (part 2: main parser)
//
// Scans an INI text and produces an EcuDefinition. Tolerant by design: unknown
// constructs are skipped, never thrown. Focus areas:
//   [Constants]   — protocol + page layout
//   page = N      — array/scalar/bits field schema on that page
//   [OutputChannels] — realtime channel map
//   #define / {expr} interpolation (basic numeric substitution)

import { EcuDefinition, IniField, MenuNode, TYPE_SIZE, CurveRef, DialogRef, DialogComponent, TableDef } from './iniUtils';
import { parseNumber, splitTopLevel, splitSubTok, stripComments, stripInline, unquote } from './iniUtils';

const STD_SPECIAL: Record<string, string> = {
  std_constants: 'Constants',
  std_enrichments: 'Enrichments',
  std_realtime: 'Realtime',
  std_warmup: 'Warmup',
  std_separator: 'Separator',
};

// Parse one TunerStudio dialog component line from [UserDefined]:
//   field           = "Label", name [, {vis}, {enable}]
//   checkbox        = "Label", name [, flipValue] [, {vis}, {enable}]
//   slider          = "Label", name [, horizontal] [, {vis}, {enable}]
//   panel           = panelName [, North|South|East|West|Center] [, {cond}]
//   field           = "text"            (single quoted token -> plain Label)
//   displayOnlyField = !"Label", name   (read-only display; ignore the prefix)
//   commandButton    = "Label", cmd     (ECU command button)
function parseDialogComponent(line: string): DialogComponent | null {
  const m = line.match(/^(field|checkbox|slider|panel|displayOnlyField|commandButton)\s*=\s*(.+)$/i);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  const parts = splitTopLevel(m[2]);
  if (!parts.length) return null;

  if (kind === 'panel') {
    const name = parts[0].trim();
    const position = parts.slice(1).find((p) => !p.trim().startsWith('{') && !p.trim().match(/^["']/))?.trim();
    return { type: 'Panel', name, position };
  }

  // `field = "#RPM"` / `field = !"text"` — label-only lines, with a leading
  // decoration char (`#`, `!`, `*`) TunerStudio uses for heading / note rows.
  const rawLabel = parts[0].trim();
  const labelOnly = parts.length === 1;
  const cleanLabel = unquote(rawLabel.replace(/^[#!*]/, '').trim());
  if (labelOnly || cleanLabel.length === 0 || !parts[1]) {
    return { type: 'Label', text: cleanLabel };
  }

  if (kind === 'field' || kind === 'displayonlyfield' || kind === 'commandbutton') {
    const fname = parts[1]?.trim().replace(/["']/g, '') || '';
    if (kind === 'commandbutton') return { type: 'Label', text: cleanLabel + ' (ECU command)' };
    // displayOnlyField points at a constant (often a bits/pin field); treat it
    // as a read-only Field so io_summary and friends can render.
    return { type: 'Field', label: cleanLabel, name: fname, readOnly: kind === 'displayonlyfield' };
  }
  if (kind === 'checkbox') {
    const flip = parts.slice(2).some((p) => /^flipValue$/i.test(p.trim()));
    return { type: 'Checkbox', label: cleanLabel, name: parts[1]?.trim().replace(/["']/g, '') || '', flip_value: flip };
  }
  // slider
  return { type: 'Slider', label: cleanLabel, name: parts[1]?.trim().replace(/["']/g, '') || '' };
}

// Trade a literal token such as "\x30" into its byte value, or -1 if not a byte.
function parseByteToken(token: string): number[] | null {
  // \{escaped} forms like \$tsCanId are handled by the caller (substituted).
  const t = token.replace(/^"|"$/g, '');
  if (/^\\x[0-9a-fA-F]{2}$/.test(t)) {
    return [parseInt(t.slice(2), 16)];
  }
  // \xNN\xMM inline
  const re = /\\x([0-9a-fA-F]{2})/g;
  let m;
  const out: number[] = [];
  let matches = false;
  while ((m = re.exec(t)) !== null) { out.push(parseInt(m[1], 16)); matches = true; }
  if (matches && out.length > 0) return out;
  return null;
}

/** Parse a page-block offset expression. Supports "lastOffset" + N (ints). */
function parseOffsetExpr(raw: string): { kind: 'last'; value?: number } | { kind: 'num'; value: number } {
  const s = stripInline(raw).trim();
  const lower = s.toLowerCase();
  if (lower.startsWith('lastoffset')) {
    const rest = s.slice('lastoffset'.length).trim()
      .replace(/\+/g, '').replace(/\s+/g, '');
    const n = rest.length ? parseInt(rest, 10) : 0;
    return { kind: 'last', value: isNaN(n) ? 0 : n };
  }
  // plain number
  const n = parseNumber(s);
  return { kind: 'num', value: isNaN(n) ? 0 : n };
}

export function parseIni(text: string): EcuDefinition {
  const lines = text.split(/\r?\n/);
  let section = '';
  const def: EcuDefinition = {
    signature: '',
    endianness: 'little',
    nPages: 0,
    pageSizes: [],
    readCommand: 'p%2i%2o%2c',
    writeCommand: 'M%2i%2o%2c%v',
    burnCommand: 'B%2i',
    pageIdentifier: [],
    pages: [],
    ochBlockSize: 0,
    ochGetCommand: '',
    ochFields: [],
    allByName: new Map(),
    menuTree: [],
    curveRefs: new Map(),
    defaults: new Map(),
    dialogs: new Map(),
    tableDefs: new Map(),
    pcVars: new Map(),
  };

  // Track current page while parsing page blocks & standalone fields.
  let currentPage = 0;
  let lastBytesInPage = 0;
  const fieldsByPage = new Map<number, IniField[]>();
  // Current [CurveEditor] curve being built (block-based; null outside).
  let curCurve: CurveRef | null = null;
  // Current [UserDefined] dialog being built (null outside).
  let curDialog: DialogRef | null = null;
  // Current [TableEditor] entry being built (null outside).
  let curTable: TableDef | null = null;

  const defineValues: Record<string, string> = {};
  const addField = (page: number, field: IniField) => {
    let list = fieldsByPage.get(page);
    if (!list) { list = []; fieldsByPage.set(page, list); }
    list.push(field);
    def.allByName.set(field.name, field);
  };

  const substitute = (s: string): string => {
    // Replace {expression} with defined values / numeric translations
    const re = /\{([^{}]+)\}/g;
    let out = s;
    let m;
    while ((m = re.exec(out)) !== null) {
      const key = m[1].trim();
      let val: string | undefined = undefined;
      // numeric fallback: just evaluate simple expressions
      const bare = key.replace(/[^0-9.+\-*\/ ]/g, '');
      if (defineValues[key] !== undefined) val = defineValues[key];
      else if (bare === key) val = String(evalSimple(key));
      if (val !== undefined) out = out.replace(m[0], val);
    }
    return out;
  };

  // Build a MenuNode for a subMenu/groupChildMenu line.
  // Format: subMenu = <ref>, "label", <page>, { condition }
  const menuLeaf = (
    ref: string,
    label?: string,
    condition?: string,
    special = false,
  ): MenuNode => {
    const lbl = label || ref;
    const clean = lbl.replace(/&/g, '');
    const isStd = Object.prototype.hasOwnProperty.call(STD_SPECIAL, ref);
    return {
      id: 'm_' + ref + '_' + (leafId++),
      label: clean,
      rawLabel: label,
      type: isStd ? 'special' : (special ? 'special' : (ref && !label ? 'folder' : 'table')),
      ref: isStd ? undefined : ref,
      special: isStd ? ref : undefined,
      condition,
    };
  };
  let leafId = 0;

  // Parse the raw [Menu] section body (collected lines) into the def.menuTree.
  const parseMenuBody = (lines: string[]) => {
    // stack of (type, label, ref) for nesting: we track folder boundaries.
    // Simplest robust approach: line-based indent-insensitive — each
    // menu=/groupMenu= opens a folder, subMenu=/groupChildMenu= a leaf.
    const root: MenuNode[] = [];
    let cur: MenuNode | null = null;
    let stack: { node: MenuNode; indent: number }[] = [];
    for (const raw of lines) {
      const clean = stripComments(raw).trim();
      if (clean.length === 0) continue;
      let indent = raw.search(/\S/);
      if (indent < 0) indent = 0;
      const m = clean.match(/^([A-Za-z_]+)\s*=\s*(.+)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].trim();
      let label: string | undefined, ref: string | undefined, cond: string | undefined, page: number | undefined;
      // Split on commas OR whitespace at top level: Speeduino ships several
      // menu lines with no comma between target and label
      // (`subMenu = dwelldMap "Dwell Map", {...}`). Comma-only splitting glued
      // them into one token so those menu items opened nothing.
      const comma = splitSubTok(val);
      // values: ref, "label", [page], {cond}
      ref = comma[0]?.trim() || '';
      // label can be at index 1, optionally with '&'
      const rawLabel = comma[1];
      label = rawLabel ? unquote(rawLabel) : undefined;
      // page at index 2 if numeric
      const p = comma[2]?.trim();
      if (p && /^-?\d+$/.test(p)) page = parseInt(p, 10);
      // condition at last index
      const last = comma[comma.length - 1]?.trim() || '';
      if (last.startsWith('{') && last.endsWith('}')) cond = last.slice(1, -1).trim();

      // separator / special
      if (key === 'submenu' && ref === 'std_separator') {
        root.push({ id: 'sep_' + (leafId++), label: '—', type: 'separator' });
        continue;
      }
      if (key === 'menu' ) {
        // top-level folder
        const node: MenuNode = { id: 'f_' + (leafId++), label: (label || ref).replace(/&/g, ''), type: 'folder', children: [] };
        root.push(node);
        stack = [{ node, indent }];
        continue;
      }
      if (key === 'groupmenu') {
        const node: MenuNode = { id: 'g_' + (leafId++), label: (label || ref).replace(/&/g, ''), type: 'folder', children: [] };
        if (stack.length === 0) root.push(node);
        else stack[stack.length - 1].node.children!.push(node);
        stack.push({ node, indent });
        continue;
      }
      if (key === 'groupchildmenu') {
        const leaf = menuLeaf(ref, label, cond);
        if (stack.length === 0) root.push(leaf);
        else stack[stack.length - 1].node.children!.push(leaf);
        continue;
      }
      if (key === 'submenu') {
        const leaf = menuLeaf(ref, label, cond);
        if (stack.length === 0) root.push(leaf);
        else {
          // find the folder whose indent <= current; pop deeper ones
          while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
          stack[stack.length - 1].node.children!.push(leaf);
        }
        continue;
      }
      if (key === 'menudialog') {
        def.menuDialogPage = page ?? 1;
        continue;
      }
    }
    def.menuTree = root;
  };

  // buffer of current menu section lines
  let menuLines: string[] = [];
  let inMenu = false;

  const handleField = (page: number, raw: string) => {
    const line = stripComments(raw);
    const eq = line.indexOf('=');
    if (eq < 0) return;
    const nameRaw = line.slice(0, eq).trim();
    if (nameRaw.length === 0) return;
    // Skip non-field declarations we don't want (title= etc handled elsewhere)
    const name = nameRaw;
    const value = line.slice(eq + 1).trim();
    if (value.length === 0) return;

    // comma-separated schema
    const toks = splitTopLevel(value);

    // computed channel:  name = { expression }, "units"
    // e.g.  coolant = { coolantRaw - 40 }
    if (/^\{/.test(value.trim())) {
      const first = value.indexOf('{');
      const end = value.indexOf('}', first);
      const expr = end >= 0 ? value.slice(first + 1, end).trim() : value.trim();
      // units may follow after the closing brace
      const after = end >= 0 ? value.slice(end + 1) : '';
      const units = unquote(splitTopLevel(after)[0] || '');
      addField(page, {
        name, kind: 'computed', type: 'U08', offset: 0, units, scale: 1,
        translate: 0, lo: 0, hi: 1, digits: 0, page, computedExpr: expr,
      });
      return;
    }

    // bits "name = bits, type, offset, [a:b], label1, label2, ..."
    if (toks[0] === 'bits') {
      const type = toks[1] || 'U08';
      const offRaw = toks[2] || '0';
      const range = (toks[3] || '[0:0]').replace(/[\[\]]/g, '').split(':');
      const bitFrom = parseInt(range[0], 10);
      const bitTo = parseInt(range[1], 10);
      const labels = toks.slice(4).map(unquote);
      const offsetInfo = parseOffsetExpr(offRaw);
      let offset = 0;
      if (offsetInfo.kind === 'num') offset = offsetInfo.value;
      else offset = lastBytesInPage + (offsetInfo.value || 0);
      lastBytesInPage = Math.max(lastBytesInPage, offset + (TYPE_SIZE[type] || 1));
      addField(page, {
        name, kind: 'bits', type, offset, units: '', scale: 1, translate: 0,
        lo: 0, hi: 1, digits: 0, bitFrom, bitTo, bitLabels: labels, page,
      });
      return;
    }

    // bool value (common on pages): treat as scalar 1-byte bit? Skip unless
    // array/scalar. TunerStudio bool is a special kind; we map to bits[0:0].
    if (toks[0] === 'bitsBit' || toks[0] === 'bool') {
      return; // skip exotic spellings for MVP
    }

    // array "name = array, type, offset, shape, units, scale, translate, lo, hi, digits"
    if (toks[0] === 'array') {
      const type = toks[1] || 'U08';
      const offRaw = toks[2] || '0';
      const shapeRaw = toks[3] || '[1]';
      // [16x16] or [16]
      const shape = shapeRaw
        .replace(/[\[\]]/g, '')
        .split(/[xX]/)
        .map((s) => parseInt(s, 10));
      const units = unquote(toks[4] || '');
      const scale = parseNumber(toks[5] || '1');
      const translate = parseNumber(toks[6] || '0');
      // If scale is an expression like {fuelLoadRes}, fall back to 1.
      const scaleVal = isNaN(scale) ? 1 : scale;
      const lo = parseNumber(toks[7] || '0');
      const hi = parseNumber(toks[8] || '0');
      const digits = parseNumber(toks[9] || '0');

      const offsetInfo = parseOffsetExpr(offRaw);
      let offset = 0;
      if (offsetInfo.kind === 'num') offset = offsetInfo.value;
      else offset = lastBytesInPage + (offsetInfo.value || 0);

      // update lastBytes for array
      const elem = TYPE_SIZE[type] || 1;
      const total = shape.reduce((a, b) => a * b, 1) * elem;
      lastBytesInPage = Math.max(lastBytesInPage, offset + total);

      addField(page, {
        name, kind: 'array', type, offset, shape, units, scale: scaleVal, translate,
        lo, hi, digits, page,
      });
      return;
    }

    // scalar "name = scalar, type, offset, units, scale, translate, lo, hi, digits"
    if (toks[0] === 'scalar') {
      const type = toks[1] || 'U08';
      const offRaw = toks[2] || '0';
      const units = unquote(toks[3] || '');
      const scale = parseNumber(toks[4] || '1');
      const translate = parseNumber(toks[5] || '0');
      const lo = parseNumber(toks[6] || '0');
      const hi = parseNumber(toks[7] || '0');
      const digits = parseNumber(toks[8] || '0');

      const offsetInfo = parseOffsetExpr(offRaw);
      let offset = 0;
      if (offsetInfo.kind === 'num') offset = offsetInfo.value;
      else offset = lastBytesInPage + (offsetInfo.value || 0);
      lastBytesInPage = Math.max(lastBytesInPage, offset + (TYPE_SIZE[type] || 1));

      addField(page, {
        name, kind: 'scalar', type, offset, units, scale, translate,
        lo, hi, digits, page,
      });
      return;
    }
    // unknown kinds: skip silently
  };

  // scan
  for (const rawLine of lines) {
    const clean = stripComments(rawLine).trim();
    if (clean.length === 0) continue;

    // section header
    const secMatch = clean.match(/^\[([^\]]+)\]/);
    if (secMatch) {
      // flush any pending [Menu] buffer before switching sections
      if (inMenu && menuLines.length) {
        parseMenuBody(menuLines);
        inMenu = false;
        menuLines = [];
      }
      section = secMatch[1];
      inMenu = /^Menu$/i.test(section);
      if (!inMenu) menuLines = [];
      // entering [Constants] (and curve/table editors that share page layout)
      // resets the page accumulator.
      if (section === 'Constants' || section === 'CurveEditor' || section === 'TableEditor') {
        lastBytesInPage = 0;
      }
      if (section === 'CurveEditor') {
        curCurve = null;
        continue;
      }
      // [UserDefined] holds TunerStudio dialogs (one `dialog =` per block).
      if (section === 'UserDefined') {
        curDialog = null;
        continue;
      }
      // [TableEditor] holds 2D/3D table definitions (menu -> grid mapping).
      if (section === 'TableEditor') {
        curTable = null;
        continue;
      }
      continue;
    }

    // [CurveEditor] block: curve = name, "title" + nested props.
    if (section === 'CurveEditor') {
      const curveMatch = clean.match(/^curve\s*=\s*([A-Za-z_]\w*)\s*,\s*"([^"]*)"/i);
      if (curveMatch) {
        curCurve = {
          name: curveMatch[1],
          title: curveMatch[2],
          columnLabel: [],
          xBinsField: '',
          yBinsField: '',
          xAxis: [0, 100, 6],
          yAxis: [0, 100, 6],
        };
        def.curveRefs.set(curCurve.name, curCurve);
      } else {
        const colMatch = clean.match(/^columnLabel\s*=\s*(.+)$/i);
        if (colMatch && curCurve) curCurve.columnLabel = splitTopLevel(colMatch[1]).map(unquote);
        const axMatch = clean.match(/^(xAxis|yAxis)\s*=\s*(.+)$/i);
        if (axMatch && curCurve) {
          const nums = splitTopLevel(axMatch[2]).map(parseNumber);
          const axis: [number, number, number] = [
            isNaN(nums[0]) ? 0 : nums[0],
            isNaN(nums[1]) ? 100 : nums[1],
            isNaN(nums[2]) ? 6 : nums[2],
          ];
          if (/^x/i.test(axMatch[1])) curCurve.xAxis = axis; else curCurve.yAxis = axis;
        }
        const binsMatch = clean.match(/^xBins\s*=\s*([A-Za-z_]\w*\s*),\s*([A-Za-z_]\w*)/i);
        if (binsMatch && curCurve) {
          curCurve.xBinsField = binsMatch[1].trim();
          curCurve.xChannel = binsMatch[2].trim();
        }
        const yBinsMatch = clean.match(/^yBins\s*=\s*([A-Za-z_]\w*)/i);
        // Keep the FIRST yBins line (multi-line curves list Current+Recommended;
        // the first is the real ECU array, later ones are PC-computed only).
        if (yBinsMatch && curCurve && !curCurve.yBinsField) curCurve.yBinsField = yBinsMatch[1].trim();
      }
      continue;
    }

    // [Menu] body lines buffered for later parse
    if (inMenu) { menuLines.push(rawLine); continue; }

    // [TableEditor] — TunerStudio table definitions (menu → grid mapping).
    //   table = name, mapName, "Title", page
    //     xBins = rpmBins, rpm
    //     yBins = fuelLoadBins, fuelLoad
    //     zBins = veTable
    if (section === 'TableEditor') {
      const tblMatch = clean.match(/^table\s*=\s*([^,]+)\s*,\s*([^,]+)\s*,\s*"([^"]+)"\s*(?:,\s*(.+))?$/i);
      if (tblMatch) {
        const name = tblMatch[1].trim();
        const mapName = tblMatch[2].trim();
        const title = tblMatch[3].trim();
        const page = parseInt((tblMatch[4] || '').trim(), 10);
        curTable = { name, mapName, title, page: isNaN(page) ? 0 : page };
        def.tableDefs.set(mapName, curTable);
        continue;
      }
      if (curTable) {
        const binMatch = clean.match(/^(x|y)Bins\s*=\s*([^,]+?)\s*,\s*([^,]+)$/i);
        if (binMatch) {
          const binField = binMatch[2].trim();
          const ch = binMatch[3].trim();
          if (/^x/i.test(binMatch[1])) {
            curTable.xBins = binField; curTable.xChannel = ch;
          } else {
            curTable.yBins = binField; curTable.yChannel = ch;
          }
          continue;
        }
        const zMatch = clean.match(/^zBins\s*=\s*([^,]+)$/i);
        if (zMatch) { curTable.zBins = zMatch[1].trim(); continue; }
        const xyMatch = clean.match(/^xyLabels\s*=\s*"([^"]*)"\s*,\s*"([^"]*)"\s*/i);
        if (xyMatch) { curTable.xLabel = xyMatch[1]; curTable.yLabel = xyMatch[2]; continue; }
      }
      continue;
    }

    // [UserDefined] — TunerStudio dialogs (field/checkbox/slider/panel/label).
    if (section === 'UserDefined') {
      const dlg = clean.match(/^dialog\s*=\s*([A-Za-z_]\w*)\s*(?:,\s*"([^"]*)"\s*(.*))?$/i);
      if (dlg) {
        curDialog = {
          name: dlg[1],
          title: dlg[2] || dlg[1],
          components: [],
        };
        // topicHelp can ride on the dialog line's tail
        const tail = dlg[3]?.trim();
        if (/^topicHelp\s*=/i.test(tail)) {
          const m = tail.match(/topicHelp\s*=\s*"([^"]*)"/i);
          if (m) curDialog.topicHelp = m[1];
        }
        def.dialogs.set(curDialog.name, curDialog);
        continue;
      }
      if (!curDialog) { continue; }
      const comp = parseDialogComponent(clean);
      if (comp) curDialog.components.push(comp);
      // topicHelp = "…" inside a dialog attaches to the dialog being built
      const th = clean.match(/^topicHelp\s*=\s*"([^"]*)"/i);
      if (th) curDialog.topicHelp = th[1];
      continue;
    }

    // [ConstantsExtensions] — factory defaultValue per field (incl. arrays).
    if (section === 'ConstantsExtensions') {
      const dv = clean.match(/^defaultValue\s*=\s*([A-Za-z_]\w*)\s*,\s*(.+)$/i);
      if (dv) {
        const vals = splitTopLevel(dv[2]).map(parseNumber).filter((n) => !isNaN(n));
        if (vals.length) def.defaults.set(dv[1], vals);
      }
      continue;
    }

    // #define
    if (clean.startsWith('#define')) {
      const m = clean.match(/^#define\s+([A-Za-z_]\w*)\s+(.+)$/);
      if (m) {
        defineValues[m[1]] = m[2].trim();
        // numeric: keep plain evaluation for later use
        const n = parseNumber(m[2]);
        if (!isNaN(n)) defineValues[m[1]] = String(n);
        else defineValues[m[1]] = substitute(m[2]);
      }
      continue;
    }

    // page = N  (inside Constants or standalone)
    const pageMatch = clean.match(/^page\s*=\s*(\d+)/i);
    if (pageMatch) {
      currentPage = parseInt(pageMatch[1], 10);
      lastBytesInPage = 0;
      continue;
    }

    // "pageSize = ..." (list)
    const psMatch = clean.match(/^pageSize\s*=\s*(.+)$/i);
    if (psMatch && section === 'Constants') {
      const sizes = splitTopLevel(psMatch[1]).map(parseNumber).filter((n) => !isNaN(n));
      def.pageSizes = sizes;
      def.nPages = sizes.length;
      continue;
    }

    // protocol string commands
    const cmdMatch = clean.match(/^(pageReadCommand|pageValueWrite|burnCommand)\s*=\s*(.+)$/i);
    if (cmdMatch && (section === 'Constants' || section === 'TunerStudio')) {
      const t = substitute(cmdMatch[2]).replace(/^"|"$/g, '');
      // Use first occurrence
      if (cmdMatch[1].toLowerCase() === 'pagereadcommand' && !def.readCommand) def.readCommand = t;
      else if (cmdMatch[1].toLowerCase() === 'pagevaluewrite' && !def.writeCommand) def.writeCommand = t;
      else if (cmdMatch[1].toLowerCase() === 'burncommand' && !def.burnCommand) def.burnCommand = t;
      continue;
    }

    // signature (MegaTune)
    const sigMatch = clean.match(/^signature\s*=\s*"?([^"]+?)"?$/i);
    if (sigMatch && section === 'MegaTune' && !def.signature) {
      def.signature = sigMatch[1].trim();
      continue;
    }

    // endianness
    const endMatch = clean.match(/^endianness\s*=\s*([^\s]+)/i);
    if (endMatch) { def.endianness = endMatch[1].toLowerCase() === 'big' ? 'big' : 'little'; continue; }

    // nPages
    const npMatch = clean.match(/^nPages\s*=\s*(\d+)/i);
    if (npMatch) { def.nPages = parseInt(npMatch[1], 10); continue; }

    // pageIdentifier = list of \xNN
    const piMatch = clean.match(/^pageIdentifier\s*=\s*(.+)$/i);
    if (piMatch) {
      const t = substitute(piMatch[1]);
      const tokens = splitTopLevel(t);
      def.pageIdentifier = tokens.map((tk) => {
        // convert \$tsCanId -> 0x?? placeholder; here we just use the raw string
        return tk;
      });
      continue;
    }

    // [PcVariables] — PC-computed locals (tsCanId, rpmwarn, …). Not stored on
    // an ECU page; LibreTune marks them is_pc_variable and renders from the
    // tune cache. We parse scalar/bits into allByName+pcVars so dialogs like
    // gaugeLimits can list them; the settings panel shows them read-only.
    if (section === 'PcVariables') {
      const eq = clean.indexOf('=');
      if (eq > 0) {
        const name = clean.slice(0, eq).trim();
        const value = clean.slice(eq + 1).trim();
        const toks = splitTopLevel(stripComments(value));
        if (toks[0] === 'scalar' && toks.length >= 4) {
          const f: IniField = {
            name, kind: 'scalar',
            type: toks[1] || 'U08',
            offset: 0, units: unquote(toks[2] || ''),
            scale: parseNumber(toks[3] || '1'),
            translate: parseNumber(toks[4] || '0'),
            lo: parseNumber(toks[5] || '0'),
            hi: parseNumber(toks[6] || '0'),
            digits: parseNumber(toks[7] || '0'),
            page: -1, isPcVariable: true,
          };
          def.allByName.set(name, f);
          def.pcVars.set(name, f);
        } else if (toks[0] === 'bits' && toks[1]) {
          const range = (toks[2] || '[0:0]').replace(/[\[\]]/g, '').split(':');
          const f: IniField = {
            name, kind: 'bits',
            type: toks[1] || 'U08',
            offset: 0, units: '',
            scale: 1, translate: 0, lo: 0, hi: 1, digits: 0,
            bitFrom: parseInt(range[0], 10),
            bitTo: parseInt(range[1] ?? range[0], 10),
            bitLabels: toks.slice(3).map((s) => s.replace(/^[="\d]*|"$/g, '')).map((s) => s.trim()),
            page: -1, isPcVariable: true,
          };
          def.allByName.set(name, f);
          def.pcVars.set(name, f);
        }
      }
      continue;
    }

    // [OutputChannels] header directives
    if (section === 'OutputChannels') {
      const ochSize = clean.match(/^ochBlockSize\s*=\s*(\d+)/i);
      if (ochSize) { def.ochBlockSize = parseInt(ochSize[1], 10); continue; }
      const ochGet = clean.match(/^ochGetCommand\s*=\s*"(.+)"$/i);
      if (ochGet) {
        // unescape \xNN and \$tsCanId (which substitutes to canId byte 0 by default)
        def.ochGetCommand = substitute(ochGet[1].replace(/\\/g, '\\'));
        continue;
      }
      handleField(0, clean); // page 0 placeholder; offsets computed within och block
      continue;
    }

    // page = N fields (Constants-driven pages)
    if (currentPage >= 1) {
      handleField(currentPage, clean);
    }
  }

  // Rebuild ochFields from fieldsByPage page 0
  def.ochFields = (fieldsByPage.get(0) || []).filter((f) =>
    f.kind === 'scalar' || f.kind === 'bits' || f.kind === 'array' || f.kind === 'computed');

  // Flush any trailing [Menu] buffer
  if (inMenu && menuLines.length) parseMenuBody(menuLines);

  // Rebuild pages
  for (let p = 1; p <= def.nPages; p++) {
    def.pages.push({
      page: p,
      size: def.pageSizes[p - 1] || 0,
      fields: fieldsByPage.get(p) || [],
    });
  }

  return def;
}

// Minimal expression evaluator (no security needed — local INI number math)
function evalSimple(expr: string): number {
  const toks = expr.replace(/\s+/g, '');
  // only digits, . + - * / ( )
  if (!/^[\d.+\-*/()]+$/.test(toks)) return 0;
  try {
    // eslint-disable-next-line no-new-func
    return Function(`"use strict"; return (${toks});`)() || 0;
  } catch {
    return 0;
  }
}
