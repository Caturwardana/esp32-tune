// TuneHistoryPanel — web-side version history (mirrors LibreTune's
// TuneHistoryPanel + git integration, but backed by IndexedDB snapshots):
// timeline, per-commit diff, restore/checkout. Commit happens on manual commit
// or (optionally) after "Send/Burn" — see the button wired in the toolbar.

import { useEffect, useState } from 'react';
import { TunableHub } from '../lib/hub';
import { TuneHistory, type CommitInfo, type TuneSnapshot } from '../lib/versioning';

interface Props {
  hub: TunableHub;
  autoCommit: boolean;
  setAutoCommit: (b: boolean) => void;
  onError: (m: string) => void;
  onClose: () => void;
}

export default function TuneHistoryPanel({ hub, autoCommit, setAutoCommit, onError, onClose }: Props) {
  const [history] = useState(() => new TuneHistory());
  const [snapshots, setSnapshots] = useState<TuneSnapshot[]>([]);
  const [commits, setCommits] = useState<CommitInfo[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [diffId, setDiffId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);

  const refresh = async () => {
    const h = await history.history();
    setSnapshots(h.snapshots);
    setCommits(h.commits);
  };
  useEffect(() => { refresh().catch((e) => onError(String(e))); }, []);

  const commitNow = async () => {
    setBusy(true);
    try {
      const tune = await hub.exportTune();
      await history.commit({
        signature: tune.signature,
        message: msg.trim() || 'manual commit',
        branch: 'main',
        pages: tune.pages,
      });
      setMsg('');
      await refresh();
      onError('');
    } catch (e) { onError('commit failed: ' + String((e as Error).message || e)); }
    finally { setBusy(false); }
  };

  const restore = async (id: string) => {
    if (!confirm('Restore tune to this snapshot? This writes all pages to ECU RAM (restore perlu Burn).')) return;
    setRestoring(true);
    try {
      const snap = await history.get(id);
      if (!snap) throw new Error('snapshot not found');
      await hub.importTune({ pages: snap.pages });
      onError('Tune restored dari snapshot ✓ — RAM terisi, Burn untuk simpan.');
    } catch (e) { onError('restore failed: ' + String((e as Error).message || e)); }
    finally { setRestoring(false); }
  };

  const diffInfo = commits.find((c) => c.id === diffId);

  return (
    <div className="settingsPanel thPanel">
      <div className="spHead">
        <h2>🗂 Tune History <span className="units">{snapshots.length} commit (IndexedDB)</span></h2>
        <button className="ghost" onClick={onClose}>✕</button>
      </div>

      <div className="thCommit">
        <input className="treeSearch" placeholder="pesan commit (sisa: perubahan)"
          value={msg} onChange={(e) => setMsg(e.target.value)} />
        <button className="opBtn" style={{ background: 'var(--success, #238636)', color: 'var(--text-inverse, #0a0e14)' }}
          onClick={commitNow} disabled={busy}>Commit</button>
        <label className="chk">
          <input type="checkbox" checked={autoCommit} onChange={(e) => setAutoCommit(e.target.checked)} />
          auto-commit setelah Send ke ECU
        </label>
      </div>

      <div className="thList">
        {commits.map((c, i) => (
          <div key={c.id} className={`thItem${diffId === c.id ? ' on' : ''}`}>
            <div className="thRow">
              <span className="thBranch">{c.branch}</span>
              <button className="opBtn" onClick={() => setDiffId(diffId === c.id ? null : c.id)}>
                {i === 0 ? 'HEAD' : c.id}
              </button>
              <span className="thMsg">{c.message}</span>
              <span className="thDate">{new Date(c.date).toLocaleString()}</span>
            </div>
            <div className="thSub">
              {c.totalChanged === 0 ? 'no changes' : `${c.pageDiffs.length} page, ${c.totalChanged} byte berubah`}
              {i === 0 && <span className="dim"> (terbaru)</span>}
            </div>
            {diffId === c.id && diffInfo && (
              <div className="thDiff">
                {diffInfo.pageDiffs.map((d) => (
                  <div key={d.page} className="thDiffRow">
                    <span>page {d.page}</span>
                    <span>{d.changedBytes} byte</span>
                    <span>max ±{d.maxDelta}</span>
                    <span>range: {d.changedRanges.map(([s, e2]) => `${s}–${e2}`).join(', ')}</span>
                  </div>
                ))}
                {!diffInfo.pageDiffs.length && <span className="dim">tidak ada perubahan byte</span>}
                <button className="opBtn" onClick={() => restore(c.id)} disabled={restoring}>↺ Restore (checkout)</button>
              </div>
            )}
          </div>
        ))}
        {!commits.length && <div className="dim">Belum ada commit. Buat commit pertama untuk menyimpan snapshot tune ini.</div>}
      </div>
    </div>
  );
}
