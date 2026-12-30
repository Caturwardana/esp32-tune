import { useEffect, useRef, useState, type ReactNode } from 'react';
import { TuneHub, TableRef, RealtimeValues, TunableHub } from './lib/hub';
import { DemoHub } from './lib/demoHub';
import { EcuDefinition, IniField, resolveMenuRef, CurveRef, TableDef, collectPanelCurves, resolveDialogFields } from './lib/iniUtils';
import AnalogGauge from './components/AnalogGauge';
import AutoTunePanel from './components/AutoTunePanel';
import DatalogPanel from './components/DatalogPanel';
import PresetDashboard, { type PresetId } from './components/PresetDashboard';
import SettingsPanel from './components/SettingsPanel';
import TuneHistoryPanel from './components/TuneHistoryPanel';
import CurveEditorMobile from './components/CurveEditor';
import IniManager from './components/IniManager';
import { listInis, getIniText, isDefaultIni } from './lib/iniStore';
import { displayChannel, type UnitPref } from './lib/units';
import { TuneHistory } from './lib/versioning';
import * as ops from './lib/tableOps';
import './theme.css';
import './App.css';

// Available display themes (tokens in theme.css, data-theme on <html>).
const THEMES = ['midnight', 'dark', 'carbon', 'nord', 'dracula', 'light'] as const;

