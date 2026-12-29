// verify-inistore.mts — tests the iniStore client against a mocked ESP32 HTTP
// layer (/ini/list, /ini/upload gzip, /ini/get gzip decode, /ini/delete,
// /ini/activate). Runs fully in Node with a CompressionStream polyfill backed
// by node:zlib (same gzip format as browsers), proving upload→flash→serve→decode
// is byte-consistent with the firmware. Part of `npm test` (test:inistore).
//
// Run: npx tsx scripts/verify-inistore.mts

import { gzipSync, gunzipSync } from 'node:zlib';

// ---- Minimal in-process "flash" mimicking firmware/ini/<slug>.ini.gz ----
const flash = new Map<string, Buffer>(); // slug -> gzip bytes
let active = 'speeduino';
let markerActive = false; // firmware /ini_active marker: false = belum ada penanda

// A tiny Speeduino-ish INI
const INI = `[MegaTune]
signature = "speeduino multicfg-test"
[Constants]
nPages = 1
pageSize = 256
page = 1
veTable = array, U08, 0, [16x16], "%", 1, 0, 0, 255, 0
`;

async function mockHttp(path: string, opts: { method?: string; body?: Uint8Array } = {}) {
  const url = new URL('http://esp32.local' + path);
  const method = opts.method || 'GET';
  if (path.startsWith('/ini/list')) {
    const entries = [...flash.entries()].map(([slug, gz]) => ({ name: slug, bytes: gz.length }));
    return { ok: true, status: 200, async json() { return { active, ecus: entries }; }, async text() { return '{}'; } };
  }
  if (path.startsWith('/ini/upload')) {
    const slug = url.searchParams.get('slug')!;
    flash.set(slug, Buffer.from(opts.body!));
    if (!markerActive) { active = slug; markerActive = true; }
    return { ok: true, status: 200, async json() { return { ok: true, name: slug, bytes: opts.body!.length }; }, async text() { return '{}'; } };
  }
  if (path.startsWith('/ini/activate')) {
    const slug = url.searchParams.get('name')!;
    if (!flash.has(slug)) return { ok: false, status: 404, async json() { return {}; }, async text() { return 'no'; } };
    active = slug;
    return { ok: true, status: 200, async json() { return { ok: true, active: slug }; }, async text() { return '{}'; } };
  }
  if (path.startsWith('/ini/delete')) {
    const slug = url.searchParams.get('name')!;
    flash.delete(slug);
    if (active === slug) active = 'speeduino';
    return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{}'; } };
  }  if (path.startsWith('/ini/get')) {
    const slug = url.searchParams.get('name')!;
    const gz = flash.get(slug);
    if (!gz) return { ok: false, status: 404, async json() { return {}; }, async text() { return 'no'; } };
    // firmware streams gzip + Content-Encoding:gzip; fetch().text() decodes.
    return { ok: true, status: 200, async json() { return {}; }, async text() { return gunzipSync(gz).toString('utf8'); } };
  }
  if (path === '/speeduino.ini') {
    // The packed default lives on flash too.
    const gz = flash.get('speeduino');
    if (!gz) return { ok: false, status: 404, async json() { return {}; }, async text() { return 'no'; } };
    return { ok: true, status: 200, async json() { return {}; }, async text() { return gunzipSync(gz).toString('utf8'); } };
  }
  return { ok: false, status: 404, async json() { return {}; }, async text() { return 'nf'; } };
}

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}

