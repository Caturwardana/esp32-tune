// TuneHub — coordinates a session: loads INI, connects to the ESP32 bridge,
// polls realtime channels, and handles table read/write/burn.

import { EcuDefinition, IniField } from './iniUtils';
import { CurveRef } from './iniUtils';
import { resolveDialogFields as resolveDialogFieldsUtil } from './iniUtils';
import { parseIni } from './iniParser';
import { EcuSession, WsBridge, EnvelopeDecoder, readArray, writeArray, decodeScalar, encodeScalar, applyWrite } from './protocol';
import { decodeOch, RealtimeValues } from './realtime';

export interface HubOptions {
  wsUrl: string;
  defaultIniUrl?: string;
}

export type ConnState = 'idle' | 'connecting' | 'connected' | 'error';

export interface TableRef {
  field: IniField;
  page: number;
}

/**
 * The surface of TuneHub that the UI (App, AutoTunePanel) depends on.
 * DemoHub implements the same interface so the whole app can run without an
 * ESP32 (see lib/demoHub.ts). Keeping App bound to this interface instead of
 * the concrete class makes the live/demo swap type-safe.
 */
export interface TunableHub {
  def: EcuDefinition | null;
  state: ConnState;
  onState?: (s: ConnState) => void;
  onRealtime?: (v: RealtimeValues) => void;
  onError?: (msg: string) => void;
  loadIni(url?: string): Promise<EcuDefinition>;
  /** Parse raw INI text directly (multi-INI: text already fetched by caller). */
  parseIniText(text: string): EcuDefinition;
  connect(): Promise<void>;
  disconnect(): void;
  listTables(): TableRef[];
  readTableGrid(ref: TableRef): Promise<number[][]>;
  writeTableGrid(ref: TableRef, grid: number[][]): Promise<void>;
  burnPage(page: number): Promise<void>;
  exportTune(): Promise<{ signature: string; date: string; pages: Record<number, number[]> }>;
  importTune(json: { pages: Record<number, number[]> }): Promise<void>;
  getTableRefByName(name: string): TableRef | null;
  buildAutotuneContext(requestedTable?: string): Promise<AutotuneContext>;
  /** Read a scalar constant field's current engine value from its page. */
  readConstant(page: number, offset: number, type: string, scale: number, translate: number): Promise<number>;
  /** Write a scalar constant field's engine value into its page (RAM). */
  writeConstant(page: number, offset: number, type: string, scale: number, translate: number, engineValue: number): Promise<void>;
  /** All scalar/bits constant fields across pages (for a settings panel). */
  listConstants(): IniField[];
  /** True when the ECU session is live (constants can be read/written). */
  isConnected(): boolean;
  /**
   * Resolve the field set of an INI [UserDefined] dialog (menu → dialog →
   * panel tree, incl. sintesis std_injection) to (label, name) pairs —
   * the same filter LibreTune's DialogRenderer applies.
   */
  resolveDialogFields(dialogName: string): { label: string; name: string }[];
  /**
   * Current value map for constants (name -> engine value).
   * Works connected (read from ECU RAM) OR offline (falls back to the INI
   * factory defaultValue when the ECU isn't reachable — lets "Engine
   * Constants" open without hardware). When `names` is given, only those
   * constants are read (a dialog's own field set).
   */
  readConstantState(names?: string[]): Promise<Record<string, number>>;
  /**
   * Apply constant values. Writes to ECU RAM when connected; offline builds a
   * dirty map so the values survive in the panel until a connection exists.
   * Returns true if anything was written to the ECU, false if only staged.
   * When `names` is given only those constants are written.
   */
  writeConstantState(vals: Record<string, number>, names?: string[]): Promise<boolean>;
  /** INI [CurveEditor] definitions ({name: CurveRef}). */
  listCurves(): CurveRef[];
  /** Read curve X bins + Y values by name (arrays resolved via INI). */
  readCurve(name: string): Promise<{ xBins: number[]; yBins: number[] }>;
  /** Write curve Y values (and X bins if provided) to ECU RAM. */
  writeCurve(name: string, xBins: number[], yBins: number[]): Promise<void>;
}

export interface AutotuneContext {
  veRef: TableRef;
  veField: IniField;
  veGrid: number[][];
  xBins: number[];
  yBins: number[];
  afrGrid: number[][] | null;
  loadChannel: string;
  rpmChannel: string;
  targetAfrFromTable: boolean;
}

