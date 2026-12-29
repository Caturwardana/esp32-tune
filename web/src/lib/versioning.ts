// versioning.ts — Web-side tune version history (a browser stand-in for the
// desktop Git integration). Snapshots of the tune pages live in IndexedDB;
// the UI (TuneHistoryPanel) gets a timeline of commits with per-page diffs and
// can restore/checkout any snapshot, mirroring LibreTune's project versioning.
// Data is purely additive and local; nothing is burned or written to the ECU
// by this module.

export interface TuneSnapshot {
  signature: string;
  date: string;                        // ISO
  message: string;
  pages: Record<number, number[]>;     // raw page bytes
  branch: string;
}

export interface PageDiff {
  page: number;
  changedBytes: number;
  maxDelta: number;
  changedRanges: [number, number][];   // byte ranges [start, end] inclusive
}

export interface CommitInfo {
  id: string;                          // hash of the snapshot
  date: string;
  message: string;
  branch: string;
  pageDiffs: PageDiff[];               // vs previous commit
  totalChanged: number;
}

const DB_NAME = 'libretune-tune-history';
const STORE = 'snapshots';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('date', 'date');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

function idbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const r = tx.objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result as T | undefined);
    r.onerror = () => reject(r.error);
  });
}

function idbPut<T>(db: IDBDatabase, value: T): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbAll<T>(db: IDBDatabase): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const r = tx.objectStore(STORE).getAll();
    r.onsuccess = () => resolve(r.result as T[]);
    r.onerror = () => reject(r.error);
  });
}

function idbDelete(db: IDBDatabase, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Deterministic short hash for a snapshot (FNV-1a over JSON). */
export function snapshotId(s: TuneSnapshot): string {
  let h = 0x811c9dc5;
  const str = s.date + s.message + s.branch + JSON.stringify(s.pages);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function diffBetween(a?: Record<number, number[]>, b?: Record<number, number[]>): PageDiff[] {
  const pages = new Set<number>();
  for (const k of Object.keys(a || {})) pages.add(+k);
  for (const k of Object.keys(b || {})) pages.add(+k);
  const out: PageDiff[] = [];
  for (const page of pages) {
    const pa = a?.[page] || [];
    const pb = b?.[page] || [];
    let changedBytes = 0;
    let maxDelta = 0;
    const ranges: [number, number][] = [];
    let runStart = -1;
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const va = pa[i] ?? 0, vb = pb[i] ?? 0;
      const delta = va !== vb;
      // also count as changed when one side is shorter (deletion/growth)
      if (delta) {
        changedBytes++;
        maxDelta = Math.max(maxDelta, Math.abs(va - vb));
        if (runStart < 0) runStart = i;
      } else if (runStart >= 0) {
        ranges.push([runStart, i - 1]);
        runStart = -1;
      }
    }
    if (runStart >= 0) ranges.push([runStart, len - 1]);
    if (changedBytes > 0) out.push({ page, changedBytes, maxDelta, changedRanges: ranges });
  }
  return out;
}

export class TuneHistory {
  private db: Promise<IDBDatabase> = openDb();

  /** Commit the current tune pages into the history (like a git commit). */
  async commit(snapshot: Omit<TuneSnapshot, 'date'> & { message: string; branch?: string }): Promise<string> {
    const db = await this.db;
    if (!("indexedDB" in globalThis)) throw new Error('IndexedDB not available');
    const full: TuneSnapshot = {
      signature: snapshot.signature,
      date: new Date().toISOString(),
      message: snapshot.message || 'auto-commit',
      pages: snapshot.pages,
      branch: snapshot.branch || 'main',
    };
    const id = snapshotId(full);
    full['id' as keyof TuneSnapshot] = id as never;
    await idbPut(db, full as unknown as TuneSnapshot & { id: string });
    return id;
  }

  /** Full history, newest first. */
  async history(): Promise<{ snapshots: TuneSnapshot[]; commits: CommitInfo[] }> {
    const db = await this.db;
    const all = (await idbAll<TuneSnapshot & { id: string }>(db)).sort((a, b) =>
      new Date(b.date).getTime() - new Date(a.date).getTime());
    const commits: CommitInfo[] = [];
    for (let i = 0; i < all.length; i++) {
      const cur = all[i];
      const prev = all[i + 1];
      const pageDiffs = diffBetween(prev?.pages, cur.pages);
      const totalChanged = pageDiffs.reduce((s, d) => s + d.changedBytes, 0);
      commits.push({
        id: cur.id,
        date: cur.date,
        message: cur.message,
        branch: cur.branch,
        pageDiffs,
        totalChanged,
      });
    }
    return { snapshots: all, commits };
  }

  async get(id: string): Promise<TuneSnapshot | undefined> {
    const db = await this.db;
    return idbGet<TuneSnapshot>(db, id);
  }

  /** Delete a snapshot (like removing a commit). Only newest deletion is safe. */
  async remove(id: string): Promise<void> {
    const db = await this.db;
    await idbDelete(db, id);
  }

  async clear(): Promise<void> {
    const db = await this.db;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}
