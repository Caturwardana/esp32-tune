// DemoHub — a TuneHub substitute that runs entirely in the browser without an
// ESP32. Lets you explore the whole UI (dashboard, tables, AutoTune, Datalog)
// on a phone or PC with no hardware: the INI is parsed normally, tables are
// synthesised into RAM with realistic values, and realtime channels are
// simulated with a driving cycle + noise.
//
// It reuses the real encoders/decoders (readArray/writeArray/decodeOch), so
// what you see is exactly what the wire path would produce — only the data
// origin is fake. Writing/burning only touch memory and are reported as such.

import { EcuDefinition, IniField } from './iniUtils';
import { CurveRef, resolveDialogFields as resolveDialogFieldsUtil } from './iniUtils';
import { parseIni } from './iniParser';
import { readArray, writeArray, encodeScalar, decodeScalar, applyWrite } from './protocol';
import { decodeOch, RealtimeValues } from './realtime';
import type { TableRef, AutotuneContext } from './hub';

/** Deterministic pseudo-random noise in [-amp, amp] from a seed. */
function noise(amp: number, seed: number): number {
  const s = Math.sin((seed + 13.37) * 127.1 + seed * 371.95) * 43758.5453;
  return (s - Math.floor(s)) * 2 * amp - amp;
}

/** A plausible VE-style 2D grid (rows = load, cols = rpm) in engine units. */
function synthVeTable(): number[][] {
  const rows = 16, cols = 16;
  const g: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const row: number[] = [];
    const load = r / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const rpm = c / (cols - 1);
      let v = 40 + 55 * load;
      v -= 10 * Math.max(0, rpm - 0.55);
      v += 6 * Math.exp(-Math.pow((load - 0.7) * 3, 2));
      row.push(Math.round(Math.max(20, Math.min(110, v))));
    }
    g.push(row);
  }
  return g;
}

/** Fill any 1D/2D array field with synthetic engine-correct values. */
function synthTable(f: IniField): number[][] {
  const shape = f.shape || [];
  const name = f.name.toLowerCase();
  const n = shape[0] || 1;
  const m = shape[1] || null;
  const unit = (f.units || '').toLowerCase();
  const count = n * (m || 1);
  const make = (idx: number, row: number, col: number): number => {
    const t = idx / Math.max(1, count);
    let v: number;
    if (/ve|fuel|inj/i.test(name)) {
      v = m ? synthVeTable()[row][col] : 40 + 60 * (row / 15);
    } else if (/ign|adv|timing|spark/i.test(name)) {
      v = 30 - 20 * t + 5 * Math.sin(col * 0.7);
    } else if (/afr|lambda/i.test(name)) {
      v = m ? 13.8 + 1.4 * (row / 15) - 0.5 * (col / 15) : 14.7;
    } else if (/bins|rpm/i.test(name)) {
      v = 500 + idx * (8000 / Math.max(1, count));
    } else if (/load|map/i.test(name)) {
      v = 20 + idx * (200 / Math.max(1, count));
    } else if (/clt|coolant/i.test(name)) {
      v = 20 + idx * 2;
    } else if (/tps/i.test(name)) {
      v = (idx / Math.max(1, count)) * 100;
    } else if (unit.includes('%')) {
      v = (idx / Math.max(1, count)) * 100;
    } else {
      v = 50 + 40 * Math.sin(t * 3 + col);
    }
    return Math.round(v * 100) / 100;
  };
  if (shape.length === 2) {
    const rows = shape[0], cols = shape[1];
    const g: number[][] = [];
    let i = 0;
    for (let r = 0; r < rows; r++) {
      const row: number[] = [];
      for (let c = 0; c < cols; c++) row.push(make(i++, r, c));
      g.push(row);
    }
    return g;
  }
  const g: number[][] = [];
  for (let i = 0; i < n; i++) g.push([make(i, i, 0)]);
  return g;
}

/**
 * Synthesise a full OCH byte block for a "driving cycle" at tick `t`.
 * Writes raw (pre-scale) values into the right offsets using the schema, so
 * decodeOch produces plausible, moving channel values for the dashboard and
 * for AutoTune/Datalog.
 */