export class TuneHub implements TunableHub {
  def: EcuDefinition | null = null;
  session: EcuSession | null = null;
  state: ConnState = 'idle';
  onState?: (s: ConnState) => void;
  onRealtime?: (v: RealtimeValues) => void;
  onError?: (msg: string) => void;

  private bridge: WsBridge | null = null;
  private dec = new EnvelopeDecoder();
  private pollTimer: number | null = null;
  private iniText = '';
  private iniUrl = '';
  // cached page bytes per page (read at load)
  private pageCache = new Map<number, Uint8Array>();

  constructor(private opts: HubOptions) {
    this.iniUrl = opts.defaultIniUrl || '/speeduino.ini';
  }

  async loadIni(url?: string): Promise<EcuDefinition> {
    const u = url || this.iniUrl;
    const resp = await fetch(u);
    if (!resp.ok) throw new Error(`INI load failed: ${resp.status} ${u}`);
    const text = await resp.text();
    return this.parseIniText(text);
  }

  parseIniText(text: string): EcuDefinition {
    this.iniText = text;
    this.def = parseIni(text);
    return this.def;
  }

  async connect(): Promise<void> {
    if (!this.def) await this.loadIni();
    this.setState('connecting');
    try {
      this.bridge = new WsBridge(this.opts.wsUrl);
      await new Promise<void>((resolve, reject) => {
        this.bridge!.onOpen(() => resolve());
        this.bridge!.onClose(() => reject(new Error('WebSocket closed')));
        // fail fast after 5s
        setTimeout(() => reject(new Error('Connect timeout')), 5000);
      });
      this.session = new EcuSession(this.def!, this.bridge!, this.dec);
      this.session.start();
      this.setState('connected');
      this.startPolling();
    } catch (e) {
      this.setState('error');
      this.onError?.(String((e as Error).message || e));
      throw e;
    }
  }

  disconnect(): void {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.bridge?.close();
    this.bridge = null;
    this.session = null;
    this.setState('idle');
  }

  private setState(s: ConnState) {
    this.state = s;
    this.onState?.(s);
  }

