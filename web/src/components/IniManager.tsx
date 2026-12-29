// IniManager — modal to manage multiple INI files stored on the ESP32 flash.
// List, upload (file), import (raw URL), delete, and pick the active INI.
import { useEffect, useRef, useState } from 'react';
import {
  type IniList,
  listInis,
  uploadIni,
  importFromUrl,
  deleteIni,
  activateIni,
} from '../lib/iniStore';
import './IniManager.css';

interface Props {
  onClose: () => void;
  /** callback(activeSlug) when the user activates a different INI */
  onActivate: (slug: string) => void;
  onError: (m: string) => void;
}

export default function IniManager({ onClose, onActivate, onError }: Props) {
  const [list, setList] = useState<IniList>({ active: '', ecus: [] });
  const [busy, setBusy] = useState('');
  const [url, setUrl] = useState('');
  const [autoName, setAutoName] = useState(true);
  const [name, setName] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = async () => {
    try {
      setList(await listInis());
    } catch (e) {
      onError('list INI gagal: ' + String(e));
    }
  };
  useEffect(() => { void refresh(); }, []);

  const uploadFile = async (f: File | undefined) => {
    if (!f) return;
    setBusy('upload…');
    try {
      const text = await f.text();
      if (text.length < 100) throw new Error('file terlalu pendek (bukan INI?)');
      const slug = name || f.name;
      const ent = await uploadIni(slug, text);
      await refresh();
      onError('');
      // If nothing was active before, or the user picked this file to be active,
      // switch to it right away.
      if (!list.active || list.active === '') onActivate(ent.name);
      if (fileRef.current) fileRef.current.value = '';
      setName('');
    } catch (e) {
      onError('upload gagal: ' + String(e));
    } finally {
      setBusy('');
    }
  };

  const importUrl = async () => {
    if (!url.trim()) return;
    setBusy('import…');
    try {
      const ent = await importFromUrl(url.trim(), autoName ? undefined : name);
      await refresh();
      onError('');
      if (!list.active || list.active === '') onActivate(ent.name);
      setUrl('');
      setName('');
    } catch (e) {
      onError('import gagal: ' + String(e));
    } finally {
      setBusy('');
    }
  };

  const doDelete = async (slug: string) => {
    if (!confirm(`Hapus INI "${slug}" dari flash ESP32?`)) return;
    setBusy('hapus…');
    try {
      await deleteIni(slug);
      await refresh();
      onError('');
    } catch (e) {
      onError('hapus gagal: ' + String(e));
    } finally {
      setBusy('');
    }
  };

  const doActivate = async (slug: string) => {
    setBusy('aktifkan…');
    try {
      await activateIni(slug);
      await refresh();
      onActivate(slug);
    } catch (e) {
      onError('aktifkan gagal: ' + String(e));
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="imOverlay" onClick={onClose}>
      <div className="imModal" onClick={(e) => e.stopPropagation()}>
        <div className="imHead">
          <h2>🗄️ Versi INI di ESP32</h2>
          <button className="ghost" onClick={onClose}>✕</button>
        </div>

        <ul className="imList">
          {list.ecus.map((e) => (
            <li key={e.name} className={e.name === list.active ? 'active' : ''}>
              <span className="imName">
                {e.name}
                {e.name === list.active && <small className="chip ok">AKTIF</small>}
              </span>
              <span className="dim">{e.bytes ? (e.bytes / 1024).toFixed(1) + ' KB' : ''}</span>
              <span className="imActions">
                {e.name !== list.active && (
                  <button className="ghost" disabled={!!busy} onClick={() => doActivate(e.name)}>Aktifkan</button>
                )}
                <button className="ghost warn" disabled={!!busy} onClick={() => doDelete(e.name)}>🗑</button>
              </span>
            </li>
          ))}
          {!list.ecus.length && <li className="dim">Belum ada INI tersimpan.</li>}
        </ul>

        <div className="imUpload">
          <label className="btn-file">📁 Upload file .ini
            <input ref={fileRef} type="file" accept=".ini,text/plain" hidden
              onChange={(e) => void uploadFile(e.target.files?.[0])} />
          </label>
          <label className="btn-file">🌐 Import dari URL
            <input type="submit" hidden onClick={(e) => { e.preventDefault(); void importUrl(); }} />
          </label>
          {busy && <span className="chip">{busy}</span>}
        </div>

        <div className="imUrl">
          <input type="url" placeholder="https://raw.githubusercontent.com/.../rusefi.ini"
            value={url} onChange={(e) => setUrl(e.target.value)} />
          <button className="ghost" disabled={!url.trim() || !!busy} onClick={() => void importUrl()}>Import</button>
        </div>

        <div className="imNameRow">
          <label><input type="checkbox" checked={autoName}
            onChange={(e) => setAutoName(e.target.checked)} /> nama otomatis</label>
          <input type="text" placeholder="nama tersimpan (slug)" value={name}
            disabled={autoName} onChange={(e) => setName(e.target.value)} />
        </div>

        <p className="dim tiny">
          INI disimpan <b>terkompresi gzip</b> di flash ESP32. Upload/import dieksekusi di
          browser lalu dikirim; memakai jaringan HP. `speeduino` (bawaan) hanya bisa
          digantikan bila di-upload nama yang sama — file ter-seleksi jadi sumber
          `/speeduino.ini`.
        </p>
      </div>
    </div>
  );
}
