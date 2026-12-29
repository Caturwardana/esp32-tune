// CurveEditorMobile — port of LibreTune's CurveEditor for the mobile/touch
// web app. Edits an INI [CurveEditor] 1D curve: interactive SVG polyline
// (tap to select a point, drag to move it vertically), a paired X/Y table,
// selection with batch ops (set equal / nudge / scale / interpolate / smooth),
// undo/redo, and a live cursor on the matching realtime channel. Writes go to
// ECU RAM via onWrite — Burn stays a separate explicit step.

import { useEffect, useMemo, useRef, useState } from 'react';
import { displayChannel, type UnitPref } from '../lib/units';
import type { CurveRef } from '../lib/iniUtils';

interface Props {
  curve: CurveRef;
  xBins: number[];
  yBins: number[];
  unitPref: UnitPref;
  rt: Record<string, number | boolean | number[] | string>;
  onWrite: (xBins: number[], yBins: number[]) => Promise<void>;
  onError: (m: string) => void;
  onClose: () => void;
}

interface Snapshot { x: number[]; y: number[]; }

function num(r: Record<string, number | boolean | number[] | string>, k: string): number {
  const v = r[k];
  return typeof v === "number" && isFinite(v) ? v : 0;
}

const W = 340;
const H = 200;
const PAD = { top: 18, right: 14, bottom: 30, left: 48 };

function niceStep(min: number, max: number, target = 5): number {
  const span = Math.abs(max - min);
  if (!isFinite(span) || span === 0) return 1;
  const rough = span / Math.max(1, target);
  const pow10 = Math.pow(10, Math.floor(Math.log10(rough)));
  const frac = rough / pow10;
  const nf = frac >= 5 ? 5 : frac >= 2 ? 2 : 1;
  return nf * pow10;
}

