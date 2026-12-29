// Speeduino INI parser (part 2: main parser)
//
// Scans an INI text and produces an EcuDefinition. Tolerant by design: unknown
// constructs are skipped, never thrown. Focus areas:
//   [Constants]   — protocol + page layout
//   page = N      — array/scalar/bits field schema on that page
//   [OutputChannels] — realtime channel map
//   #define / {expr} interpolation (basic numeric substitution)

import { EcuDefinition, IniField, TYPE_SIZE } from './iniUtils';
import { parseNumber, splitTopLevel, stripComments, stripInline, unquote } from './iniUtils';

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
  };

  // Track current page while parsing page blocks & standalone fields.
  let currentPage = 0;
  let lastBytesInPage = 0;
  const fieldsByPage = new Map<number, IniField[]>();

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
      section = secMatch[1];
      // entering [Constants] resets page accumulator; entering [CurveEditor]
      // or [TableEditor] uses pages too — treat like constants.
      if (section === 'Constants' || section === 'CurveEditor' || section === 'TableEditor') {
        lastBytesInPage = 0;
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
