// AutoTunePanel — browser-side VE auto-tuning (LibreTune-style algorithm).
// Reads realtime (RPM / load / AFR / CLT), attributes samples to the nearest
// cell, computes recommended = current * (AFR / targetAFR), applies to ECU RAM
// with authority clamping + min-change, and shows a cell heat-map.

import { useEffect, useRef, useState } from 'react';
import { TunableHub, TableRef } from '../lib/hub';
import { AutoTuner, DEFAULT_AUTOTUNE, nearestBinIndex, cellKey } from '../lib/autotune';

interface Props {
  hub: TunableHub;
  onRealtime?: (cb: (v: Record<string, number | boolean | number[] | string>) => void) => void;
  // The hub exposes realtime via subscription; we poll via hub's own timer.
  getRealtime: () => Record<string, number | boolean | number[] | string>;
  onError: (m: string) => void;
  onClose: () => void;
}

export default function AutoTunePanel({ hub, getRealtime, onError, onClose }: Props) {
  const [veTable, setVeTable] = useState<TableRef | null>(null);
  const [veCandidates, setVeCandidates] = useState<TableRef[]>([]);
  const [running, setRunning] = useState(false);
  const [grid, setGrid] = useState<number[][]>([]);
  const [heat, setHeat] = useState<Record<string, { rec: number; hits: number; target: number; cur: number }>>({});
  const [targetAfr, setTargetAfr] = useState(14.7);
  const [baseWeight, setBaseWeight] = useState(DEFAULT_AUTOTUNE.baseWeight);
  const [minChange, setMinChange] = useState(DEFAULT_AUTOTUNE.minChange);
  const [cltMin, setCltMin] = useState(DEFAULT_AUTOTUNE.cltMin);
  const [cltMax, setCltMax] = useState(DEFAULT_AUTOTUNE.cltMax);
  const [mag, setMag] = useState(50);   // apply authority %
  const [delayMode, setDelayMode] = useState<'fixed' | 'flow' | 'curve' | 'off'>(DEFAULT_AUTOTUNE.delayMode);
  const [delayMs, setDelayMs] = useState(DEFAULT_AUTOTUNE.delayMs);
  const [delayFloorMs, setDelayFloorMs] = useState(DEFAULT_AUTOTUNE.delayFloorMs);
  const [strictMatch, setStrictMatch] = useState(DEFAULT_AUTOTUNE.strictDelayMatch);
  const [lockedCells, setLockedCells] = useState<Record<string, boolean>>({});
  const [status, setStatus] = useState('');
  const [liveCell, setLiveCell] = useState<string | null>(null);

  const tunerRef = useRef<AutoTuner | null>(null);
  const gridRef = useRef<number[][]>([]);
  const axesRef = useRef<{ x: number[]; y: number[]; loadCh: string }>({ x: [], y: [], loadCh: 'fuelLoad' });
  const ctxRef = useRef<any>(null);
  const timerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const startTimeRef = useRef(0);

  // discover VE tables + build context
  useEffect(() => {
    const cands: TableRef[] = [];
    for (const t of hub.listTables()) {
      if (/ve|fuel/i.test(t.field.name) && t.field.shape?.length === 2) cands.push(t);
    }
    if (!cands.length) cands.push(...hub.listTables().filter((t) => t.field.shape?.length === 2));
    setVeCandidates(cands);
    if (cands.length) selectTable(cands[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub]);

  const selectTable = async (t: TableRef) => {
    setVeTable(t);
    setStatus('building context…');
    try {
      const ctx = await hub.buildAutotuneContext(t.field.name);
      ctxRef.current = ctx;
      gridRef.current = ctx.veGrid.map((r: number[]) => [...r]);
      axesRef.current = { x: ctx.xBins, y: ctx.yBins, loadCh: ctx.loadChannel };
      setGrid(ctx.veGrid);
      if (ctx.targetAfrFromTable) {
        const midAfr = ctx.afrGrid?.[Math.floor(ctx.afrGrid.length / 2)]?.[Math.floor(ctx.afrGrid[0].length / 2)];
        if (midAfr && midAfr > 9 && midAfr < 20) setTargetAfr(midAfr);
      }
      tunerRef.current = new AutoTuner({
        targetAfr, baseWeight, minChange, cltMin, cltMax,
        delayMode, delayMs, delayFloorMs, strictDelayMatch: strictMatch,
      });
      tunerRef.current.reset();
      setLockedCells({});
      setStatus(`VE: ${t.field.name} pada page ${t.page} (${ctx.xBins.length}×${ctx.yBins.length}) siap`);
    } catch (e) {
      onError('autotune context: ' + String(e));
      setStatus('gagal ambil context');
    }
  };

  const startAutotune = () => {
    if (!tunerRef.current) return;
    const t = tunerRef.current;
    t.settings.targetAfr = targetAfr;
    t.settings.baseWeight = baseWeight;
    t.settings.minChange = minChange;
    t.settings.cltMin = cltMin;
    t.settings.cltMax = cltMax;
    t.settings.applyAuthorityMax = mag / 100;
    t.settings.delayMode = delayMode;
    t.settings.delayMs = delayMs;
    t.settings.delayFloorMs = delayFloorMs;
    t.settings.strictDelayMatch = strictMatch;
    t.reset();
    // restore locked cells from UI state
    for (const k of Object.keys(lockedCells)) {
      const [y, x] = k.split(',').map((v) => parseInt(v, 10));
      t.lockCell(y, x, true);
    }
    setHeat({});
    setRunning(true);
    startTimeRef.current = performance.now();
    setStatus('running — ingin data mesin stabil (idle/cruise)');

    const tick = async () => {
      if (!running) return;
      const rt = getRealtime();
      const rpm = (rt['rpm'] as number) || 0;
      const loadCh = axesRef.current.loadCh;
      const load = (rt[loadCh] as number) || 0;
      const afr = (rt['afr'] as number) || 0;
      const coolant = (rt['coolant'] ?? rt['iat'] ?? rt['clt'] ?? 0) as number;
      const fuelCut = tunerRef.current!.settings.useFuelCutChannel
        ? !!(rt[tunerRef.current!.settings.useFuelCutChannel])
        : false;
      // target afr: from table if grid present else fixed
      let target = targetAfr;
      const ctx = ctxRef.current;
      if (ctx?.afrGrid) {
        const x = nearestBinIndex(axesRef.current.x, rpm);
        const y = nearestBinIndex(axesRef.current.y, load);
        if (x < (ctx.afrGrid[0]?.length || 0) && y < ctx.afrGrid.length) {
          const t2 = ctx.afrGrid[y][x];
          if (t2 > 9 && t2 < 20) target = t2;
        }
      }
      const nowMs = Math.round(performance.now() - startTimeRef.current);
      const rec = tunerRef.current!.sample(
        gridRef.current, axesRef.current.x, axesRef.current.y,
        rpm, load, afr, target, coolant, fuelCut, nowMs,
      );
      if (rec) {
        setLiveCell(cellKey(rec.y, rec.x));
        const k = cellKey(rec.y, rec.x);
        const hp: Record<string, any> = { ...heatRef.current };
        hp[k] = {
          rec: rec.recommendedValue,
          hits: rec.hitCount,
          target: rec.targetAfr,
          cur: rec.currentValue,
        };
        setHeat(hp);
        heatRef.current = hp;
        // don't auto-apply into a locked cell (the tuner already guards, but belt & braces)
        if (mag > 0 && !lockedCells[k]) {
          gridRef.current = tunerRef.current!.apply(rec, gridRef.current);
          setGrid(gridRef.current.map((r: number[]) => [...r]));
        }
      }
    };

    // Immediately update settings into tuner each poll
    const loop = async () => {
      if (busyRef.current) return;
      busyRef.current = true;
      try { await tick(); } catch (e) { onError('autotune: ' + String(e)); }
      busyRef.current = false;
    };

    timerRef.current = window.setInterval(() => { if (running) void loop(); }, 800) as unknown as number;
  };

  // mirror heat into a ref for the interval closure
  const heatRef = useRef<Record<string, any>>({});

  const stopAutotune = () => {
    setRunning(false);
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    setStatus('stopped');
  };

  const applyNow = async () => {
    const ctx = ctxRef.current;
    if (!ctx || !tunerRef.current) { onError('no context'); return; }
    try {
      await hub.writeTableGrid(ctx.veRef, gridRef.current);
      setStatus('table dikirim ke ECU RAM ✓ (burn untuk simpan)');
    } catch (e) { onError('write: ' + String(e)); }
  };

  useEffect(() => () => { if (timerRef.current) clearInterval(timerRef.current); }, []);

  const toggleLock = (r: number, c: number) => {
    const k = cellKey(r, c);
    const next = { ...lockedCells, [k]: !lockedCells[k] };
    setLockedCells(next);
    // reflect into the tuner so running sessions honour it immediately
    if (tunerRef.current) tunerRef.current.lockCell(r, c, next[k]);
  };

  const clearLocks = () => {
    setLockedCells({});
    if (tunerRef.current) {
      for (const k of Object.keys(lockedCells)) {
        const [y, x] = k.split(',').map((v) => parseInt(v, 10));
        tunerRef.current.lockCell(y, x, false);
      }
    }
  };

  const rowsN = grid.length;
  const colsN = grid[0]?.length || 0;

  return (
    <div className="atPanel">
      <div className="atHead">
        <h2>🔥 AutoTune <span className="dim">{veTable?.field.name ?? '—'}</span></h2>
        <button className="ghost" onClick={onClose}>✕</button>
      </div>

      <div className="atConfig">
        <label>VE Table
          <select value={veTable?.field.name || ''} onChange={(e) => {
            const t = veCandidates.find((c) => c.field.name === e.target.value);
            if (t) selectTable(t);
          }}>
            {veCandidates.map((c) => <option key={c.field.name} value={c.field.name}>{c.field.name}</option>)}
          </select>
        </label>
        <label>Target AFR
          <input type="number" step="0.1" value={targetAfr} onChange={(e) => setTargetAfr(parseFloat(e.target.value) || 14.7)} />
        </label>
        <label>Delay mode
          <select value={delayMode} onChange={(e) => setDelayMode(e.target.value as any)}>
            <option value="curve">RPM curve</option>
            <option value="fixed">Fixed</option>
            <option value="flow">Flow-scaled</option>
            <option value="off">Off</option>
          </select>
        </label>
        {delayMode === 'fixed' && (
          <label>Delay (ms) <input type="number" step="10" min={0} value={delayMs} onChange={(e) => setDelayMs(parseFloat(e.target.value) || 0)} /></label>
        )}
        {delayMode === 'flow' && (
          <>
            <label>Anchor @idle (ms) <input type="number" step="50" min={0} value={delayMs} onChange={(e) => setDelayMs(parseFloat(e.target.value) || 0)} /></label>
            <label>Floor (ms) <input type="number" step="20" min={0} value={delayFloorMs} onChange={(e) => setDelayFloorMs(parseFloat(e.target.value) || 0)} /></label>
          </>
        )}
        <label className="chk">Strict match
          <input type="checkbox" checked={strictMatch} onChange={(e) => setStrictMatch(e.target.checked)} />
        </label>
        <label>Base Weight <input type="number" step="1" value={baseWeight} min={1} onChange={(e) => setBaseWeight(parseFloat(e.target.value) || 1)} /></label>
        <label>Min Change <input type="number" step="0.1" value={minChange} min={0.1} onChange={(e) => setMinChange(parseFloat(e.target.value) || 0.1)} /></label>
        <label>CLT min <input type="number" value={cltMin} onChange={(e) => setCltMin(parseFloat(e.target.value) || 0)} /></label>
        <label>CLT max <input type="number" value={cltMax} onChange={(e) => setCltMax(parseFloat(e.target.value) || 0)} /></label>
        <label>Apply authority %
          <input type="number" step="5" value={mag} min={0} max={100} onChange={(e) => setMag(parseFloat(e.target.value) || 0)} />
        </label>
        <div className="atActions">
          {!running
            ? <button className="ok" onClick={startAutotune}>▶ Start</button>
            : <button className="warn" onClick={stopAutotune}>■ Stop</button>}
          <button onClick={applyNow} disabled={!grid.length}>💾 Send to ECU</button>
          <button className="ghost" onClick={clearLocks} disabled={!Object.keys(lockedCells).length}>🔓 Unlock all</button>
        </div>
      </div>

      <div className="atStatus">
        {liveCell && <span className="live">sel <b>{liveCell}</b> aktif</span>}
        {Object.keys(lockedCells).length > 0 && <span className="lockedInfo">🔒 {Object.keys(lockedCells).length} sel dikunci</span>}
        {status}
      </div>

      <div className="atGrid">
        {grid.length === 0 && <div className="dim">Loading table…</div>}
        {grid.map((row, r) => (
          <div className="atRow" key={r}>
            <span className="atY">{(axesRef.current.y[r] ?? r).toFixed(0)}</span>
            {row.map((v, c) => {
              const k = cellKey(r, c);
              const locked = !!lockedCells[k];
              const h = heat[k];
              const diff = h ? ((h.rec ?? v) - v) : 0;
              // heat: how different from current
              const ratio = h ? Math.max(-1, Math.min(1, diff / (v || 1))) : 0;
              const bg = locked
                ? '#2a2e36'
                : (h
                    ? `rgba(${ratio >= 0 ? 82 : 248}, ${ratio >= 0 ? 153 : 81}, ${ratio >= 0 ? 80 : 73}, ${Math.abs(ratio)})`
                    : '#1c2128');
              const recVal = h ? (h.rec ?? v) : null;
              const live = liveCell === k;
              return (
                <div key={c}
                  className={`atCell${locked ? ' locked' : ''}${live ? ' live' : ''}`}
                  style={{ background: bg }}
                  onClick={() => toggleLock(r, c)}
                  title={`${locked ? '🔒 ' : ''}${v.toFixed(1)} → ${recVal !== null ? recVal.toFixed(1) : v.toFixed(1)} (hits ${h?.hits ?? 0})${locked ? ' LOCKED' : ''}`}>
                  {v.toFixed(0)}
                  {locked && <span className="atLock">🔒</span>}
                  {recVal !== null && h && !locked && Math.abs(recVal - v) > 0.001 && (
                    <span className="atSub">→{recVal.toFixed(0)}</span>
                  )}
                </div>
              );
            })}
          </div>
        ))}
        {grid.length > 0 && <div className="atAxis">← {axesRef.current.x.map((x) => x.toFixed(0)).join(' ')} (RPM)</div>}
      </div>

      <div className="atFoot">
        Ketuk sel untuk kunci/🔒 buka kunci (sel terkunci tak akan diubah). <b>Send to ECU</b> menulis ke RAM; burn via editor tabel untuk simpan.
      </div>
    </div>
  );
}
