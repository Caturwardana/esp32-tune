// SettingsPanel — browser-side constants/settings editor (port of LibreTune's
// DialogRenderer for scalar/bits fields). Edits go to ECU RAM only; Burn is a
// separate step (matches the rest of the app's safe workflow).
//
// Shows scalar fields as number inputs and bits fields as select/dropdown
// lists built from their bitLabels. The field list comes from `hub.listConstants()`
// — the same INI fields the desktop app renders in its dialogs.

import { useEffect, useState } from 'react';
import { TunableHub, TableRef } from '../lib/hub';
import type { IniField } from '../lib/iniUtils';

interface Props {
  hub: TunableHub;
  onError: (m: string) => void;
  onClose: () => void;
}

export default function SettingsPanel({ hub, onError, onClose }: Props) {
  const [fields, setFields] = useState<IniField[]>([]);
  const [vals, setVals] = useState<Record<string, number>>({});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');

  // Load the full constant list once. Uses hub.readConstantState which works
  // offline (falls back to INI [ConstantsExtensions] defaultValue) so the
  // settings can be opened and staged without an ECU connected.
  useEffect(() => {
    const f = hub.listConstants();
    setFields(f);
    (async () => {
      try {
        const v = await hub.readConstantState();
        setVals(v);
      } catch {
        // leave blank; user can still type values (they'll be staged)
      }
    })();
  }, [hub]);

  const clamp = (f: IniField, x: number): number => {
    if (f.kind === 'bits' && f.bitLabels?.length) return Math.max(0, Math.min(f.bitLabels.length - 1, Math.round(x)));
    const lo = f.lo || 0, hi = f.hi || Math.pow(2, (f.type.startsWith('U') ? 8 : 7));
    return Math.max(lo, Math.min(hi, x));
  };

  const set = (name: string, x: number) => {
    const f = fields.find((z) => z.name === name);
    if (!f) return;
    setVals((s) => ({ ...s, [name]: clamp(f, x) }));
    setDirty(true);
  };

  const num = (name: string, f: IniField): number => vals[name] ?? 0;

  const saveAll = async () => {
    setBusy(true);
    let err = '';
    try {
      const wrote = await hub.writeConstantState(vals);
      setDirty(false);
      onError(wrote
        ? 'Settings terkirim ke ECU (RAM) — Burn terpisah.'
        : 'Belum terhubung ke ECU — perubahan disimpan sebagai draft offline. Hubungkan + tekan Send lagi saat LIVE untuk mengirim.');
    } catch (e) {
      err = String((e as Error).message || e);
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  const list = fields.filter((f) => !q.trim() || f.name.toLowerCase().includes(q.toLowerCase()));
  const burnOnly = () => onError('Burn settings page(s) not exposed yet — pakai Send lalu tombol Burn tabel di halaman.');

  return (
    <div className="settingsPanel">
      <div className="spHead">
        <h2>⚙ Settings (constants) <span className="units">{fields.length} fields</span></h2>
        <button className="ghost" onClick={onClose}>✕</button>
      </div>
      <div className="spMode">
        {hub.isConnected() ? (
          <span className="chip ok">● LIVE — baca/tulis ke ECU RAM</span>
        ) : (
          <span className="warn">⍰ OFFLINE — nilai dari default INI; Send akan disimpan sebagai draft sampai terhubung</span>
        )}
      </div>
      <div className="spSearch">
        <input className="treeSearch" placeholder="cari pengaturan…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="spGrid">
        {list.map((f) => (
          <label key={f.name} className="spField">
            <span className="spName" title={`${f.type} @${f.offset} · page ${f.page} · ${f.kind}`}>
              {f.name} <small>{f.units}</small>
            </span>
            {f.kind === 'bits' ? (
              <select value={num(f.name, f)} onChange={(e) => set(f.name, +e.target.value)}>
                {(f.bitLabels?.length ? f.bitLabels : ['0', '1']).map((lab, i) => (
                  <option key={i} value={i}>{lab}</option>
                ))}
              </select>
            ) : (
              <input type="number" step="any" value={num(f.name, f)}
                onChange={(e) => set(f.name, +e.target.value)}
                min={f.lo} max={f.hi} />
            )}
          </label>
        ))}
      </div>
      {!list.length && <div className="dim" style={{ marginTop: 8 }}>Tidak ada field.</div>}
      <div className="actions stickyActions spActions">
        <button onClick={saveAll} disabled={busy || !dirty}>💾 Send ke ECU {dirty ? '' : '(bersih)'}</button>
        <button className="warn" onClick={burnOnly} disabled={busy}>🔥 Burn</button>
      </div>
    </div>
  );
}