  private startPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const poll = async () => {
      if (!this.session) return;
      try {
        const och = await this.session.readOch();
        if (!this.def) return;
        const vals = decodeOch(och, this.def);
        this.onRealtime?.(vals);
      } catch {
        /* transient poll errors ignored */
      }
    };
    poll();
    this.pollTimer = window.setInterval(poll, 500) as unknown as number;
  }

  // ---- Tables ----

  /** List all array (table/curve) fields across all pages. */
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
    if (!this.session) throw new Error('Not connected');
    const bytes = await this.session.readPageChunked(page);
    this.pageCache.set(page, bytes);
    return bytes;
  }

  async readTableGrid(ref: TableRef): Promise<number[][]> {
    const bytes = await this.readTable(ref.page);
    return readArray(ref.field, bytes);
  }

  async writeTableGrid(ref: TableRef, grid: number[][]): Promise<void> {
    if (!this.session) throw new Error('Not connected');
    let bytes = this.pageCache.get(ref.page);
    if (!bytes) bytes = await this.readTable(ref.page);
    const data = new Uint8Array(bytes);
    writeArray(ref.field, grid, data);
    await this.session.writePage(ref.page, data);
    this.pageCache.set(ref.page, data);
  }

  async burnPage(page: number): Promise<void> {
    if (!this.session) throw new Error('Not connected');
    await this.session.burnPage(page);
  }

  /** Read every page of the ECU and snapshot as a JSON tune file (like .msq). */
  async exportTune(): Promise<{ signature: string; date: string; pages: Record<number, number[]> }> {
    if (!this.session) throw new Error('Not connected');
    if (!this.def) throw new Error('No INI loaded');
    const pages: Record<number, number[]> = {};
    for (const p of this.def.pages) {
      const bytes = await this.readTable(p.page);
      pages[p.page] = Array.from(bytes);
    }
    return { signature: this.def.signature, date: new Date().toISOString(), pages };
  }

  /** Restore a tune JSON snapshot back into ECU RAM (write every page). */
  async importTune(json: { pages: Record<number, number[]> }): Promise<void> {
    if (!this.session) throw new Error('Not connected');
    for (const [pg, bytesArr] of Object.entries(json.pages)) {
      const page = parseInt(pg, 10);
      const data = new Uint8Array(bytesArr);
      await this.session.writePage(page, data);
      this.pageCache.set(page, data);
    }
  }

  /** Decode a grid into a labelled set (for editing). Engine values already. */
  getTableRefByName(name: string): TableRef | null {
    if (!this.def) return null;
    const f = this.def.allByName.get(name);
    if (!f) return null;
    return { field: f, page: f.page };
  }

  // ---- Constants / settings fields ----

  async readConstant(page: number, offset: number, type: string, scale: number, translate: number): Promise<number> {
    if (!this.session) throw new Error('Not connected');
    let bytes = this.pageCache.get(page);
    if (!bytes) bytes = await this.readTable(page);
    return decodeScalar(bytes, type, offset) * scale + translate;
  }

  async writeConstant(page: number, offset: number, type: string, scale: number, translate: number, engineValue: number): Promise<void> {
    if (!this.session) throw new Error('Not connected');
    let bytes = this.pageCache.get(page);
    if (!bytes) bytes = await this.readTable(page);
    const data = new Uint8Array(bytes);
    encodeScalar(applyWrite({ scale, translate }, engineValue), type, data, offset);
    await this.session.writePage(page, data);
    this.pageCache.set(page, data);
  }

  listConstants(): IniField[] {
    const out: IniField[] = [];
    if (!this.def) return out;
    for (const p of this.def.pages) {
      for (const f of p.fields) {
        if (f.kind === 'scalar' || f.kind === 'bits') out.push(f);
      }
    }
    // PcVariables (PC-computed locals) also appear in dialogs like gaugeLimits.
    for (const f of this.def.pcVars.values()) out.push(f);
    return out.filter((f) => !/^(pad|reserved|unused)/i.test(f.name)).slice(0, 400);
  }

  // ---- Curves (1D [CurveEditor]) ----

  listCurves(): CurveRef[] {
    return this.def ? [...this.def.curveRefs.values()] : [];
  }

  async readCurve(name: string): Promise<{ xBins: number[]; yBins: number[] }> {
    if (!this.def) throw new Error('INI not loaded');
    const c = this.def.curveRefs.get(name);
    if (!c) throw new Error('Unknown curve: ' + name);
    const y = this.def.allByName.get(c.yBinsField);
    if (!y || y.kind !== 'array') throw new Error('curve Y field missing: ' + c.yBinsField);
    const x = this.def.allByName.get(c.xBinsField);
    const pt = await this.readTable(y.page);
    const yBins = readArray(y, pt).map((r) => r[0]);
    let xBins = yBins.map((_, i) => i);
    if (x && x.kind === 'array') {
      xBins = readArray(x, await this.readTable(x.page)).map((r) => r[0]);
    }
    return { xBins, yBins };
  }

  async writeCurve(name: string, xBins: number[], yBins: number[]): Promise<void> {
    if (!this.def) throw new Error('INI not loaded');
    const c = this.def.curveRefs.get(name);
    if (!c) throw new Error('Unknown curve: ' + name);
    const y = this.def.allByName.get(c.yBinsField);
    if (!y || y.kind !== 'array') throw new Error('curve Y field missing: ' + c.yBinsField);
    const yRef = { field: y, page: y.page };
    await this.writeTableGrid(yRef, yBins.map((v) => [v]));
  }

  // ---- Constants: offline-safe (reads INI defaults when the ECU is absent) ----

  private offConst = new Map<string, number>();

  isConnected(): boolean {
    return !!this.session && this.state === 'connected';
  }

  resolveDialogFields(dialogName: string): { label: string; name: string }[] {
    if (!this.def) return [];
    return resolveDialogFieldsUtil(dialogName, this.def);
  }

  async readConstantState(names?: string[]): Promise<Record<string, number>> {
    const wanted = names ? new Set(names) : null;
    // PcVariables are PC-computed/current-value locals (LibreTune marks them
    // is_pc_variable): they come from the INI defaults, never an ECU page.
    const pcRead = (f: IniField): number | undefined => {
      const d = this.def?.defaults.get(f.name)?.[0];
      return d !== undefined ? d : (f.kind === 'bits' ? 0 : (f.lo || 0));
    };
    const out: Record<string, number> = {};
    for (const f of this.listConstants()) {
      if (wanted && !wanted.has(f.name)) continue;
      if (f.isPcVariable) { out[f.name] = pcRead(f) ?? 0; continue; }
      // explicit offline value takes priority (user edited while disconnected)
      const staged = this.offConst.get(f.name);
      if (staged !== undefined) { out[f.name] = staged; continue; }
      if (!this.isConnected()) {
        // INI defaultValue is stored in display units (LibreTune keeps it
        // verbatim and get_constant_value returns it as-is offline), so a
        // scalar's default is used directly — never inverse-scaled.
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
        /* unreadable -> leave as undefined (panel shows blank/0) */
      }
    }
    return out;
  }

  async writeConstantState(vals: Record<string, number>, names?: string[]): Promise<boolean> {
    const wanted = names ? new Set(names) : null;
    let wrote = false;
    for (const f of this.listConstants()) {
      if (wanted && !wanted.has(f.name)) continue;
      if (f.isPcVariable) continue; // read-only PC-computed locals: never written
      const v = vals[f.name];
      if (v === undefined) continue;
      if (!this.isConnected()) {
        // stage offline; applied to the ECU on a later Send once connected
        this.offConst.set(f.name, v);
        continue;
      }
      const lo = f.lo || 0, hi = f.hi || 255;
      const ev = Math.max(lo, Math.min(hi, v));
      if (f.kind === 'bits') {
        const raw = (await this.readConstant(f.page, f.offset, f.type, 1, 0)) >>> 0;
        const from = f.bitFrom ?? 0, to = f.bitTo ?? from;
        const width = to - from + 1;
        const mask = (((1 << width) - 1) << from) >>> 0;
        const poked = (raw & ~mask) | (((ev | 0) << from) & mask);
        await this.writeConstant(f.page, f.offset, f.type, 1, 0, poked);
      } else {
        await this.writeConstant(f.page, f.offset, f.type, f.scale, f.translate, ev);
      }
      wrote = true;
    }
    return wrote;
  }

  /**
   * Build an AutoTune context: resolve the VE table + its X/Y axis bins and
   * the AFR target table (which shares the same axes by convention).
   * Falls back to the first 2D table on page 2 (Speeduino veTable) if names
   * are not found.
   */
  async buildAutotuneContext(requestedTable?: string): Promise<AutotuneContext> {
    if (!this.def) throw new Error('No INI loaded');
    // Candidate VE tables (in preference order)
    const veNames = requestedTable
      ? [requestedTable]
      : ['veTable', 'veTable1', 'fuelTable', 'veTable2'];
    let veRef: TableRef | null = null;
    for (const n of veNames) {
      veRef = this.getTableRefByName(n);
      if (veRef) break;
    }
    if (!veRef) {
      // fallback: first 2D array on page 2
      const p2 = this.def.pages.find((p) => p.page === 2);
      const f2 = p2?.fields.find((f) => f.kind === 'array' && f.shape?.length === 2);
      if (f2) veRef = { field: f2, page: 2 };
    }
    if (!veRef) {
      // last resort: first 2D array anywhere
      for (const p of this.def.pages) {
        const f = p.fields.find((x) => x.kind === 'array' && x.shape?.length === 2);
        if (f) { veRef = { field: f, page: p.page }; break; }
      }
    }
    if (!veRef) throw new Error('No VE (fuel) table found for AutoTune');

    const veGrid = await this.readTableGrid(veRef);
    const veField = veRef.field;
    const pageFields = this.def.pages.find((p) => p.page === veRef.page)?.fields || [];

    // Axis bins: 1D arrays on the same page (rpmBins, fuelLoadBins)
    const oneD = pageFields.filter((f) => f.kind === 'array' && f.shape?.length === 1);
    const xBinField = oneD.find((f) => /rpm/i.test(f.name)) || oneD[0];
    const yBinField = oneD.find((f) => /load|map/i.test(f.name)) || oneD[1] || oneD[0];

    const xBinsRaw = xBinField ? await this.readTableGrid({ field: xBinField, page: veRef.page }) : [];
    const yBinsRaw = yBinField ? await this.readTableGrid({ field: yBinField, page: veRef.page }) : [];
    const xBins = xBinsRaw.map((r) => r[0]);
    const yBins = yBinsRaw.map((r) => r[0]);

    // AFR target table (afrTable), same axes
    const afrRef = this.getTableRefByName('afrTable') ||
      (() => { const f = this.def!.allByName.get('afrTable1'); return f ? { field: f, page: f.page } : null; })();
    let afrGrid: number[][] | null = null;
    if (afrRef) {
      try { afrGrid = await this.readTableGrid(afrRef); } catch { /* ignore */ }
    }
    // Load-axis realtime channel name (fuelLoad vs map)
    const loadChannel = yBinField?.name.replace('Bins', '').replace('bins', '') || 'fuelLoad';

    return {
      veRef,
      veField,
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

export type { RealtimeValues };
