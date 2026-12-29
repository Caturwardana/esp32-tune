// SettingsPanel — browser-side dialog editor (port of LibreTune's
// DialogRenderer for a single [UserDefined] dialog's scalar/bits fields).
// Edits go to ECU RAM only; Burn is a separate step (matches the rest of the
// app's safe workflow).
//
// Each settings menu item opens the dialog that INI names for it, so the
// panel shows ONLY that dialog's own fields (menu → dialog → panels → fields),
// exactly like LibreTune. Works offline: values are read from the INI
// [ConstantsExtensions] factory defaults and edits are staged until a
// connection exists.

import { useEffect, useMemo, useState } from 'react';
import { TunableHub } from '../lib/hub';
import type { IniField } from '../lib/iniUtils';

interface Props {
  hub: TunableHub;
  /** INI [UserDefined] dialog name this panel edits (e.g. "engine_constants"). */
  dialogName: string;
  onError: (m: string) => void;
  onClose: () => void;
}

export default function SettingsPanel({ hub, dialogName, onError, onClose }: Props) {
  const [fields, setFields] = useState<IniField[]>([]);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [vals, setVals] = useState<Record<string, number>>({});
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');

  // Resolve the dialog's own field set (with human labels) and read their
  // current values — offline-capable via INI defaults.
  useEffect(() => {
    const named = hub.resolveDialogFields(dialogName);
    if (!named.length) {
      setFields([]);
      setVals({});
      return;
    }
    const names = named.map((x) => x.name);
    setLabels(Object.fromEntries(named.map((x) => [x.name, x.label])));
    const byName = hub.def?.allByName;
    const f = names
      .map((n) => byName?.get(n))
      .filter((x): x is IniField => !!x);
    setFields(f);
    (async () => {
      try {
        const v = await hub.readConstantState(names);
        setVals(v);
      } catch {
        // leave blank; user can still type values (they'll be staged)
      }
    })();
  }, [hub, dialogName]);

  const dialog = hub.def?.dialogs.get(dialogName);
  const isHelpTopic = !dialog && /^help/i.test(dialogName);
  const title = dialog?.title || (isHelpTopic ? 'Help' : dialogName) || 'Settings';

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
      const names = fields.map((f) => f.name);
      const wrote = await hub.writeConstantState(vals, names);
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

  const list = useMemo(
    () => fields.filter((f) => !q.trim() || f.name.toLowerCase().includes(q.toLowerCase()) || (labels[f.name] || '').toLowerCase().includes(q.toLowerCase())),
    [fields, q, labels],
  );
  const burnOnly = () => onError('Burn settings page(s) not exposed yet — pakai Send lalu tombol Burn tabel di halaman.');

  const noFieldNote = () => {
    if (isHelpTopic) {
      return <span>Dokumentasi Speeduino tersedia di <i>wiki.speeduino.com</i>. Buka di browser.</span>;
    }
    if (dialog?.components?.length) {
      // A dialog with only labels/notes (e.g. stm32cmd command buttons) —
      // represented as a note instead of a native action the browser cannot run.
      const notes = dialog.components
        .filter((c) => c.type === 'Label' && c.text)
        .map((c) => c.text!);
      if (notes.length) {
        return (
          <span>
            {notes.map((t) => <div key={t}>• {t}</div>)}
            <em> (aksi native — tidak dijalankan di browser/HP)</em>
          </span>
        );
      }
      return 'Dialog berisi hanya panel/kontrol yang belum di-port di browser.';
    }
    return 'Tidak ada field untuk dialog ini.';
  };

  return (
    <div className="settingsPanel">
      <div className="spHead">
        <h2>⚙ {title} <span className="units">{fields.length} fields</span></h2>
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
      {dialog?.topicHelp && (
        <div className="spHelp dim">ℹ {dialog.topicHelp}</div>
      )}
      <div className="spGrid">
        {list.map((f) => (
          <label key={f.name} className={`spField${f.isPcVariable ? ' ro' : ''}`}>
            <span className="spName" title={`${f.type} @${f.offset} · page ${f.page} · ${f.kind}${f.isPcVariable ? ' · PC' : ''}`}>
              {labels[f.name] || f.name} <small>{f.units}</small>
            </span>
            {f.kind === 'bits' ? (
              <select value={num(f.name, f)} disabled={f.isPcVariable}
                onChange={(e) => set(f.name, +e.target.value)}>
                {(f.bitLabels?.length ? f.bitLabels : ['0', '1']).map((lab, i) => (
                  <option key={i} value={i}>{lab}</option>
                ))}
              </select>
            ) : (
              <input type="number" step="any" value={num(f.name, f)}
                disabled={f.isPcVariable}
                onChange={(e) => set(f.name, +e.target.value)}
                min={f.lo} max={f.hi} />
            )}
          </label>
        ))}
      </div>
      {!list.length && (
        <div className="dim" style={{ marginTop: 8 }}>{noFieldNote()}</div>
      )}
      <div className="actions stickyActions spActions">
        <button onClick={saveAll} disabled={busy || !dirty}>💾 Send ke ECU {dirty ? '' : '(bersih)'}</button>
        <button className="warn" onClick={burnOnly} disabled={busy}>🔥 Burn</button>
      </div>
    </div>
  );
}