export function synthOchRaw(t: number, def: EcuDefinition): Uint8Array {
  const block = new Uint8Array(Math.max(1, def.ochBlockSize));
  const numeric: Record<string, number> = {};

  const period = 40;
  const ph = (t % period) / period;
  const rpmCyc = 820 + 320 * Math.sin(ph * Math.PI * 2) + (ph > 0.6 ? 2800 * (ph - 0.6) : 0);
  const rpm = Math.max(700, Math.min(6800, rpmCyc + noise(40, t)));
  numeric.rpm = rpm;

  const load = Math.min(140, 24 + 70 * Math.max(0, Math.sin(ph * Math.PI * 2 - 0.4)) + noise(3, t + 1));
  numeric['fuelLoad'] = load;
  numeric['map'] = load;
  const afr = 14.3 + 0.6 * Math.sin(ph * 5) + (load > 85 ? -1.2 : 0) + noise(0.15, t + 2);
  numeric.afr = afr;
  numeric.coolant = 82 + 1.5 * Math.sin(ph * 3) + noise(0.4, t + 3);
  numeric.iat = 34 + 2 * Math.sin(ph * 2) + noise(0.6, t + 4);
  numeric.batteryVoltage = 13.9 + 0.2 * Math.sin(ph * 1.3);
  numeric.clt = numeric.coolant;
  numeric.tps = Math.max(0, Math.min(100, (load / 140) * 100 + noise(1, t + 5)));

  for (const f of def.ochFields) {
    if (f.kind !== 'scalar' && f.kind !== 'array') continue;
    if (f.offset >= block.length) continue;
    let val = numeric[f.name];
    if (val === undefined) val = (f.offset * 7 + t) % 200;
    encodeScalar(applyWrite(f, val), f.type, block, f.offset);
  }
  return block;
}

/** A TuneHub-compatible implementation for demo/offline use. */
export class DemoHub {
  def: EcuDefinition | null = null;
  state: 'idle' | 'connecting' | 'connected' | 'error' = 'idle';
  session: unknown = null;
  onState?: (s: string) => void;
  onRealtime?: (v: RealtimeValues) => void;
  onError?: (m: string) => void;

  private pageData = new Map<number, Uint8Array>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickMs: number;
  private t = 0;

  constructor(tickMs = 500) {
    this.tickMs = tickMs;
  }

  // ---- INI ----

