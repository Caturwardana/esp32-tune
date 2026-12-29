import { useEffect, useRef, useState } from 'react';
import { TuneHub, TableRef, RealtimeValues } from './lib/hub';
import { EcuDefinition, IniField } from './lib/iniUtils';
import AnalogGauge from './components/AnalogGauge';
import AutoTunePanel from './components/AutoTunePanel';
import DatalogPanel from './components/DatalogPanel';
import './App.css';

// WebSocket URL: same host as page, port 8765 (the ESP32 bridge).
const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:8765`;

interface Props {
  iniUrl?: string;
}

export default function App({ iniUrl = '/speeduino.ini' }: Props) {
  const hubRef = useRef<TuneHub | null>(null);
  const [hub, setHub] = useState<TuneHub | null>(null);
  const [state, setState] = useState('');
  const [realtime, setRealtime] = useState<RealtimeValues | null>(null);
  const [def, setDef] = useState<EcuDefinition | null>(null);
  const [tables, setTables] = useState<TableRef[]>([]);
  const [channelNames, setChannelNames] = useState<string[]>([]);
  const [activeTable, setActiveTable] = useState<TableRef | null>(null);
  const [grid, setGrid] = useState<number[][]>([]);
  const [xLabels, setXLabels] = useState<string[]>([]);
  const [yLabels, setYLabels] = useState<string[]>([]);
  const [iniStatus, setIniStatus] = useState('not loaded');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);
  const [showAutotune, setShowAutotune] = useState(false);
  const [showDatalog, setShowDatalog] = useState(false);
  const realtimeRef = useRef<RealtimeValues | null>(null);

  useEffect(() => {
    const h = new TuneHub({ wsUrl: WS_URL, defaultIniUrl: iniUrl });
    hubRef.current = h;
    setHub(h);
    h.onState = (s) => setState(s);
    h.onRealtime = (r) => { setRealtime(r); realtimeRef.current = r; setTick((t) => t + 1); };
    h.onError = (m) => setError(m);
    h.loadIni(iniUrl)
      .then((d) => {
        setDef(d);
        setIniStatus(`loaded: ${d.signature || d.nPages + ' pages'} | ${d.nPages} pages`);
        setTables(h.listTables());
        setChannelNames(d.ochFields.map((f) => f.name).slice(0, 60));
      })
      .catch((e) => setIniStatus('error loading INI: ' + String(e)));
    return () => h.disconnect();
  }, [iniUrl]);

  const onConnect = async () => {
    setError('');
    try { await hub!.connect(); } catch (e) { setError(String((e as Error).message || e)); }
  };

  // Open a table: read grid + resolve axis labels from the same page's bins.
  const openTable = async (t: TableRef) => {
    setActiveTable(t);
    setBusy(true);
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
      const better: string[] = [];
      for (const f of oneD) {
        const n = f.shape?.[0] || 0;
        if (n === rows || n === cols) better.push(f.name);
      }
      // Put the RPM-like bin in X, load-like in Y (best effort by name).
      const rpmLike = better.find((n) => /rpm|rpmbin|bins/i.test(n));
      const loadLike = better.find((n) => /load|map|tps|bins/i.test(n) && n !== rpmLike);
      setXLabels([...(rpmLike ? [rpmLike] : []), ...better.filter((n) => n !== rpmLike && n !== loadLike)]);
      setYLabels(loadLike ? [loadLike] : []);
    } catch (e) {
      setError('read table failed: ' + String(e));
    } finally {
      setBusy(false);
    }
  };

  const setCell = (r: number, c: number, value: number) => {
    if (!grid) return;
    setGrid(grid.map((row, ri) => (ri === r ? row.map((v, ci) => (ci === c ? value : v)) : row)));
  };

  const applyTable = async () => {
    if (!activeTable) return;
    setBusy(true);
    try { await hub!.writeTableGrid(activeTable, grid); setError(''); }
    catch (e) { setError('write failed: ' + String(e)); }
    finally { setBusy(false); }
  };

  const burn = async () => {
    if (!activeTable) return;
    if (!confirm('Burn page ' + activeTable.page + '? This modifies ECU flash.')) return;
    setBusy(true);
    try { await hub!.burnPage(activeTable.page); setError(''); }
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
        <h1>⚡ LibreTune Mobile</h1>
        <span className={state === 'connected' ? 'chip ok' : 'chip'}>{state || 'idle'}</span>
        <span className="ini">{iniStatus}</span>
      </header>

      <div className="toolbar">
        <button disabled={state === 'connected'} onClick={onConnect}>🔌 Connect</button>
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
          </>
        )}
        {error && <span className="error">{error}</span>}
      </div>

      {/* Dashboard — always visible when connected */}
      {state === 'connected' && (
        <div className="dashboard">
          <AnalogGauge label="RPM" value={rt('rpm')} min={0} max={8500} unit="rpm"
            color="#ff6a5e" redline={7000} size={150} big digits={0} />
          <AnalogGauge label="MAP" value={rt('map')} min={0} max={250} unit={def?.allByName.get('map')?.units || 'kPa'}
            color="#58a6ff" size={110} digits={0} />
          <AnalogGauge label="COOL" value={rt('coolant')} min={-40} max={160} unit="°C"
            color="#3fb950" warningHigh={110} size={110} digits={0} />
          <AnalogGauge label="IAT" value={rt('iat')} min={-40} max={160} unit="°C"
            color="#d29922" size={110} digits={0} />
          <AnalogGauge label="AFR" value={rt('afr')} min={8} max={20} unit="AFR"
            color="#bc8cff" warningLow={11} warningHigh={16} size={110} digits={2} />
        </div>
      )}

      <div className="main">
        <aside className="list">
          <h3>Tabel &amp; Curve ({tables.length})</h3>
          <ul>
            {tables.map((t, i) => (
              <li key={i} className={activeTable === t ? 'on' : ''}>
                <button onClick={() => openTable(t)}>
                  {t.field.name} <small>p{t.page} {t.field.shape?.join('x')}</small>
                </button>
              </li>
            ))}
            {tables.length === 0 && <li className="dim">Belum ada tabel.</li>}
          </ul>
        </aside>

        <section className="content">
          {activeTable ? (
            <>
              <h2>
                {activeTable.field.name}
                <span className="units">{activeTable.field.units}</span>
              </h2>
              {busy && <div className="busy">Reading…</div>}
              <TableGrid grid={grid} onCell={setCell}
                xLabels={xLabels} yLabels={yLabels} field={activeTable.field} />
              <div className="actions">
                <button onClick={applyTable} disabled={busy}>💾 Send to ECU (RAM)</button>
                <button className="warn" onClick={burn} disabled={busy}>🔥 Burn {activeTable.page}</button>
              </div>
            </>
          ) : (
            <div className="placeholder">
              {state === 'connected'
                ? 'Pilih tabel di kiri untuk mulai tuning.'
                : 'Hubungkan ke ESP32 untuk mulai. Dashboard realtime otomatis tampil saat Connected.'}
            </div>
          )}

          {channelNames.length > 0 && realtime && (
            <div className="channels">
              <h3>Realtime Channels</h3>
              <div className="channelGrid">
                {channelNames.slice(0, 36).map((c) => (
                  <div className="chan" key={c}>
                    <span className="k">{c}</span>
                    <span className="v">{formatVal(realtime[c])}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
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
    </div>
  );
}

function formatVal(v: any): string {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(1);
  if (typeof v === 'boolean') return v ? 'ON' : 'OFF';
  return String(v ?? '—');
}

function TableGrid({ grid, onCell, field, xLabels, yLabels }: {
  grid: number[][];
  onCell: (r: number, c: number, v: number) => void;
  field: IniField;
  xLabels: string[];
  yLabels: string[];
}) {
  if (!grid.length) return <div className="dim">Empty table</div>;
  const cols = grid[0]?.length || 0;
  const rows = grid.length;
  return (
    <div className="tableWrap">
      <table className="tbl">
        <thead>
          <tr>
            <th>{yLabels[0] || 'Y'}</th>
            {Array.from({ length: cols }).map((_, c) => (
              <th key={c}>{c + 1}{(xLabels[0] ? '' : '')}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grid.map((row, r) => (
            <tr key={r}>
              <th>{r + 1}</th>
              {row.map((v, c) => (
                <td key={c}><CellInput value={v} onChange={(nv) => onCell(r, c, nv)} /></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="axisHint">
        {xLabels.length > 0 && <span>X: {xLabels.join(', ')} · jumlah {cols}</span>}
        {yLabels.length > 0 && <span>Y: {yLabels.join(', ')} · jumlah {rows}</span>}
      </div>
    </div>
  );
}

function CellInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <input
      type="number"
      step="0.1"
      value={Number.isInteger(value) ? value : Number(value.toFixed(2))}
      onChange={(e) => onChange(parseFloat(e.target.value) || 0)}
    />
  );
}
