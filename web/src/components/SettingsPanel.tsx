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

function domask(field: IniField, raw: number): number {
  const from = field.bitFrom ?? 0, to = field.bitTo ?? from;
  const width = to - from + 1;
  const mask = (((1 << width) - 1) << from) >>> 0;
  return (raw & mask) >>> from;
}
function poke(field: IniField, raw: number, val: number): number {
  const from = field.bitFrom ?? 0, to = field.bitTo ?? from;
  const width = to - from + 1;
  const mask = (((1 << width) - 1) << from) >>> 0;
  return (raw & ~mask) | ((val << from) & mask);
}

export default function SettingsPanel({ hub, onError, onClose }: Props) {
  const [fields, setFields] = useState<IniField[]>([]);
  const [vals, setVals] = useState<Record<string, number>>({});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');

  // Load the full constant list once.
  useEffect(() => {
    const f = hub.listConstants();
    setFields(f);
    (async () => {
      const v: Record<string, number> = {};
      for (const field of f) {
        try {
          let raw = await hub.readConstant(field.page, field.offset, field.type, 1, 0);
          raw = raw >>> 0;
          const val = field.kind === 'bits' ? domask(field, raw) : raw * field.scale + field.translate;
          v[field.name] = val;
        } catch { /* skip unreadable */ }
      }
      setVals(v);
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
      for (const f of fields) {
        const v = vals[f.name];
        if (v === undefined) continue;
        // For bits we must read-modify-write (pack into the existing raw byte).
        if (f.kind === 'bits') {
          const raw = (await hub.readConstant(f.page, f.offset, f.type, 1, 0)) >>> 0;
          await hub.writeConstant(f.page, f.offset, f.type, 1, 0, poke(f, raw, v | 0));
        } else {
          await hub.writeConstant(f.page, f.offset, f.type, f.scale, f.translate, v);
        }
      }
      setDirty(false);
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
