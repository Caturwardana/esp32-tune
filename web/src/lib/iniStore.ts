// iniStore — browser-side client for the ESP32 multi-INI manager.
//
// Talks to the firmware REST API:
//   GET    /ini/list                 -> { active, ecus:[{name,bytes}] }
//   GET    /ini/get?name=<slug>      -> INI text (firmware serves gzip; fetch decodes)
//   POST   /ini/upload?slug=<s>      -> gzip body
//   GET    /ini/delete?name=<slug>
//   GET    /ini/activate?name=<slug>
//
// When the device has no `/ini/*` routes (dev server, GitHub Pages, or ESP32
// without filesystem), every call degrades gracefully: the fallback exposes the
// packed `/speeduino.ini` as a single read-only "bawaan" entry named
// `speeduino`, so the rest of the app always sees a usable list.
//
// Gzip is done with the built-in CompressionStream('gzip') (Chrome/Safari/Firefox
// mobile, 2022+) to save flash; raw bodies are never >~500 KB, far under the
// ESP32's 1 MB guard.

export interface IniEntry {
  name: string;      // slug, e.g. "speeduino" or "rusefi-aem"
  bytes: number;
}

export interface IniList {
  active: string;    // slug of the currently selected INI
  ecus: IniEntry[];
}

const FALLBACK_NAME = 'speeduino';

/** gzip a Uint8Array via CompressionStream — returns raw gzip bytes. */
export async function gzipBytes(input: Uint8Array): Promise<Uint8Array> {
  if (typeof (CompressionStream as unknown) === 'undefined') {
    throw new Error('CompressionStream tidak tersedia di browser ini — gunakan browser modern.');
  }
  const cs = new (CompressionStream as unknown as new (f: string) => {
    readable: ReadableStream;
    writable: WritableStream;
  })('gzip');
  const stream = new Blob([input.buffer as ArrayBuffer]).stream().pipeThrough(cs as unknown as TransformStream);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

/** True when the host serves the ESP32 multi-INI API. */
export async function hasIniApi(): Promise<boolean> {
  try {
    const r = await fetch('/ini/list', { method: 'GET' });
    return r.ok;
  } catch {
    return false;
  }
}

/** List stored INI files. Falls back to the single packed INI. */
export async function listInis(): Promise<IniList> {
  try {
    const r = await fetch('/ini/list');
    if (!r.ok) throw new Error('http ' + r.status);
    const j = (await r.json()) as IniList;
    const seen = new Set<string>();
    return {
      active: j.active || FALLBACK_NAME,
      ecus: j.ecus.filter((e) => {
        if (seen.has(e.name)) return false;
        seen.add(e.name);
        return true;
      }),
    };
  } catch {
    // No device / API: represent the packed INI as a single read-only entry.
    return { active: FALLBACK_NAME, ecus: [{ name: FALLBACK_NAME, bytes: 0 }] };
  }
}

/** Fetch an INI's text by slug. Falls back to the packed /speeduino.ini. */
export async function getIniText(name: string): Promise<string> {
  const r = await fetch(name === FALLBACK_NAME ? '/speeduino.ini' : '/ini/get?name=' + encodeURIComponent(name));
  if (!r.ok) throw new Error('http ' + r.status);
  return r.text();
}

/** Upload a raw INI string (gzipped here) to the ESP32 flash. */
export async function uploadIni(name: string, text: string): Promise<IniEntry> {
  const slug = slugify(name);
  const raw = new TextEncoder().encode(text);
  const gz = await gzipBytes(raw);
  const r = await fetch('/ini/upload?slug=' + encodeURIComponent(slug), {
    method: 'POST',
    body: gz as unknown as BodyInit,
  });
  if (!r.ok) throw new Error('upload failed: http ' + r.status);
  const j = (await r.json()) as { name: string; bytes: number };
  return { name: j.name, bytes: j.bytes };
}

/** Remove an INI from flash. */
export async function deleteIni(name: string): Promise<void> {
  const r = await fetch('/ini/delete?name=' + encodeURIComponent(name));
  if (!r.ok) throw new Error('delete failed: http ' + r.status);
}

/** Pick which INI `/speeduino.ini` serves. */
export async function activateIni(name: string): Promise<void> {
  const r = await fetch('/ini/activate?name=' + encodeURIComponent(name));
  if (!r.ok) throw new Error('activate failed: http ' + r.status);
}

/** Import an INI by raw URL: fetch it in-browser, gzip, upload. */
export async function importFromUrl(url: string, name?: string): Promise<IniEntry> {
  const r = await fetch(url);
  if (!r.ok) throw new Error('fetch ' + url + ' -> http ' + r.status);
  const text = await r.text();
  if (text.length < 100) throw new Error('URL tidak berisi INI yang valid (terlalu pendek).');
  const slug = name || slugify(url.split('/').pop() || '').replace(/\.ini$/i, '') || 'imported';
  return uploadIni(slug, text);
}

function slugify(s: string): string {
  return (s.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/\.ini$/i, '').slice(0, 48)) || 'imported';
}

export const DEFAULT_INI_URL = '/speeduino.ini';
/** True for the packed default entry (served from /speeduino.ini). */
export function isDefaultIni(name: string): boolean {
  return name === FALLBACK_NAME;
}
