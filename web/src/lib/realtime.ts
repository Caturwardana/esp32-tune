// Realtime output-channel decoding.
//
// Decodes the raw OCH block (ochBlockSize bytes) using the [OutputChannels]
// schema and the same maths as libretune-core: raw * scale + translate; bits
// are masked per their [lo:hi] range. Computed channels (`{ expr }`) are
// evaluated after the raw channels using a small safe expression evaluator.

import { EcuDefinition, IniField } from './iniUtils';
import { decodeScalar, applyRead } from './protocol';

export interface RealtimeValues {
  [name: string]: number | boolean | number[] | string;
  _connected: boolean;
  _ts: number;
}

function maskBits(data: number, from: number, to: number): number {
  const width = to - from + 1;
  const mask = (((1 << width) - 1) << from) >>> 0;
  return (data & mask) >>> from;
}

// Minimal safe expression evaluator for computed OCH channels.
// Supports: numbers, + - * / ( ), ? :, && ||, comparisons, identifiers
// that resolve from `vals` (raw field values).
function evalExpr(expr: string, vals: Record<string, number>): number {
  let safe = expr;
  // Replace identifier tokens with their numeric values.
  safe = safe.replace(/\b([A-Za-z_]\w*)\b/g, (tok) => {
    const v = vals[tok];
    if (v === undefined) return '0';
    return String(v);
  });
  // Reject anything left over that isn't numeric syntax.
  if (!/^[-+*/%()<>=!?:&\d.\s]+$/.test(safe)) return 0;
  try {
    // eslint-disable-next-line no-new-func
    const fn = Function(`"use strict"; return (${safe});`);
    const val = fn();
    return typeof val === 'number' && isFinite(val) ? val : 0;
  } catch {
    return 0;
  }
}

export function decodeOch(och: Uint8Array, def: EcuDefinition): RealtimeValues {
  const out: RealtimeValues = { _connected: true, _ts: Date.now() };
  const numeric: Record<string, number> = {};
  // Pass 1: raw fields
  for (const f of def.ochFields) {
    if (f.kind === 'bits') {
      if (f.offset >= och.length) continue;
      const raw = decodeScalar(och, f.type, f.offset);
      const from = f.bitFrom ?? 0;
      const to = f.bitTo ?? 0;
      const val = maskBits(raw, from, to);
      numeric[f.name] = val;
      if (f.bitLabels && f.bitLabels.length) {
        const label = f.bitLabels[val] !== undefined ? f.bitLabels[val] : String(val);
        out[f.name] = label;
      } else {
        out[f.name] = val;
      }
    } else if (f.kind === 'scalar') {
      if (f.offset >= och.length) continue;
      const raw = decodeScalar(och, f.type, f.offset);
      const val = applyRead(f, raw);
      numeric[f.name] = val;
      out[f.name] = val;
    } else if (f.kind === 'array') {
      if (f.offset >= och.length) continue;
      const raw = decodeScalar(och, f.type, f.offset);
      const val = applyRead(f, raw);
      numeric[f.name] = val;
      out[f.name] = val;
    }
  }
  // Pass 2: computed channels (they reference raw ones by name)
  for (const f of def.ochFields) {
    if (f.kind === 'computed' && f.computedExpr) {
      out[f.name] = evalExpr(f.computedExpr, numeric);
    }
  }
  return out;
}

/** Unit label if known. */
export function fieldUnits(f: IniField): string {
  return f.units || '';
}