  async loadIni(url = '/speeduino.ini'): Promise<EcuDefinition> {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`INI load failed: ${resp.status} ${url}`);
    return this.parseIniText(await resp.text());
  }

  parseIniText(text: string): EcuDefinition {
    this.def = parseIni(text);
    this.initPages();
    return this.def;
  }

  private initPages(): void {
    const d = this.def!;
    for (const p of d.pages) this.pageData.set(p.page, new Uint8Array(p.size));
    for (const p of d.pages) {
      const data = this.pageData.get(p.page)!;
      for (const f of p.fields) {
        if (f.kind !== 'array') continue;
        writeArray(f, synthTable(f), data);
      }
    }
  }

  // ---- connect (simulated) ----

  connect(): Promise<void> {
    this.state = 'connecting';
    this.onState?.(this.state);
    return new Promise((res) => {
      setTimeout(() => {
        this.state = 'connected';
        this.onState?.(this.state);
        this.startPolling();
        res();
      }, 300);
    });
  }

  disconnect(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.state = 'idle';
    this.onState?.(this.state);
  }

  private startPolling(): void {
    this.tick();
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  private tick(): void {
    if (!this.def || this.state !== 'connected') return;
    this.t++;
    const raw = synthOchRaw(this.t, this.def);
    this.onRealtime?.(decodeOch(raw, this.def));
  }

  // ---- tables ----

  listTables(): TableRef[] {
    const out: TableRef[] = [];
    if (!this.def) return out;
    for (const p of this.def.pages) {
      for (const f of p.fields) {
        if (f.kind === 'array') out.push({ field: f, page: p.page });
      }
    }
    return out;
  }

  async readTable(page: number): Promise<Uint8Array> {
    return this.pageData.get(page) || new Uint8Array(0);
  }

  async readTableGrid(ref: TableRef): Promise<number[][]> {
    return readArray(ref.field, await this.readTable(ref.page));
  }

  async writeTableGrid(ref: TableRef, grid: number[][]): Promise<void> {
    const data = this.pageData.get(ref.page) || new Uint8Array(this.def?.pages.find((p) => p.page === ref.page)?.size || 0);
    writeArray(ref.field, grid, data);
    this.pageData.set(ref.page, data);
  }

  async burnPage(page: number): Promise<void> {
    this.onError?.(`[demo] burn page ${page} disimulasikan — data demo tidak menyentuh hardware`);
  }

  async exportTune(): Promise<{ signature: string; date: string; pages: Record<number, number[]> }> {
    if (!this.def) throw new Error('No INI loaded');
    const pages: Record<number, number[]> = {};
    for (const p of this.def.pages) pages[p.page] = Array.from(this.pageData.get(p.page) || []);
    return { signature: this.def.signature, date: new Date().toISOString(), pages };
  }

  async importTune(json: { pages: Record<number, number[]> }): Promise<void> {
    for (const [pg, arr] of Object.entries(json.pages)) this.pageData.set(parseInt(pg, 10), new Uint8Array(arr));
  }

  getTableRefByName(name: string): TableRef | null {
    if (!this.def) return null;
    const f = this.def.allByName.get(name);
    return f ? { field: f, page: f.page } : null;
  }

  // ---- constants (demo: in-memory pages) ----

  async readConstant(page: number, offset: number, type: string, scale: number, translate: number): Promise<number> {
    const data = this.pageData.get(page) || new Uint8Array(0);
    return decodeScalar(data, type, offset) * scale + translate;
  }

  async writeConstant(page: number, offset: number, type: string, scale: number, translate: number, engineValue: number): Promise<void> {
    let data = this.pageData.get(page);
    if (!data) data = new Uint8Array(this.def?.pages.find((p) => p.page === page)?.size || 0);
    encodeScalar(applyWrite({ scale, translate }, engineValue), type, data, offset);
    this.pageData.set(page, data);
  }

  listConstants(): IniField[] {
    const out: IniField[] = [];
    if (!this.def) return out;
    for (const p of this.def.pages) {
      for (const f of p.fields) {
        if (f.kind === 'scalar' || f.kind === 'bits') out.push(f);
      }
    }
    // PcVariables (PC-computed locals, e.g. gaugeLimits fields).
    for (const f of this.def.pcVars.values()) out.push(f);
    return out.filter((f) => !/^(pad|reserved|unused)/i.test(f.name)).slice(0, 400);
  }

  // ---- constants state (demo mirrors TuneHub, always connected) ----

  private offConst = new Map<string, number>();

  isConnected(): boolean {
    return this.state === 'connected';
  }

  resolveDialogFields(dialogName: string): { label: string; name: string }[] {
    if (!this.def) return [];
    return resolveDialogFieldsUtil(dialogName, this.def);
  }

  async readConstantState(names?: string[]): Promise<Record<string, number>> {
    const fields = this.listConstants();
    const wanted = names ? new Set(names) : null;
    const out: Record<string, number> = {};
    const connected = this.state === 'connected';
    for (const f of fields) {
      if (wanted && !wanted.has(f.name)) continue;
      if (f.isPcVariable) {
        const d = this.def?.defaults.get(f.name)?.[0];
        out[f.name] = d !== undefined ? d : (f.kind === 'bits' ? 0 : (f.lo || 0));
        continue;
      }
      const staged = this.offConst.get(f.name);
      if (staged !== undefined) { out[f.name] = staged; continue; }
      if (!connected) {
        // INI defaultValue is in display units (mirrors LireTune returning it
        // as-is offline) — never inverse-scaled.
        const d = this.def?.defaults.get(f.name)?.[0];
        out[f.name] = d !== undefined ? d : (f.kind === 'bits' ? 0 : (f.lo || 0));
        continue;
      }
      try {
        const raw = (await this.readConstant(f.page, f.offset, f.type, 1, 0)) >>> 0;
        out[f.name] = f.kind === 'bits'
          ? (raw >> (f.bitFrom ?? 0)) & (f.bitTo !== undefined ? ((1 << (f.bitTo - (f.bitFrom ?? 0) + 1)) - 1) : 1)
          : raw * f.scale + f.translate;
      } catch {
        const d = this.def?.defaults.get(f.name)?.[0];
        out[f.name] = d !== undefined ? d : (f.kind === 'bits' ? 0 : (f.lo || 0));
      }
    }
    return out;
  }

  async writeConstantState(vals: Record<string, number>, names?: string[]): Promise<boolean> {
    const fields = this.listConstants();
    const wanted = names ? new Set(names) : null;
    let wrote = false;
    const connected = this.state === 'connected';
    for (const f of fields) {
      if (wanted && !wanted.has(f.name)) continue;
      if (f.isPcVariable) continue; // read-only PC-computed locals: never written
      const v = vals[f.name];
      if (v === undefined) continue;
      const lo = f.lo || 0, hi = f.hi || 255;
      const ev = Math.max(lo, Math.min(hi, v));
      this.offConst.set(f.name, v);
      if (!connected) continue; // staged only — applied once connected (mirrors TuneHub)
      try {
        if (f.kind === 'bits') {
          const raw = (await this.readConstant(f.page, f.offset, f.type, 1, 0)) >>> 0;
          const from = f.bitFrom ?? 0, to = f.bitTo ?? from;
          const width = to - from + 1;
          const mask = (((1 << width) - 1) << from) >>> 0;
          await this.writeConstant(f.page, f.offset, f.type, 1, 0, (raw & ~mask) | (((ev | 0) << from) & mask));
        } else {
          await this.writeConstant(f.page, f.offset, f.type, f.scale, f.translate, ev);
        }
        wrote = true;
      } catch { /* keep staged */ }
    }
    return wrote;
  }

  // ---- curves (demo: same in-memory pages) ----

  listCurves(): CurveRef[] {
    return this.def ? [...this.def.curveRefs.values()] : [];
  }

  async readCurve(name: string): Promise<{ xBins: number[]; yBins: number[] }> {
    if (!this.def) throw new Error('INI not loaded');
    const c = this.def.curveRefs.get(name);
    if (!c) throw new Error('Unknown curve: ' + name);
    const y = this.def.allByName.get(c.yBinsField);
    if (!y || y.kind !== 'array') throw new Error('curve Y field missing: ' + c.yBinsField);
    const data = await this.readTable(y.page);
    const yBins = readArray(y, data).map((r) => r[0]);
    let xBins = yBins.map((_, i) => i);
    const x = this.def.allByName.get(c.xBinsField);
    if (x && x.kind === 'array') {
      xBins = readArray(x, await this.readTable(x.page)).map((r) => r[0]);
    }
    return { xBins, yBins };
  }

  async writeCurve(_name: string, _xBins: number[], yBins: number[]): Promise<void> {
    // demo: write to the in-memory page (mirrors TuneHub.writeCurve path)
    if (!this.def) throw new Error('INI not loaded');
    const c = this.def.curveRefs.get(_name);
    if (!c) throw new Error('Unknown curve: ' + _name);
    const y = this.def.allByName.get(c.yBinsField);
    if (!y || y.kind !== 'array') throw new Error('curve Y field missing: ' + c.yBinsField);
    await this.writeTableGrid({ field: y, page: y.page }, yBins.map((v) => [v]));
  }

  /** Full AutoTune context from the in-memory pages (same logic as TuneHub). */
  async buildAutotuneContext(requestedTable?: string): Promise<AutotuneContext> {
    if (!this.def) throw new Error('No INI loaded');
    const veNames = requestedTable
      ? [requestedTable]
      : ['veTable', 'veTable1', 'fuelTable', 'veTable2'];
    let veRef = this.getTableRefByName(veNames[0]);
    if (!veRef) {
      for (const n of veNames.slice(1)) {
        veRef = this.getTableRefByName(n);
        if (veRef) break;
      }
    }
    if (!veRef) {
      const p2 = this.def.pages.find((p) => p.page === 2);
      const f2 = p2?.fields.find((f) => f.kind === 'array' && f.shape?.length === 2);
      if (f2) veRef = { field: f2, page: 2 };
    }
    if (!veRef) throw new Error('No VE (fuel) table found for AutoTune');

    const veGrid = await this.readTableGrid(veRef);
    const pageFields = this.def.pages.find((p) => p.page === veRef!.page)?.fields || [];
    const oneD = pageFields.filter((f) => f.kind === 'array' && f.shape?.length === 1);
    const xBinField = oneD.find((f) => /rpm/i.test(f.name)) || oneD[0];
    const yBinField = oneD.find((f) => /load|map/i.test(f.name)) || oneD[1] || oneD[0];
    const xBins = (xBinField ? await this.readTableGrid({ field: xBinField, page: veRef!.page }) : [])
      .map((r) => r[0]);
    const yBins = (yBinField ? await this.readTableGrid({ field: yBinField, page: veRef!.page }) : [])
      .map((r) => r[0]);

    const afrRef = this.getTableRefByName('afrTable')
      || (() => { const f = this.def!.allByName.get('afrTable1'); return f ? { field: f, page: f.page } : null; })();
    let afrGrid: number[][] | null = null;
    if (afrRef) { try { afrGrid = await this.readTableGrid(afrRef); } catch { /* ignore */ } }

    const loadChannel = yBinField?.name.replace('Bins', '').replace('bins', '') || 'fuelLoad';
    return {
      veRef,
      veField: veRef!.field,
      veGrid,
      xBins,
      yBins,
      afrGrid,
      loadChannel: loadChannel !== 'fuelLoad' && this.def.allByName.has(loadChannel)
        ? loadChannel
        : (this.def.allByName.has('fuelLoad') ? 'fuelLoad' : 'map'),
      rpmChannel: 'rpm',
      targetAfrFromTable: !!afrGrid,
    };
  }
}