// WebSocket URL: same host as page, port 8765 (the ESP32 bridge).
const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:8765`;

// Value -> heatmap color, blue (lean/low) .. green .. yellow .. red (rich/high),
// the same visual language as LibreTune/TunerStudio heat-maps.
export function valueHeat(v: number, lo: number, hi: number): string | null {
  if (!isFinite(v)) return null;
  const t = hi > lo ? (v - lo) / (hi - lo) : 0.5;
  const c = Math.max(0, Math.min(1, t));
  // bands: blue -> cyan -> green -> yellow -> orange -> red
  const stops: [number, [number, number, number]][] = [
    [0.0, [33, 74, 136]],
    [0.25, [35, 116, 160]],
    [0.5, [63, 185, 80]],
    [0.7, [210, 153, 34]],
    [0.85, [240, 121, 53]],
    [1.0, [248, 81, 73]],
  ];
  for (let i = 1; i < stops.length; i++) {
    if (c <= stops[i][0]) {
      const [t0, [r0, g0, b0]] = stops[i - 1];
      const [t1, [r1, g1, b1]] = stops[i];
      const f = (c - t0) / (t1 - t0);
      const r = Math.round(r0 + (r1 - r0) * f);
      const g = Math.round(g0 + (g1 - g0) * f);
      const b = Math.round(b0 + (b1 - b0) * f);
      return `rgba(${r},${g},${b},0.55)`;
    }
  }
  return `rgba(${248},${81},${73},0.55)`;
}

function num2str(v: number): string {
  if (!isFinite(v)) return '';
  return Number.isInteger(v) ? String(v) : String(+v.toFixed(1));
}

// Current live position in table cell coordinates (col = rpm axis, row = load).
function livePos(
  realtime: RealtimeValues | null,
  xLabels: string[],
  yLabels: string[],
  xBins: number[],
  yBins: number[],
  rpmCh = 'rpm',
  loadCh = 'fuelLoad',
): { c: number; r: number } | null {
  const rpm = realtime ? Number(realtime[rpmCh]) : NaN;
  const load = realtime ? Number(realtime[loadCh]) : NaN;
  if (!isFinite(rpm) || !isFinite(load)) return null;
  if (!xBins.length || !yBins.length) return null;
  let c = xBins.findIndex((b) => rpm <= b);
  if (c === -1) c = xBins.length - 1;
  if (c < 0) c = 0;
  let r = yBins.findIndex((b) => load <= b);
  if (r === -1) r = yBins.length - 1;
  if (r < 0) r = 0;
  void xLabels; void yLabels;
  return { c, r };
}

interface Props {
  iniUrl?: string;
}

export default function App({ iniUrl = '/speeduino.ini' }: Props) {
  const hubRef = useRef<TunableHub | null>(null);
  const [hub, setHub] = useState<TunableHub | null>(null);
  const [state, setState] = useState('');
  const [realtime, setRealtime] = useState<RealtimeValues | null>(null);
  const [def, setDef] = useState<EcuDefinition | null>(null);
  const [tables, setTables] = useState<TableRef[]>([]);
  const [channelNames, setChannelNames] = useState<string[]>([]);
  const [activeTable, setActiveTable] = useState<TableRef | null>(null);
  const [grid, setGrid] = useState<number[][]>([]);
  const [xLabels, setXLabels] = useState<string[]>([]);
  const [yLabels, setYLabels] = useState<string[]>([]);
  const [xUnits, setXUnits] = useState('');
  const [yUnits, setYUnits] = useState('');
  const [xBins, setXBins] = useState<number[]>([]);
  const [yBins, setYBins] = useState<number[]>([]);
  const [iniStatus, setIniStatus] = useState('not loaded');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);
  const [showAutotune, setShowAutotune] = useState(false);
  const [showDatalog, setShowDatalog] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [follow, setFollow] = useState(true);
  const [active, setActive] = useState<[number, number] | null>(null); // [row, col] active cell
  // Table operations (LibreTune table editor): a selected block of cells +
  // the active cell. `sel` holds a rectangular range as [[r0,c0],[r1,c1]].
  const [sel, setSel] = useState<[number, number][] | null>(null);
  const [locked, setLocked] = useState<Record<string, boolean>>({}); // "r,c" -> locked
  const [showRebin, setShowRebin] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  /** which INI [UserDefined] dialog the settings panel is editing. */
  const [settingsDialog, setSettingsDialog] = useState<string>('engine_constants');
  const [showHistory, setShowHistory] = useState(false);
  const [autoCommit, setAutoCommit] = useState(() => localStorage.getItem('lt.autocommit') !== '0');
  // Active INI version (slug; e.g. "speeduino", "rusefi-..."). Persisted.
  const [activeIni, setActiveIni] = useState<string>(() =>
    localStorage.getItem('lt.ini') || 'speeduino');
  const [iniList, setIniList] = useState<{ name: string; bytes: number }[]>([]);
  const [showIniManager, setShowIniManager] = useState(false);
  useEffect(() => { localStorage.setItem('lt.ini', activeIni); }, [activeIni]);
  // Curve editor: currently open curve (name) + its loaded bins.
  const [curve, setCurve] = useState<CurveRef | null>(null);
  const [curveData, setCurveData] = useState<{ x: number[]; y: number[] }>({ x: [], y: [] });
  const [preset, setPreset] = useState<PresetId>(() =>
    (localStorage.getItem('lt.preset') as PresetId) || 'basic');
  useEffect(() => { localStorage.setItem('lt.preset', preset); }, [preset]);
  useEffect(() => { localStorage.setItem('lt.autocommit', autoCommit ? '1' : '0'); }, [autoCommit]);
  const histRef = useRef<TuneHistory | null>(null);
  if (!histRef.current) histRef.current = new TuneHistory();
  // Undo/redo history (LibreTune history trail): snapshots of the grid.
  const [history, setHistory] = useState<number[][][]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  // Copy buffer: rectangular grid + its top-left cell (LibreTune copy/paste).
  const [clip, setClip] = useState<{ z: number[][]; r: number; c: number } | null>(null);
  const realtimeRef = useRef<RealtimeValues | null>(null);
  const gridRef = useRef<number[][]>([]);
  gridRef.current = grid;

  // Theme + unit prefs (persisted like LibreTune settings).
  const [theme, setTheme] = useState<string>(() => localStorage.getItem('lt.theme') || 'midnight');
  const [unitPref, setUnitPref] = useState<UnitPref>(() =>
    (localStorage.getItem('lt.units') as UnitPref) || 'metric');
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('lt.theme', theme);
  }, [theme]);
  useEffect(() => {
    localStorage.setItem('lt.units', unitPref);
  }, [unitPref]);

  useEffect(() => {
    const h = new TuneHub({ wsUrl: WS_URL, defaultIniUrl: iniUrl });
    hubRef.current = h;
    setHub(h);
    h.onState = (s) => setState(s);
    h.onRealtime = (r) => { setRealtime(r); realtimeRef.current = r; setTick((t) => t + 1); };
    h.onError = (m) => setError(m);
    // Discover stored INI versions on the ESP32 (empty/broken on dev server).
    listInis().then((l) => setIniList(l.ecus)).catch(() => setIniList([]));
    // Load INI by slug: default uses /speeduino.ini, others use /ini/get?name=.
    getIniText(activeIni)
      .then((text) => {
        const d = h.parseIniText(text);
        setDef(d);
        setIniStatus(`loaded: ${d.signature || d.nPages + ' pages'} | ${d.nPages} pages`);
        setTables(h.listTables());
        setChannelNames(d.ochFields.map((f) => f.name).slice(0, 60));
        // INI version changed: close any editor showing the old ECU's data.
        setActiveTable(null);
        setGrid([]);
        setCurve(null);
        setShowSettings(false);
      })
      .catch((e) => setIniStatus('error loading INI: ' + String(e)));
    return () => h.disconnect();
  }, [activeIni, iniUrl]);

  const startDemo = async () => {
    setError('');
    setState('connecting');
    setIniStatus('demo mode…');
    const h = new DemoHub(500);
    hubRef.current = h;
    setHub(h);
    h.onState = (s) => setState(s);
    h.onRealtime = (r) => { setRealtime(r); realtimeRef.current = r; setTick((t) => t + 1); };
    h.onError = (m) => setError(m);
    try {
      const d = h.parseIniText(await getIniText(activeIni));
      setDef(d);
      setIniStatus(`DEMO: ${d.signature || d.nPages + ' pages'} | ${d.nPages} pages (tanpa ESP32)`);
      setTables(h.listTables());
      setChannelNames(d.ochFields.map((f) => f.name).slice(0, 60));
      await h.connect();
      setError('Demo mode aktif — semua data disimulasikan, tidak menyentuh hardware.');
    } catch (e) {
      setIniStatus('error loading INI: ' + String(e));
      setState('idle');
    }
  };

  const onConnect = async () => {
    setError('');
    try { await hub!.connect(); } catch (e) { setError(String((e as Error).message || e)); }
  };

  // Open a table: read grid + resolve axis labels from the same page's bins.
  const openTable = async (t: TableRef) => {
    setActiveTable(t);
    setBusy(true);
    setDirty(false);
    setActive(null);
    setSel(null);
    setLocked({});
    setHistory([]);
    setHistIdx(-1);
    setClip(null);
    try {
      const g = await hub!.readTableGrid(t);
      setGrid(g);
      const pageFields = hub!.def?.pages.find((p) => p.page === t.page)?.fields || [];
      // axis labels: find 1D arrays on the same page whose TOTAL element count
      // matches the rows/cols of this 2D table (classic Speeduino layout:
      // veTable[16x16] @0, rpmBins[16] @256, fuelLoadBins[16] @272).
      const oneD = pageFields.filter((f) => f.kind === 'array' && f.shape?.length === 1);
      const rows = g.length;
      const cols = g[0]?.length || 0;
      // order candidate bins with the RPM-like on first position for X and
      // load-like for Y, then everything else by total-count match
      const byCount = (n: number) => oneD.filter((f) => (f.shape?.[0] || 0) === n);
      const rpmLike = byCount(cols).find((f) => /rpm|rpmbin/i.test(f.name));
      const loadLike = byCount(rows).find((f) => /load|map|tps/i.test(f.name) && f.name !== rpmLike?.name);
      const xCand = [rpmLike, ...byCount(cols).filter((f) => f !== rpmLike)].filter(Boolean) as typeof oneD;
      const yCand = [loadLike, ...byCount(rows).filter((f) => f !== loadLike)].filter(Boolean) as typeof oneD;
      setXUnits(axisUnitFor(xCand[0]?.name, xCand[0]?.units));
      setYUnits(axisUnitFor(yCand[0]?.name, yCand[0]?.units));
      // axis legend: name + unit of the dominant axis entry
      setXLabels(xCand.map((f) => f.name));
      setYLabels(yCand.map((f) => f.name));
      // numeric bins for follow-mode + real axis labels
      const readBin = async (name: string): Promise<number[]> => {
        const f = pageFields.find((x) => x.name === name);
        if (!f) return [];
        const g2 = await hub!.readTableGrid({ field: f, page: t.page });
        return g2.map((r) => r[0]);
      };
      const rx = rpmLike ? await readBin(rpmLike.name) : [];
      const ry = loadLike ? await readBin(loadLike.name) : [];
      setXBins(rx.length === cols ? rx : []);
      setYBins(ry.length === rows ? ry : []);
    } catch (e) {
      setError('read table failed: ' + String(e));
    } finally {
      setBusy(false);
    }
  };

  // Open a 1D curve from [CurveEditor] (bins + values read from RAM).
  const openCurve = async (c: CurveRef) => {
    setCurve(c);
    setActiveTable(null);
    setXLabels([]);
    setYLabels([]);
    setXUnits('');
    setYUnits('');
    try {
      const d = await hub!.readCurve(c.name);
      setCurveData({ x: d.xBins, y: d.yBins });
      setError('');
    } catch (e) {
      setError('read curve failed: ' + String((e as Error).message || e));
    }
  };

  const writeCurve = async (xBins: number[], yBins: number[]) => {
    if (!curve) return;
    await hub!.writeCurve(curve.name, xBins, yBins);
    setDirty(false);
  };

  const setCell = (r: number, c: number, value: number) => {
    if (!grid) return;
    const f = activeTable?.field;
    let v = value;
    if (f && f.hi > f.lo) v = Math.max(f.lo, Math.min(f.hi, v));
    const next = grid.map((row, ri) => (ri === r ? row.map((cell, ci) => (ci === c ? v : cell)) : row));
    pushHist();
    setGrid(next);
    setDirty(true);
  };

  // ---- Undo/redo (LibreTune history trail) ----
  const pushHist = () => {
    setHistory((h) => [...h.slice(0, histIdx + 1), grid]);
    setHistIdx((i) => i + 1);
  };
  const canUndo = histIdx > 0;
  const canRedo = histIdx < history.length - 1;
  const undo = () => {
    if (!canUndo) return;
    setHistIdx((i) => i - 1);
    setGrid(history[histIdx - 1]);
    setDirty(true);
  };
  const redo = () => {
    if (!canRedo) return;
    setHistIdx((i) => i + 1);
    setGrid(history[histIdx + 1]);
    setDirty(true);
  };

  // ---- Table operations (LibreTune table editor surface) ----
  // A selection is a rectangle [[minR, minC],[maxR, maxC]] in grid coords.
  // Ops apply to the rectangle (or to the active cell when no rectangle).
  const selCells = (): ops.Cell[] => {
    if (!sel) return active ? [active] : [];
    const [a, b] = sel;
    const out: ops.Cell[] = [];
    for (let r = a[0]; r <= b[0]; r++) for (let c = a[1]; c <= b[1]; c++) out.push([r, c]);
    return out;
  };
  const applyOp = (fn: (g: number[][]) => number[][], label: string) => {
    if (!grid) return;
    const cells = selCells();
    if (!cells.length) return;
    let next = fn(grid);
    // Clamp result to the field's valid range so bulk ops never escape bounds.
    const f = activeTable?.field;
    if (f && f.hi > f.lo) {
      next = next.map((row) => row.map((v) => Math.max(f.lo, Math.min(f.hi, v))));
    }
    // bump dirty only if something changed
    pushHist();
    setDirty(true);
    setGrid(next);
    setError('');
  };
  const opSetEqual = (v: number) =>
    applyOp((g) => ops.setEqual(g, selCells(), v), 'setEqual');
  const opAddOffset = (v: number) =>
    applyOp((g) => ops.addOffset(g, selCells(), v), 'addOffset');
  const opScale = (v: number) =>
    applyOp((g) => ops.scale(g, selCells(), v), 'scale');
  // Bulk raise/lower the whole selection by a fixed (small) increment —
  // the "raise/lower several cells at once" gesture for a block.
  const opBulkStep = (step: number) =>
    applyOp((g) => ops.addOffset(g, selCells(), step), `bulkStep${step}`);
  const opInterpolate = () =>
    applyOp((g) => ops.interpolate(g, selCells()), 'interpolate');
  const opSmooth = (v: number) =>
    applyOp((g) => ops.smooth(g, selCells(), v), 'smooth');

  const onLock = () => {
    if (!sel && !active) return;
    const cells = selCells();
    const next = { ...locked };
    // toggle based on the first cell's current lock state
    const first = cells[0];
    const wasLocked = !!next[`${first[0]},${first[1]}`];
    for (const [r, c] of cells) next[`${r},${c}`] = !wasLocked;
    setLocked(next);
  };

  // Copy the selection block (or active cell) into the clip buffer.
  const copySelection = () => {
    const cells = selCells();
    if (!cells.length || !grid) return;
    const rs = cells.map(([r]) => r), cs = cells.map(([, c]) => c);
    const r0 = Math.min(...rs), r1 = Math.max(...rs), c0 = Math.min(...cs), c1 = Math.max(...cs);
    const z: number[][] = [];
    for (let r = r0; r <= r1; r++) z.push(grid[r].slice(c0, c1 + 1));
    setClip({ z, r: r0, c: c0 });
    setError('Copied ' + z.length + '×' + (z[0]?.length || 0) + ' block');
  };

  // Paste the clip buffer at the active cell (or selection top-left).
  const pasteClip = () => {
    if (!clip || !active || !grid) return;
    const r0 = active[0], c0 = active[1];
    const next = grid.map((row) => row.slice());
    clip.z.forEach((row, dr) => {
      row.forEach((v, dc) => {
        const rr = r0 + dr, cc = c0 + dc;
        if (next[rr]?.[cc] !== undefined) next[rr][cc] = v;
      });
    });
    pushHist();
    setGrid(next);
    setDirty(true);
    setError('Pasted ' + clip.z.length + '×' + (clip.z[0]?.length || 0) + ' block');
  };

  // Re-bin: replace the grid's axes + Z via ops.rebin (LibreTune RebinDialog).
  const applyRebin = (newXB: number[], newYB: number[], interpolateZ: boolean) => {
    if (!grid || !xBins.length || !yBins.length) return;
    pushHist();
    const r = ops.rebin(xBins, yBins, grid, newXB, newYB, interpolateZ);
    setGrid(r.z);
    setXBins(r.xBins);
    setYBins(r.yBins);
    setXLabels([xLabels[0] || 'X']);
    setYLabels([yLabels[0] || 'Y']);
    setSel(null);
    setActive(null);
    setDirty(true);
    setShowRebin(false);
  };

  // apply send/burn marks clean if the write succeeded
  const applyTable = async () => {
    if (!activeTable) return;
    setBusy(true);
    try {
      await hub!.writeTableGrid(activeTable, gridRef.current);
      setError('');
      setDirty(false);
      if (autoCommit && histRef.current) {
        try {
          const tune = await hub!.exportTune();
          await histRef.current.commit({ signature: tune.signature, message: `send ${activeTable.field.name}`, branch: 'main', pages: tune.pages });
        } catch { /* auto-commit best effort */ }
      }
    }
    catch (e) { setError('write failed: ' + String(e)); }
    finally { setBusy(false); }
  };

  const burn = async () => {
    if (!activeTable) return;
    if (!confirm('Burn page ' + activeTable.page + '? This modifies ECU flash.')) return;
    setBusy(true);
    try { await hub!.burnPage(activeTable.page); setError(''); setDirty(false); }
    catch (e) { setError('burn failed: ' + String(e)); }
    finally { setBusy(false); }
  };

  const saveTune = async () => {
    if (!hub) return;
    setBusy(true);
    try {
      const tune = await hub.exportTune();
      const blob = new Blob([JSON.stringify(tune, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `tune-${(tune.signature || 'ecu').replace(/[^a-zA-Z0-9]+/g, '-')}-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setError('');
    } catch (e) { setError('save failed: ' + String(e)); }
    finally { setBusy(false); }
  };

  const loadTune = async (file?: File) => {
    if (!hub || !file) return;
    setBusy(true);
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      await hub.importTune(json);
      setError('tune loaded to ECU RAM ✓ (burn untuk menyimpan)');
    } catch (e) { setError('load failed: ' + String(e)); }
    finally { setBusy(false); }
  };

  const rt = (n: string) => (realtime?.[n] as number) || 0;

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo">⚡</span>
          <div className="brandTxt">
            <h1>LibreTune <em>Mobile</em></h1>
            <span className="tagline">Tune di jalan · Nol PC</span>
          </div>
        </div>
        <span className={`chip state ${state}`} title="Koneksi ke ESP32">
          <span className={`dot ${state === 'connected' ? 'pulse' : ''}`} />{state || 'idle'}
        </span>
        <select className="menuBtn" title="Theme"
          value={theme} onChange={(e) => setTheme(e.target.value)}>
          {THEMES.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <select className="menuBtn" title="Units"
          value={unitPref} onChange={(e) => setUnitPref(e.target.value as UnitPref)}>
          <option value="metric">Metric</option>
          <option value="imperial">Imperial</option>
        </select>
        {/* INI version picker — stored on the ESP32 flash (multi-INI). */}
        <select className="menuBtn" title="Versi INI (ECU)"
          value={activeIni} onChange={(e) => setActiveIni(e.target.value)}>
          {iniList.length ? (
            iniList.map((e) => <option key={e.name} value={e.name}>{e.name}</option>)
          ) : (
            <option value="speeduino">speeduino</option>
          )}
        </select>
        <button className="menuBtn" title="Kelola INI versi (upload/import/hapus)"
          onClick={() => setShowIniManager(true)}>🗄</button>
        <span className="ini">{iniStatus}</span>
      </header>

      <div className="toolbar">
        <button disabled={state === 'connected'} onClick={onConnect}>🔌 Connect</button>
        <button className="demo-btn" onClick={startDemo}>▶ Demo</button>
        {state === 'connected' && <button onClick={() => hub!.disconnect()}>Disconnect</button>}
        {state === 'connected' && (
          <>
            <button onClick={saveTune} disabled={busy}>💾 Save tune</button>
            <label className="btn-file">📂 Load tune
              <input type="file" accept="application/json,.json" hidden
                onChange={(e) => loadTune(e.target.files?.[0])} />
            </label>
            <button className={showAutotune ? 'active' : ''} onClick={() => setShowAutotune(!showAutotune)}>🔥 AutoTune</button>
            <button className={showDatalog ? 'active' : ''} onClick={() => setShowDatalog(!showDatalog)}>📈 Datalog</button>
            <button className={showHistory ? 'active' : ''} onClick={() => setShowHistory(!showHistory)}>🗂 History</button>
          </>
        )}
        {error && <span className="error">{error}</span>}
      </div>

      {/* Dashboard — always visible when connected */}
      {state === 'connected' && (
        <div className="dashboard">
          <PresetDashboard preset={preset} rt={realtime || {}} unitPref={unitPref} setPreset={setPreset} />
        </div>
      )}

      <div className="main">
        <aside className="list">
          <h3>Tabel &amp; Curve</h3>
          <MenuTree
            def={def}
            onOpenTable={openTable}
            onOpenSpecial={(label, special) => {
              // dialog:<name> from a menu dialog node → open that INI dialog.
              // std_constants / std_realtime → constants panel (all fields).
              if (/^dialog:/.test(special)) {
                setSettingsDialog(special.slice(7));
                setShowSettings(true);
                return;
              }
              if (special === 'std_constants' || special === 'std_realtime' ||
                  /constant|setting|Config/i.test(label)) {
                setSettingsDialog('engine_constants');
                setShowSettings(true);
              } else {
                setError(`Panel '${special || label}' belum di-port + belum dibuka di mobile — aktif di desktop LibreTune.`);
              }
            }}
            onOpenCurve={openCurve}
            activeName={activeTable?.field.name}
            allTables={tables}
          />
        </aside>

        <section className="content">
          {activeTable ? (
            <>
              <h2>
                {activeTable.field.name}
                <span className="units">{activeTable.field.units}</span>
                <span className="dirtyFlag">{dirty ? '●' : ''}</span>
              </h2>
              {busy && <div className="busy">Reading…</div>}
              <div className="viewOpts">
                <label className="chk">Follow live
                  <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
                </label>
                <span className="axisHintTxt">
                  X: {xLabels[0] || 'RPM-axis'}{xUnits ? ` [${xUnits}]` : ''} · Y: {yLabels[0] || 'Load-axis'}{yUnits ? ` [${yUnits}]` : ''}
                </span>
              </div>
              <TableGrid
                grid={grid}
                onCell={setCell}
                field={activeTable.field}
                xLabels={xLabels}
                yLabels={yLabels}
                xUnits={xUnits}
                yUnits={yUnits}
                xBins={xBins}
                yBins={yBins}
                follow={follow}
                lp={livePos(realtime, xLabels, yLabels, xBins, yBins,
                  def?.allByName.has('rpm') ? 'rpm' : 'rpm',
                  def?.allByName.has('fuelLoad') ? 'fuelLoad' : 'map')}
                onSelect={(r, c) => setActive([r, c])}
                active={active}
                sel={sel}
                locked={locked}
                onSelChange={setSel}
              />
              <TableOpsBar
                active={!!active || !!sel}
                hasUnsaved={dirty}
                disabled={!grid.length}
                onSetEqual={opSetEqual}
                onAddOffset={opAddOffset}
                onScale={opScale}
                onBulkStep={opBulkStep}
                onInterpolate={opInterpolate}
                onSmooth={opSmooth}
                onLock={onLock}
                onClearSel={() => setSel(null)}
                onRebin={() => setShowRebin(true)}
                onUndo={undo}
                onRedo={redo}
                onCopy={copySelection}
                onPaste={pasteClip}
                canUndo={canUndo}
                canRedo={canRedo}
                hasClip={!!clip}
                lockedCount={Object.keys(locked).length}
              />
              {showRebin && xBins.length > 0 && yBins.length > 0 && (
                <RebinSheet
                  xAxisName={xLabels[0] || 'X'}
                  yAxisName={yLabels[0] || 'Y'}
                  currentXBins={xBins}
                  currentYBins={yBins}
                  onApply={applyRebin}
                  onClose={() => setShowRebin(false)}
                />
              )}
              {active && (
                <CellToolbar
                  value={grid[active[0]]?.[active[1]] ?? 0}
                  onStep={(d) => setCell(active[0], active[1], +(grid[active[0]][active[1]] + d).toFixed(2))}
                  onClear={() => setActive(null)}
                  xLabel={xLabels[0]}
                  yLabel={yLabels[0]}
                  xBin={xBins[active[1]]}
                  yBin={yBins[active[0]]}
                  row={active[0]} col={active[1]}
                  units={activeTable.field.units}
                />
              )}
              <div className="actions stickyActions">
                <button onClick={applyTable} disabled={busy || !dirty}
                  className={dirty ? '' : 'muted'}>{'💾 Send ke ECU'}</button>
                <button className="warn" onClick={burn} disabled={busy}>🔥 Burn {activeTable.page}</button>
              </div>
              {dirty && <div className="dirtyNote">Ada perubahan belum dikirim — Send ke ECU dulu, lalu Burn.</div>}
            </>
          ) : (
            <div className="welcome">
              <div className="wIcon">🔌</div>
              <h2>{state === 'connected' ? 'Pilih tabel untuk mulai' : 'Selamat datang di LibreTune Mobile'}</h2>
              {state === 'connected' ? (
                <p className="dim">Semua tabel &amp; kurva dari INI aktif tersedia di menu kiri. Pilih satu untuk tuning.</p>
              ) : (
                <>
                  <p className="dim">Hubungkan ke ESP32-mu untuk mulai tuning — atau coba <b>Demo</b> tanpa hardware.</p>
                  <div className="wActions">
                    <button className="btnPrimary" onClick={onConnect}>Connect ke ESP32</button>
                    <button className="btnGhost" onClick={startDemo}>▶ Coba Demo</button>
                  </div>
                </>
              )}
            </div>
          )}

          {channelNames.length > 0 && realtime && (
            <div className="channels">
              <h3>Realtime Channels</h3>
              <div className="channelGrid">
                {channelNames.slice(0, 36).map((c) => {
                  const raw = realtime[c];
                  const num = typeof raw === 'number' && isFinite(raw) ? raw : NaN;
                  const d = isFinite(num) ? displayChannel(c, num, unitPref) : null;
                  return (
                    <div className="chan" key={c}>
                      <span className="k">{c}{d?.unit ? ` [${d.unit}]` : ''}</span>
                      <span className="v">{d ? num2str(d.v) : formatVal(raw)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Status bar — LibreTune bottom chrome (live values + dirty state) */}
      <div className="statusbar">
        <span className="sbItem sbLive"><span className="pulse" />{state === 'connected' ? 'LIVE' : state || 'idle'}</span>
        <span className="sbItem">RPM {num2str(rt('rpm'))}</span>
        <span className="sbItem">MAP {num2str(rt('map'))} {
          displayChannel('map', 1, unitPref).unit || 'kPa'}</span>
        <span className="sbItem">AFR {num2str(rt('afr'))}</span>
        <span className="sbItem">CLT {num2str(rt('coolant'))}</span>
        {dirty && <span className="sbItem" style={{ color: 'var(--warning, #d29922)' }}>⚠ unsaved</span>}
        <span className="sbRight sbItem">libretune-mobile</span>
      </div>

      {showAutotune && hub && (
        <AutoTunePanel
          hub={hub}
          getRealtime={() => (realtimeRef.current || {}) as any}
          onError={(m) => setError(m)}
          onClose={() => setShowAutotune(false)}
        />
      )}

      {showDatalog && hub && (
        <DatalogPanel
          channels={channelNames}
          getRealtime={() => (realtimeRef.current || {}) as any}
          onError={(m) => setError(m)}
          onClose={() => setShowDatalog(false)}
        />
      )}

      {showHistory && hub && (
        <TuneHistoryPanel
          hub={hub}
          autoCommit={autoCommit}
          setAutoCommit={setAutoCommit}
          onError={(m) => setError(m)}
          onClose={() => setShowHistory(false)}
        />
      )}

      {showSettings && hub && (
        <SettingsPanel
          hub={hub}
          dialogName={settingsDialog}
          onError={(m) => setError(m)}
          onClose={() => setShowSettings(false)}
        />
      )}

      {curve && (
        <CurveEditorMobile
          curve={curve}
          xBins={curveData.x}
          yBins={curveData.y}
          unitPref={unitPref}
          rt={realtime || {}}
          onWrite={writeCurve}
          onError={(m) => setError(m)}
          onClose={() => setCurve(null)}
        />
      )}

      {showIniManager && (
        <IniManager
          onClose={() => setShowIniManager(false)}
          onActivate={(slug) => {
            // Switch app to the newly selected INI (triggers re-parse).
            setActiveIni(slug);
            // refresh the stored version list in background
            void listInis().then((l) => setIniList(l.ecus)).catch(() => {});
          }}
          onError={(m) => setError(m)}
        />
      )}
    </div>
  );
}

// Sidebar category tree from INI [Menu] (mirrors LibreTune sidebar).
function MenuTree({ def, onOpenTable, onOpenSpecial, onOpenCurve, activeName, allTables }: {
  def: EcuDefinition | null;
  onOpenTable: (t: TableRef) => void;
  onOpenSpecial: (label: string, special: string) => void;
  onOpenCurve: (c: CurveRef) => void;
  activeName?: string;
  allTables: TableRef[];
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [q, setQ] = useState('');
  const tree = def?.menuTree || [];
  const nameLookup = new Map(allTables.map((t) => [t.field.name, t]));
  const curveByName = (ref: string): CurveRef | null => {
    if (!def) return null;
    // direct match by curve ID, or by the raw ref
    const direct = def.curveRefs.get(ref);
    const candidate = direct || [...def.curveRefs.values()].find((c) => c.name === ref || c.name.toLowerCase() === ref.toLowerCase());
    if (!candidate) return null;
    // Only surface curves whose Y array actually lives on an ECU page
    // (some reference curves use [PcVariables] — PC-computed, not readable).
    const y = def.allByName.get(candidate.yBinsField);
    return y && y.kind === 'array' ? candidate : null;
  };

  const toggle = (id: string) => setExpanded((s) => ({ ...s, [id]: !s[id] }));

  if (!tree.length && allTables.length) {
    // fallback: no [Menu] — flat list
    return (
      <ul>
        {allTables.map((t, i) => (
          <li key={i} className={activeName === t.field.name ? 'on' : ''}>
            <button onClick={() => onOpenTable(t)}>
              {t.field.name} <small>p{t.page} {t.field.shape?.join('x')}</small>
            </button>
          </li>
        ))}
      </ul>
    );
  }

  const go = (n: MenuNodeLike) => {
    if (n.type !== 'table' || !n.ref) return;
    const tbl = resolveMenuItem(n.ref, nameLookup, def?.tableDefs);
    if (tbl) onOpenTable(tbl);
  };
  const render = (nodes: MenuNodeLike[], depth: number): ReactNode[] =>
    nodes.map((n) => {
      if (n.type === 'separator') return <li key={n.id} className="sep" />;
      if (n.type === 'folder') {
        const open = !!expanded[n.id] || depth === 0;
        const kids = n.children || [];
        return (
          <li key={n.id} className={`folder${open ? ' open' : ''}`}>
            <button className="folderBtn" onClick={() => toggle(n.id)}>
              <span className="caret">{open ? '▾' : '▸'}</span>{n.label}
            </button>
            {open && kids.length > 0 && <ul>{render(kids, depth + 1)}</ul>}
          </li>
        );
      }
      const tbl = n.type === 'table' && n.ref ? resolveMenuItem(n.ref, nameLookup, def?.tableDefs) : null;
      const isSpecial = n.type === 'special' || !!n.special;
      // 1D curve from [CurveEditor]: ref names the curve Y array.
      const crv = !tbl && n.type !== 'special' ? curveByName(n?.ref || '') : null;
      // Settings-style dialog (e.g. engine_constants, triggerSettings): not a
      // table or curve, but a collection of scalar/bits constants. Can open
      // offline (INI defaults) — route it to the constants panel.
      const dialogRef = !tbl && !crv && !isSpecial && !!n.ref ? n.ref : null;
      // A menu item whose target dialog is basically an embedded curve editor
      // (primePW → priming_pw_curve, pwmFan → pwm_fan_curve): LibreTune
      // renders the curve inside the dialog — open the curve editor directly.
      const dlgCurve = dialogRef && def ? (() => {
        const cs = collectPanelCurves(dialogRef, def);
        return cs.length && !resolveDialogFields(dialogRef, def).length ? cs[0] : null;
      })() : null;
      const dlgCrv = dlgCurve ? curveByName(dlgCurve) : null;
      const canOpen = !!(tbl || crv || dialogRef);
      return (
        <li key={n.id} className={(tbl && activeName === tbl.field.name) || ((crv || dlgCrv) && activeName === (crv || dlgCrv)?.name) ? 'on' : ''}>
          {isSpecial ? (
            <button onClick={() => onOpenSpecial(n.label, n.special || '')}
              title={'built-in: ' + (n.special || '')}>
              {n.label}
              <small className="dim">⚙</small>
            </button>
          ) : (
            <button
              disabled={!canOpen}
              title={tbl ? '' : ((crv || dlgCrv) ? 'curve editor' : (dialogRef ? 'settings dialog (constants)' : 'dialog/panel (belum di-buka di mobile)'))}
              onClick={() => { if (tbl) onOpenTable(tbl); else if (crv) onOpenCurve(crv); else if (dlgCrv) onOpenCurve(dlgCrv); else if (dialogRef) onOpenSpecial(n.label, 'dialog:' + dialogRef); }}>
              {n.label}
              {tbl && <small>p{tbl.page} {tbl.field.shape?.join('x')}</small>}
              {(crv || dlgCrv) && <small className="dim">📈 curve</small>}
              {dialogRef && !tbl && !crv && !dlgCrv && <small className="dim">⚙</small>}
              {!canOpen && <small className="dim">·</small>}
            </button>
          )}
        </li>
      );
    });

  // filter by search
  let filtered = tree;
  if (q.trim()) {
    const ql = q.toLowerCase();
    const matchTree = (nodes: MenuNodeLike[]): MenuNodeLike[] =>
      nodes.map((n) => {
        if (n.label.toLowerCase().includes(ql)) return { ...n };
        if (n.children) {
          const c = matchTree(n.children);
          if (c.length) return { ...n, children: c };
        }
        return null;
      }).filter(Boolean) as MenuNodeLike[];
    filtered = matchTree(tree);
  }

  return (
    <div className="menuTree">
      <input className="treeSearch" placeholder="cari tabel…"
        value={q} onChange={(e) => setQ(e.target.value)} />
      <ul>{render(filtered, 0)}</ul>
      {!filtered.length && <div className="dim">Tidak ada item.</div>}
    </div>
  );
}

interface MenuNodeLike {
  id: string;
  label: string;
  type: 'folder' | 'table' | 'special' | 'separator' | 'dialog';
  ref?: string;
  special?: string;
  children?: MenuNodeLike[];
}

function resolveMenuItem(ref: string, lookup: Map<string, TableRef>, tableDefs?: Map<string, TableDef>): TableRef | null {
  if (lookup.has(ref)) return lookup.get(ref)!;
  // shared INI resolution: [TableEditor] map_name → zBins, aliases, suffix
  // stripping, case fallback.
  const resolved = resolveMenuRef(ref, lookup as Map<string, any>, tableDefs);
  return resolved ? lookup.get(resolved) ?? null : null;
}

// Convert a bin field's (possibly expression) unit into a readable axis unit.
// TunerStudio INIs often put `{bitStringValue(algorithmUnits, algorithm)}` in
// the axis units slot — an expression, not a literal. For those we show a
// familiar label derived from the bin's channel name so the table never shows
// raw `{...}` noise.
function axisUnitFor(name: string | undefined, units: string | undefined): string {
  const u = (units || '').trim();
  if (u && !u.startsWith('{')) return u;
  const n = (name || '').toLowerCase();
  if (/rpm/.test(n)) return 'RPM';
  if (/map/.test(n)) return 'kPa';
  if (/tps/.test(n)) return 'TPS %';
  if (/load/.test(n)) return 'Load';
  if (/inj|pw|duration/.test(n)) return 'ms';
  if (/adv|timing|deg/.test(n)) return '°';
  if (/duty/.test(n)) return '%';
  return '—';
}

function formatVal(v: any): string {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(1);
  if (typeof v === 'boolean') return v ? 'ON' : 'OFF';
  return String(v ?? '—');
}

function TableGrid({ grid, onCell, field, xLabels, yLabels, xUnits, yUnits, follow, lp, onSelect, xBins, yBins, active, sel, locked, onSelChange }: {
  grid: number[][];
  onCell: (r: number, c: number, v: number) => void;
  field: IniField;
  xLabels: string[];
  yLabels: string[];
  xUnits: string;
  yUnits: string;
  follow: boolean;
  lp: { r: number; c: number } | null;
  onSelect: (r: number, c: number) => void;
  xBins: number[];
  yBins: number[];
  active: [number, number] | null;
  sel: [number, number][] | null;
  locked: Record<string, boolean>;
  onSelChange: (s: [number, number][] | null) => void;
}) {
  if (!grid.length) return <div className="dim">Empty table (buka lewat modus nyata/demo)</div>;
  const cols = grid[0]?.length || 0;
  const rows = grid.length;
  // heat range from the grid itself
  let lo = Infinity, hi = -Infinity;
  for (const row of grid) for (const v of row) { if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } }
  if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
  if (lo === hi) hi = lo + 1;

  // drag/touch selection: track the drag anchor + current cell
  const selAnchor = useRef<[number, number] | null>(null);
  const rectOf = (r0: number, c0: number, r1: number, c1: number): [number, number][] =>
    [[Math.min(r0, r1), Math.min(c0, c1)], [Math.max(r0, r1), Math.max(c0, c1)]] as [number, number][];
  const normSel = (s: [number, number][] | null): [number, number][] | null => {
    if (!s || s.length < 2) return s;
    return rectOf(s[0][0], s[0][1], s[1][0], s[1][1]);
  };
  const inSel = (r: number, c: number) => {
    if (!sel) return false;
    if (sel.length === 1) return sel[0][0] === r && sel[0][1] === c;
    return r >= sel[0][0] && r <= sel[1][0] && c >= sel[0][1] && c <= sel[1][1];
  };
  const cellAt = (r: number, c: number) => {
    const key = `${r},${c}`;
    const isActive = active && active[0] === r && active[1] === c;
    const isSel = inSel(r, c);
    const isLocked = !!locked[key];
    return (
      <td key={c}
        className={`cell${isActive ? ' active' : ''}${isSel ? ' sel' : ''}${isLocked ? ' locked' : ''}`}
        style={{ background: valueHeat(grid[r][c], lo, hi) || 'transparent', touchAction: 'none' }}
        onPointerDown={(e) => {
          e.preventDefault();
          onSelect(r, c);
          selAnchor.current = [r, c];
          onSelChange([[r, c], [r, c]]);
        }}
        onPointerEnter={() => {
          if (selAnchor.current) {
            const [r0, c0] = selAnchor.current;
            onSelChange(rectOf(r0, c0, r, c));
          }
        }}
        onClick={() => onSelect(r, c)}>
        {num2str(grid[r][c])}
      </td>
    );
  };

  return (
    <div className="tableWrap" onPointerUp={() => { selAnchor.current = null; onSelChange(normSel(sel)); }}
      style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
      onPointerCancel={() => { selAnchor.current = null; }}>
      <table className="tbl">
        <thead>
          {/* Leftmost column carries the whole Y axis: one merged cell that runs
              the full height of the table, Y written vertically down it. X is
              a single label row spanning all data columns above the grid. */}
          <tr className="axisRow">
            <th rowSpan={grid.length + 2} className="corner axisTag yAxisCol">
              <span className="axYVert">
                <span className="axName">{yLabels[0] || 'Y'}</span>
                {yUnits ? <span className="axUnit">{yUnits}</span> : null}
              </span>
            </th>
            <th colSpan={cols} className="axisTag">
              <span className="axName">{xLabels[0] || 'X'}</span>
              {xUnits ? <span className="axUnit">{xUnits}</span> : null}
            </th>
          </tr>
          <tr>
            <th className="corner">Y\\X</th>
            {Array.from({ length: cols }).map((_, c) => (
              <th key={c} className={lp && lp.c === c ? 'live' : ''}>
                {xBins[c] !== undefined ? num2str(xBins[c]) : c + 1}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grid.map((row, r) => (
            <tr key={r}>
              <th className={'lead' + (lp && lp.r === r ? ' live' : '')}>
                {yBins[r] !== undefined ? num2str(yBins[r]) : r + 1}
              </th>
              {row.map((_, c) => cellAt(r, c))}
            </tr>
          ))}
        </tbody>
      </table>
      {follow && lp && (
        <div className="axisHint">
          <span className="live">Live {xLabels[0] ? `@${xLabels[0]}` : ''}={xBins[lp.c] ?? '?'}
            , {yLabels[0] ? `@${yLabels[0]}` : ''}={yBins[lp.r] ?? '?'} → sel ({lp.c},{lp.r})</span>
        </div>
      )}
      <div className="axisHint">
        <span>Ketuk sel untuk edit. Seret untuk blok. Warna = nilai (biru rendah → merah tinggi).</span>
      </div>
    </div>
  );
}

// Floating mobile stepper toolbar for the active cell (no popup dialog).
function CellToolbar({ value, onStep, onClear, xLabel, yLabel, xBin, yBin, row, col, units }: {  value: number;
  onStep: (d: number) => void;
  onClear: () => void;
  xLabel: string;
  yLabel: string;
  xBin?: number;
  yBin?: number;
  row: number;
  col: number;
  units: string;
}) {
  return (
    <div className="cellToolbar">
      <div className="ctHead">
        <span className="ctPos">sel ({row + 1},{col + 1})</span>
        <span className="ctVal">{num2str(value)} {units}</span>
        <button className="ghost ctClose" onClick={onClear} aria-label="tutup">✕</button>
      </div>
      <div className="ctAxis">
        {xLabel && <span>{xLabel}: {xBin !== undefined ? num2str(xBin) : '-'}</span>}
        {yLabel && <span>{yLabel}: {yBin !== undefined ? num2str(yBin) : '-'}</span>}
      </div>
      <div className="stepper">
        <button onClick={() => onStep(-1)}>−1</button>
        <button onClick={() => onStep(-0.5)}>−.5</button>
        <button onClick={() => onStep(0.5)}>+.5</button>
        <button onClick={() => onStep(1)}>+1</button>
      </div>
    </div>
  );
}

// Table operations toolbar — port of LibreTune's table editor operations.
// Each op targets the current selection (or active cell when nothing selected).
function TableOpsBar({ active, disabled, onSetEqual, onAddOffset, onScale, onBulkStep, onInterpolate, onSmooth, onLock, onClearSel, onRebin, onUndo, onRedo, onCopy, onPaste, canUndo, canRedo, hasClip, lockedCount, hasUnsaved }: {
  active: boolean;
  disabled: boolean;
  hasUnsaved: boolean;
  onSetEqual: (v: number) => void;
  onAddOffset: (v: number) => void;
  onScale: (v: number) => void;
  onBulkStep: (step: number) => void;
  onInterpolate: () => void;
  onSmooth: (v: number) => void;
  onLock: () => void;
  onClearSel: () => void;
  onRebin: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onCopy: () => void;
  onPaste: () => void;
  canUndo: boolean;
  canRedo: boolean;
  hasClip: boolean;
  lockedCount: number;
}) {
  const [eq, setEq] = useState('1');
  const [off, setOff] = useState('1');
  const [fac, setFac] = useState('1');
  const [smo, setSmo] = useState('1');
  const [bulk, setBulk] = useState('1');
  const off_disabled = disabled || !active;
  return (
    <div className="opsBar">
      <span className="opHelp">Ops (untuk sel aktif / blok terpilih):</span>
      <span className="opGroup">
        <button className="opBtn" disabled={!canUndo} onClick={onUndo} title="Undo">↶</button>
        <button className="opBtn" disabled={!canRedo} onClick={onRedo} title="Redo">↷</button>
        <button className="opBtn" disabled={!active} onClick={onCopy} title="Copy selection">⧉ Copy</button>
        <button className="opBtn" disabled={!active || !hasClip} onClick={onPaste} title="Paste at active cell">📋 Paste</button>
      </span>
      {/* Bulk raise/lower the whole selected block at once. */}
      <span className="opGroup bulk">
        <span className="opHelp">Naik / Turun blok</span>
        <input type="number" value={bulk} onChange={(e) => setBulk(e.target.value)} disabled={off_disabled}
          step="any" aria-label="step per block" />
        <button className="opBtn raise" disabled={off_disabled} onClick={() => onBulkStep(+(bulk || '1'))}
          title={`Naikkan semua sel terpilih +${bulk}`}>▲ +</button>
        <button className="opBtn lower" disabled={off_disabled} onClick={() => onBulkStep(-(+(bulk || '1')))}
          title={`Turunkan semua sel terpilih −${bulk}`}>▼ −</button>
      </span>
      <span className="opGroup">
        <span className="opHelp">Set</span>
        <input type="number" value={eq} onChange={(e) => setEq(e.target.value)} disabled={off_disabled} aria-label="set equal value" />
        <button className="opBtn" disabled={off_disabled} onClick={() => onSetEqual(+(eq || '0'))}>⚖ =</button>
      </span>
      <span className="opGroup">
        <span className="opHelp">+/−</span>
        <input type="number" value={off} onChange={(e) => setOff(e.target.value)} disabled={off_disabled} aria-label="offset" />
        <button className="opBtn" disabled={off_disabled} onClick={() => onAddOffset(+(off || '0'))}>±</button>
      </span>
      <span className="opGroup">
        <span className="opHelp">Scale</span>
        <input type="number" value={fac} onChange={(e) => setFac(e.target.value)} disabled={off_disabled} aria-label="scale factor" />
        <button className="opBtn" disabled={off_disabled} onClick={() => onScale(+(fac || '1'))}>×</button>
      </span>
      <span className="opGroup">
        <span className="opHelp">Smooth</span>
        <input type="number" value={smo} min={0.1} step={0.1} onChange={(e) => setSmo(e.target.value)} disabled={off_disabled} aria-label="smooth factor" />
        <button className="opBtn" disabled={off_disabled} onClick={() => onSmooth(+(smo || '1'))}>S</button>
      </span>
      <button className="opBtn" disabled={off_disabled} onClick={onInterpolate} title="Interpolate (bilinear)">⎍ Interp</button>
      <button className="opBtn" disabled={off_disabled} onClick={onRebin} title="Re-bin table axes">⇄ Rebin</button>
      <button className="opBtn" disabled={!active && lockedCount === 0} onClick={onLock} title="Lock/unlock selected cells">
        {lockedCount ? `🔓 Unlock (${lockedCount})` : active ? '🔒 Lock' : '🔒 Lock'}
      </button>
      <button className="opBtn" disabled={!active && lockedCount === 0} onClick={onClearSel}>✕ Sel</button>
      {hasUnsaved && <span className="opHelp" style={{ color: 'var(--warning, #d29922)' }}>⚠ belum dikirim</span>}
    </div>
  );
}

// Mobile inline re-bin sheet (port of LibreTune RebinDialog: edit X/Y bins,
// linear-generate, add/remove, interpolate-Z toggle, original-size preview).
function RebinSheet({ xAxisName, yAxisName, currentXBins, currentYBins, onApply, onClose }: {
  xAxisName: string;
  yAxisName: string;
  currentXBins: number[];
  currentYBins: number[];
  onApply: (x: number[], y: number[], interpolate: boolean) => void;
  onClose: () => void;
}) {
  const [xb, setXb] = useState<number[]>(() => [...currentXBins]);
  const [yb, setYb] = useState<number[]>(() => [...currentYBins]);
  const [interp, setInterp] = useState(true);

  const setBin = (arr: number[], set: (n: number[]) => void, i: number, v: string) => {
    const n = parseFloat(v);
    if (!isNaN(n)) {
      const c = [...arr];
      c[i] = n;
      set(c);
    }
  };
  const addBin = (arr: number[], set: (n: number[]) => void) => {
    const last = arr[arr.length - 1] || 0;
    const step = arr.length > 1 ? arr[arr.length - 1] - arr[arr.length - 2] : 100;
    set([...arr, +(last + step).toFixed(2)]);
  };
  const linear = (arr: number[], set: (n: number[]) => void) => {
    const min = Math.min(...arr), max = Math.max(...arr);
    const step = (max - min) / (arr.length - 1 || 1);
    set(arr.map((_, i) => +(min + step * i).toFixed(2)));
  };
  const apply = () => {
    onApply([...xb].sort((a, b) => a - b), [...yb].sort((a, b) => a - b), interp);
  };

  return (
    <div className="rebinSheet">
      <h4>Re-bin Table ({currentXBins.length}×{currentYBins.length} → {xb.length}×{yb.length})</h4>
      <div className="rebinRow">
        <span className="dim">{xAxisName} bins:</span>
        {xb.map((v, i) => (
          <input key={`x${i}`} type="number" step="any" value={v}
            style={{ width: 70 }} onChange={(e) => setBin(xb, setXb, i, e.target.value)} />
        ))}
      </div>
      <div className="rebinRow">
        <span className="dim">{yAxisName} bins:</span>
        {yb.map((v, i) => (
          <input key={`y${i}`} type="number" step="any" value={v}
            style={{ width: 70 }} onChange={(e) => setBin(yb, setYb, i, e.target.value)} />
        ))}
      </div>
      <div className="rebinRow">
        <label className="chk"><input type="checkbox" checked={interp} onChange={(e) => setInterp(e.target.checked)} /> Interpolate Z (recommended)</label>
        <button className="opBtn" onClick={() => { addBin(xb, setXb); }}>+X</button>
        <button className="opBtn" onClick={() => { setXb(xb.slice(0, -1)); }}>−X</button>
        <button className="opBtn" onClick={() => { addBin(yb, setYb); }}>+Y</button>
        <button className="opBtn" onClick={() => { setYb(yb.slice(0, -1)); }}>−Y</button>
        <button className="opBtn" onClick={() => { linear(xb, setXb); }}>X⇄</button>
        <button className="opBtn" onClick={() => { linear(yb, setYb); }}>Y⇄</button>
      </div>
      <div className="rebinRow">
        <button className="opBtn" style={{ background: 'var(--success, #238636)', color: 'var(--text-inverse, #0a0e14)' }}
          onClick={apply} disabled={xb.length < 2 || yb.length < 2}>Apply Re-bin</button>
        <button className="opBtn" onClick={onClose}>Cancel</button>
        <button className="opBtn" onClick={() => { setXb([...currentXBins]); setYb([...currentYBins]); }}>Reset</button>
      </div>
    </div>
  );
}