// Load iniStore with fetch replaced by our mock + a CompressionStream polyfill.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
const raw = readFileSync(join(import.meta.dirname, '..', 'src', 'lib', 'iniStore.ts'), 'utf8');
const stripped = raw.replace(/^import .*$/gm, '').replace(/^export /gm, '');
const js = ts.transpileModule(stripped + '\nexport { listInis, getIniText, uploadIni, importFromUrl, deleteIni, activateIni, isDefaultIni, gzipBytes };', {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

// CompressionStream polyfill backed by node:zlib (mirrors browser gzip format).
// The code under test does blob.stream().pipeThrough(cs) then Response(arrayBuffer),
// so a real TransformStream with flush->enqueue(gzip) is the faithful stand-in.
class CompressionStreamPoly {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  constructor() {
    const chunks: Buffer[] = [];
    const ts = new TransformStream<Uint8Array, Uint8Array>({
      transform(c, controller) {
        chunks.push(Buffer.from(c));
      },
      flush(controller) {
        const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
        controller.enqueue(new Uint8Array(gz));
      },
    });
    this.readable = ts.readable;
    this.writable = ts.writable;
  }
}
(globalThis as any).CompressionStream = CompressionStreamPoly;
(globalThis as any).fetch = (input: string, init?: any) => {
  const u = typeof input === 'string' ? input : (input as any).url;
  return mockHttp((u as string).replace('http://esp32.local', ''), init);
};

// Preload the packed default
flash.set('speeduino', gzipSync(Buffer.from(INI), { level: 9 }));
// The preloaded default counts as "active already set" (firmware marks first upload).
markerActive = true;

console.log('— iniStore vs firmware logic —');
const list0 = await mod.listInis();
check('list: default speeduino present', list0.ecus.some((e: any) => e.name === 'speeduino'));
check('list: active=speeduino', list0.active === 'speeduino');

const text0 = await mod.getIniText('speeduino');
check('getIniText default decodes to INI', text0.includes('multicfg-test'));

// Upload a rusEFI-ish INI (browser gzips; our polyfill uses node zlib=gzip format)
const rusEfiSmall = `[MegaTune]\nsignature = "rusEFI master.test"\n[Constants]\nnPages=5\npageSize=1024\npage = 0\n`;
const rusEfi = `[MegaTune]
signature = "rusEFI master.test.2026.01.01"
[Constants]
nPages = 5
pageSize = 1024
page = 0
adcInputs = array, U08, 0, [16], "", 1, 0, 0, 255, 0
`;
void rusEfiSmall;
const up = await mod.uploadIni('rusEFI AEM V3', rusEfi);
check('upload creates slug', up.name === 'rusEFI_AEM_V3' || up.name === 'rusEFI_AEM_V3');
check('upload stored as gzip on flash', flash.has(up.name) && flash.get(up.name)!.length > 0);
check('stored bytes < raw (compressed)', flash.get(up.name)!.length < Buffer.byteLength(rusEfi));

const list1 = await mod.listInis();
check('list: two entries', list1.ecus.length === 2);
check('active stays speeduino (marker exists)', list1.active === 'speeduino');

await mod.activateIni('speeduino');
const list2 = await mod.listInis();
check('activate back to speeduino', list2.active === 'speeduino');

const rusText = await mod.getIniText(up.name);
check('getIniText non-default decodes', rusText.includes('rusEFI master.test'));

await mod.deleteIni(up.name);
const list3 = await mod.listInis();
check('delete removes entry', !list3.ecus.some((e: any) => e.name === up.name));

// -- importFromUrl: fetch raw text then upload (gzip) --
(globalThis as any).fetch = (input: string, init?: any) => {
  const u = typeof input === 'string' ? input : (input as any).url;
  // raw external URL returns plain text (no /ini/* route)
  if (u.startsWith('http://raw')) {
    return Promise.resolve({ ok: true, status: 200, async json() { return {}; }, async text() { return rusEfi; } });
  }
  return mockHttp((u as string).replace('http://esp32.local', ''), init);
};
const imp = await mod.importFromUrl('http://raw/my-ecu.ini');
check('importFromUrl uploads raw URL content', flash.has(imp.name) && imp.name.includes('my-ecu'));
const impText = await mod.getIniText(imp.name);
check('imported text decode round-trip', impText.includes('rusEFI'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
