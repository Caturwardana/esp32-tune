// DatalogPanel — record realtime channels to a session log + live sparks.
// Mirrors LibreTune's DataLogger (LIVE_TAIL ring buffer + full session + CSV).

import { useEffect, useRef, useState } from 'react';
import { DataLogger } from '../lib/datalog';

interface Props {
  channels: string[];            // all available realtime channel names
  getRealtime: () => Record<string, number | boolean | number[] | string>;
  onError: (m: string) => void;
  onClose: () => void;
}

export default function DatalogPanel({ channels, getRealtime, onError, onClose }: Props) {
  const [selected, setSelected] = useState<string[]>(['rpm', 'map', 'afr', 'coolant', 'iat'].filter((c) => channels.includes(c)));
  const [recording, setRecording] = useState(false);
  const [points, setPoints] = useState<{ t: number; values: number[] }[]>([]);
  const [rows, setRows] = useState(0);
  const [status, setStatus] = useState('');

  const loggerRef = useRef<DataLogger | null>(null);
  const timerRef = useRef<number | null>(null);
  const selRef = useRef<string[]>(selected);

  // keep a ref of selected for the interval closure
  useEffect(() => { selRef.current = selected; }, [selected]);

  const toggleChannel = (name: string) => {
    setSelected((s) => (s.includes(name) ? s.filter((n) => n !== name) : [...s, name]));
  };

  const startLog = () => {
    if (!selected.length) { onError('pilih minimal 1 channel dulu'); return; }
    const logger = new DataLogger(selected);
    loggerRef.current = logger;
    logger.start();
    setRecording(true);
    setPoints([]);
    setRows(0);
    setStatus('recording…');

    const tick = () => {
      const rt = getRealtime();
      const vals = selRef.current.map((n) => {
        const v = rt[n];
        return typeof v === 'number' ? v : NaN;
      });
      logger.push(vals);
      // live tail for graph
      setPoints(logger.tail.map((e) => ({ t: e.tMs, values: e.values })));
      setRows(logger.size);
    };

    timerRef.current = window.setInterval(tick, 500) as unknown as number;
  };

  const stopLog = () => {
    setRecording(false);
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    const res = loggerRef.current?.stop();
    setStatus(`stopped — ${res?.rowsWritten ?? 0} rows` +
      (res && res.malformed > 0 ? ` (${res.malformed} malformed dropped)` : ''));
  };

  const exportCsv = () => {
    const logger = loggerRef.current;
    if (!logger || logger.size === 0) { onError('belum ada data'); return; }
    const csv = logger.toCsv();
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `datalog-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    setStatus(`export ${logger.size} rows ✓`);
  };

  useEffect(() => () => { if (timerRef.current) clearInterval(timerRef.current); }, []);

  return (
    <div className="dlPanel">
      <div className="dlHead">
        <h2>📈 Datalog</h2>
        <button className="ghost" onClick={onClose}>✕</button>
      </div>

      <div className="dlChannels">
        <span className="dlLabel">Channel:</span>
        {channels.slice(0, 20).map((c) => (
          <button key={c}
            className={`dlChip${selected.includes(c) ? ' on' : ''}`}
            onClick={() => toggleChannel(c)}>
            {c}
          </button>
        ))}
        {channels.length > 20 && <span className="dim">+{channels.length - 20} lainnya via daftar realtime di bawah</span>}
      </div>

      <div className="dlActions">
        {!recording
          ? <button className="ok" onClick={startLog}>● Record</button>
          : <button className="warn" onClick={stopLog}>■ Stop</button>}
        <button onClick={exportCsv} disabled={!rows}>⬇ CSV</button>
        <span className="dlStatus">{status || `${rows} rows`}</span>
      </div>

      <div className="dlGrid">
        {selected.length === 0 && <div className="dim">Pilih channel untuk mulai merekam.</div>}
        {selected.map((name, idx) => (
          <Sparkline key={name}
            label={name}
            data={points.map((p) => ({ t: p.t, v: p.values[idx] }))}
            height={70} />
        ))}
      </div>

      <div className="dlFoot">
        Rekam otomatis tiap 500 ms dari realtime. <b>⬇ CSV</b> menyimpan seluruh sesi.
      </div>
    </div>
  );
}

function Sparkline({ label, data, height }: {
  label: string;
  data: { t: number; v: number }[];
  height: number;
}) {
  const cvs = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = cvs.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 200;
    cv.width = w * dpr;
    cv.height = height * dpr;
    const ctx = cv.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, height);

    if (data.length < 2) {
      ctx.fillStyle = '#8b949e';
      ctx.font = '11px system-ui,sans-serif';
      ctx.fillText('…', 4, 14);
      return;
    }

    // scale
    let min = Infinity, max = -Infinity;
    for (const d of data) {
      if (isFinite(d.v)) { if (d.v < min) min = d.v; if (d.v > max) max = d.v; }
    }
    if (!isFinite(min) || !isFinite(max)) { min = 0; max = 1; }
    if (max === min) { max = min + 1; }

    // baseline: draw a zero/mid reference
    ctx.strokeStyle = '#2a3038';
    ctx.lineWidth = 1;
    const zeroY = height - ((0 - min) / (max - min)) * (height - 8) - 4;
    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    ctx.lineTo(w, zeroY);
    ctx.stroke();

    // area + line
    const t0 = data[0].t, t1 = data[data.length - 1].t;
    const span = Math.max(1, t1 - t0);
    const px = (t: number) => ((t - t0) / span) * (w - 8) + 4;
    const py = (v: number) => height - ((v - min) / (max - min)) * (height - 8) - 4;

    ctx.beginPath();
    data.forEach((d, i) => { if (isFinite(d.v)) (i === 0 ? ctx.moveTo(px(d.t), py(d.v)) : ctx.lineTo(px(d.t), py(d.v))); });
    ctx.strokeStyle = '#58a6ff';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // current value + label
    const last = data[data.length - 1];
    if (isFinite(last.v)) {
      ctx.fillStyle = '#cdd5df';
      ctx.font = 'bold 11px ui-monospace,monospace';
      ctx.fillText(String(Math.round(last.v * 100) / 100), 4, 12);
    }
    ctx.fillStyle = '#8b949e';
    ctx.font = '10px system-ui,sans-serif';
    ctx.fillText(label, w - ctx.measureText(label).width - 4, height - 2);
  }, [data, height, label]);

  return <canvas className="spark" ref={cvs} height={height} />;
}
