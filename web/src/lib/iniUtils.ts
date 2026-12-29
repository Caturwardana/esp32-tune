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
}

export interface IniPage {
  page: number;
  size: number;
  fields: IniField[];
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

// Strip a trailing inline comment (no string awareness needed for numbers).
export function stripInline(s: string): string {
  const idx = s.indexOf(';');
  return idx >= 0 ? s.slice(0, idx).trim() : s.trim();
}

export function parseNumber(s: string): number {
  return parseFloat(s.trim());
}