export default function CurveEditorMobile({
  curve, xBins: initX, yBins: initY, unitPref, rt, onWrite, onError, onClose,
}: Props) {
  const [x, setX] = useState<number[]>(() => [...initX]);
  const [y, setY] = useState<number[]>(() => [...initY]);
  const [sel, setSel] = useState<number[]>([]);
  const [dragging, setDragging] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  // undo/redo stack
  const [hist, setHist] = useState<Snapshot[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const snapRef = useRef<Snapshot>({ x, y });
  snapRef.current = { x, y };

  const pushHist = () => {
    setHist((h) => [...h.slice(0, histIdx + 1), snapRef.current]);
    setHistIdx((i) => i + 1);
  };
  const canUndo = histIdx >= 0;
  const canRedo = histIdx < hist.length - 1;

  // ---- axis bounds from INI (autorange when degenerate) ----
  const [xMin, xMax] = curve.xAxis;
  const [yMinRaw, yMaxRaw, yDiv] = curve.yAxis;
  const xStep = niceStep(xMin, xMax);
  const yStep = niceStep(yMinRaw, yMaxRaw);
  const yMin = yMinRaw, yMax = yMaxRaw;

  const sx = (v: number) => PAD.left + ((v - xMin) / (xMax - xMin || 1)) * (W - PAD.left - PAD.right);
  const sy = (v: number) => H - PAD.bottom - ((v - yMin) / (yMax - yMin || 1)) * (H - PAD.top - PAD.bottom);
  const yFromScreen = (py: number) => {
    const t = (H - PAD.bottom - py) / (H - PAD.top - PAD.bottom);
    return yMin + t * (yMax - yMin);
  };

  const pts = useMemo(() => x.map((xv, i) => `${sx(xv)},${sy(y[i] ?? 0)}`).join(' '), [x, y]);

  const clampY = (v: number) => Math.max(yMin, Math.min(yMax, v));

  // tap/click on the chart selects the nearest point by X and lets a drag move it
  const onChartDown = (e: React.PointerEvent) => {
    if (!svgRef.current || !x.length) return;
    const rect = svgRef.current.getBoundingClientRect();
    const cx = ((e.clientX - rect.left) / rect.width) * W;
    const cy = ((e.clientY - rect.top) / rect.height) * H;
    if (cx < PAD.left || cx > W - PAD.right || cy < PAD.top || cy > H - PAD.bottom) return;
    let nearest = 0, best = Infinity;
    x.forEach((xv, i) => {
      const d = Math.abs(sx(xv) - cx);
      if (d < best) { best = d; nearest = i; }
    });
    pushHist();
    setSel([nearest]);
    setDragging(nearest);
    const nv = clampY(yFromScreen(cy));
    setY((prev) => prev.map((v, i) => (i === nearest ? nv : v)));
    setDirty(true);
  };

  // window-level drag continuation
  useEffect(() => {
    if (dragging === null) return;
    const move = (e: PointerEvent) => {
      if (!svgRef.current || dragging === null) return;
      const rect = svgRef.current.getBoundingClientRect();
      const cy = ((e.clientY - rect.top) / rect.height) * H;
      const nv = clampY(yFromScreen(cy));
      setY((prev) => prev.map((v, i) => (i === dragging ? nv : v)));
      setDirty(true);
    };
    const up = () => { setDragging(null); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  }, [dragging, yMin, yMax]);

  // selection ops (same units/parity as the table editor toolbar)
  const applySel = (fn: (v: number, i: number) => number) => {
    if (!sel.length) return;
    pushHist();
    setY((prev) => prev.map((v, i) => (sel.includes(i) ? clampY(Math.round(fn(v, i) * 100) / 100) : v)));
    setDirty(true);
  };
  const setEqual = () => {
    const v = y[sel[0]];
    applySel(() => v);
  };
  const nudge = (d: number) => {
    const step = (yMax - yMin) / 100 || 1;
    applySel((v) => v + d * step);
  };
  const scale = () => {
    applySel((v) => v * 1.1);
  };
  const interpolate = () => {
    if (sel.length < 2) return;
    const a = sel[0], b = sel[sel.length - 1];
    applySel((_, i) => y[a] + ((i - a) / (b - a || 1)) * (y[b] - y[a]));
  };
  const smooth = () => {
    if (sel.length < 3) return;
    const a = sel[0], b = sel[sel.length - 1];
    const next = [...y];
    for (let i = a + 1; i < b; i++) next[i] = (next[i - 1] + 2 * next[i] + next[i + 1]) / 4;
    pushHist();
    setY(next.map((v) => clampY(Math.round(v * 100) / 100)));
    setDirty(true);
  };

  const undo = () => {
    if (!canUndo) return;
    const s = hist[histIdx];
    setHistIdx((i) => i - 1);
    setX([...s.x]); setY([...s.y]);
  };
  const redo = () => {
    if (!canRedo) return;
    const s = hist[histIdx + 1];
    setHistIdx((i) => i + 1);
    setX([...s.x]); setY([...s.y]);
  };

  const save = async () => {
    setBusy(true);
    try { await onWrite(x, y); setDirty(false); onError(''); }
    catch (e) { onError('write curve failed: ' + String((e as Error).message || e)); }
    finally { setBusy(false); }
  };

  const chan = curve.xChannel ? num(rt, curve.xChannel) : undefined;
  const live = useMemo(() => {
    if (chan === undefined || !x.length) return null;
    // interpolate y at the live x
    let yv = y[0] ?? 0;
    for (let i = 0; i < x.length - 1; i++) {
      const x0 = x[i], x1 = x[i + 1];
      if (chan >= x0 && chan <= x1) {
        const t = (chan - x0) / (x1 - x0 || 1);
        yv = y[i] + t * (y[i + 1] - y[i]);
        break;
      }
    }
    return { X: chan, Y: yv };
  }, [chan, x, y]);

  const digits = 1;

function XGrid({ xMin, xMax, step, sx, W, PAD }: {
  xMin: number; xMax: number; step: number; sx: (v: number) => number; W: number;
  PAD: { top: number; right: number; bottom: number; left: number };
}) {
  const ticks = [];
  for (let v = xMin; v <= xMax + step / 2; v += step) {
    ticks.push(
      <text key={v} x={sx(v)} y={H - PAD.bottom + 14} textAnchor="middle" fill="var(--text-muted, #8b949e)" fontSize="9">
        {Math.round(v * 10) / 10}
      </text>
    );
  }
  return <g>{ticks}</g>;
}

function YGrid({ yMin, yMax, step, sy, PAD }: {
  yMin: number; yMax: number; step: number; sy: (v: number) => number;
  PAD: { top: number; right: number; bottom: number; left: number };
}) {
  const lines = [];
  for (let v = yMin; v <= yMax + step / 2; v += step) {
    lines.push(
      <g key={v}>
        <line x1={PAD.left} y1={sy(v)} x2={W - PAD.right} y2={sy(v)} stroke="var(--border-subtle, #30363d)" strokeWidth="1" />
        <text x={PAD.left - 5} y={sy(v) + 3} textAnchor="end" fill="var(--text-muted, #8b949e)" fontSize="9">
          {Math.round(v * 10) / 10}
        </text>
      </g>
    );
  }
  return <g>{lines}</g>;
}

  return (
    <div className="curveEditor">
      <div className="ceHead">
        <h3>📈 {curve.title} <small className="dim">{curve.name}</small></h3>
        <button className="ghost" onClick={onClose}>✕</button>
      </div>
      <div className="ceSub">
        <span>{curve.columnLabel[0] || "X"}: {displayChannel((curve.xChannel || "").toLowerCase(), 0, unitPref).unit || curve.columnLabel[0] || "bin"}</span>
        <span> • </span>
        <span>{curve.columnLabel[1] || "Y"} bins: {y.length} titik</span>
        {dirty && <span className="warn">⚠ belum dikirim</span>}
      </div>

      <svg
        ref={svgRef}
        width={W} height={H}
        viewBox={`0 0 ${W} ${H}`}
        className="ceSvg"
        style={{ touchAction: "none", cursor: dragging !== null ? "ns-resize" : "crosshair" }}
        onPointerDown={onChartDown}
      >
        <rect x={PAD.left} y={PAD.top} width={W - PAD.left - PAD.right} height={H - PAD.top - PAD.bottom}
          fill="var(--bg-elevated, #161b22)" stroke="var(--border-default, #484f58)" strokeWidth="1" />
        <YGrid yMin={yMin} yMax={yMax} step={yStep} sy={sy} PAD={PAD} />
        <XGrid xMin={xMin} xMax={xMax} step={xStep} sx={sx} W={W} PAD={PAD} />
        <polyline points={pts} fill="none" stroke="var(--accent, #58a6ff)" strokeWidth="2" />
        {x.map((xv, i) => (
          <circle
            key={i}
            cx={sx(xv)} cy={sy(y[i] ?? 0)} r={sel.includes(i) ? 7 : 4.5}
            fill={sel.includes(i) ? "var(--warning, #d29922)" : "var(--accent, #58a6ff)"}
            stroke="var(--bg-surface, #0d1117)" strokeWidth="1.5"
            onPointerDown={(e) => {
              e.stopPropagation();
              pushHist();
              setSel([i]);
              setDragging(i);
            }}
          />
        ))}
        {live && (
          <g>
            <line x1={sx(live.X)} y1={PAD.top} x2={sx(live.X)} y2={H - PAD.bottom}
              stroke="var(--danger, #ff6a5e)" strokeWidth="1" strokeDasharray="4,3" />
            <circle cx={sx(live.X)} cy={sy(live.Y)} r="4" fill="var(--danger, #ff6a5e)" stroke="#fff" strokeWidth="1.5" />
          </g>
        )}
        <text x={W / 2} y={H - 4} textAnchor="middle" fill="var(--text-muted, #8b949e)" fontSize="9">
          {curve.columnLabel[0] || "X"}
        </text>
      </svg>

      <div className="ceToolbar">
        <button className="opBtn" disabled={!canUndo} onClick={undo} title="Undo">↶</button>
        <button className="opBtn" disabled={!canRedo} onClick={redo} title="Redo">↷</button>
        <button className="opBtn" disabled={!sel.length} onClick={setEqual} title="Set Equal (=)">=</button>
        <button className="opBtn" disabled={!sel.length} onClick={() => nudge(-1)} title="Decrease (<)">−</button>
        <button className="opBtn" disabled={!sel.length} onClick={() => nudge(1)} title="Increase (>)">+</button>
        <button className="opBtn" disabled={!sel.length} onClick={scale} title="Scale (*)">×</button>
        <button className="opBtn" disabled={sel.length < 2} onClick={interpolate} title="Interpolate (/)">⎍</button>
        <button className="opBtn" disabled={sel.length < 3} onClick={smooth} title="Smooth (s)">≈</button>
        <button className="opBtn" onClick={() => setSel([])} disabled={!sel.length} title="Clear selection">✕</button>
        <button className="opBtn sendBtn" disabled={busy || !dirty} onClick={save}>
          {busy ? "…" : "💾 Send"}
        </button>
      </div>

      <div className="ceTable">
        <table className="tbl">
          <thead>
            <tr>
              <th>{curve.columnLabel[0] || "X"}</th>
              <th>{curve.columnLabel[1] || "Y"}</th>
            </tr>
          </thead>
          <tbody>
            {x.map((xv, i) => (
              <tr key={i} className={sel.includes(i) ? "ceSel" : ""}>
                <td style={{ color: "var(--text-secondary, #9ca6b0)" }}>{xv.toFixed(digits)}</td>
                <td
                  style={{ background: valueHeat(y[i] ?? 0, yMin, yMax), cursor: "pointer" }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setSel([i]);
                    pushHist();
                    setDragging(i);
                  }}
                >
                  {(y[i] ?? 0).toFixed(digits)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="ceTip dim">
        {sel.length
          ? `${sel.length} titik dipilih — drag point, atau pakai tombol ops di atas`
          : "Ketuk chart atau baris untuk memilih titik, seret vertikal untuk merubah."}
      </div>
      {curve.xChannel && (
        <div className="ceLive dim">
          live {curve.xChannel}: {live ? `${Math.round(live.X * 10) / 10} → ${Math.round(live.Y * 100) / 100}` : "—"}
        </div>
      )}
    </div>
  );
}

// Blue→red heatmapping (value in [lo,hi]).
function valueHeat(v: number, lo: number, hi: number): string {
  if (!isFinite(lo) || !isFinite(hi) || lo === hi) return "transparent";
  const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
  const r = Math.round(37 + t * 201);
  const g = Math.round(120 - t * 96);
  const b = Math.round(236 - t * 145);
  return `rgb(${r},${g},${b})`;
}
