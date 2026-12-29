// Packs the Vite build (dist/) into ../firmware/data/ for the ESP32 to serve.
//
// Produces:
//   firmware/data/index.html.gz   — gzip of dist/index.html (the single-page)
//   firmware/data/speeduino.ini   — the real Speeduino INI used by the app
//   firmware/data/static.gz       — gzip of all other assets concatenated
//
// The firmware (WebServer) serves these from SPIFFS/LittleFS. See firmware.ino.
//
// Run: node scripts/build-data.mjs   (after `npm run build`)

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const DIST = join(import.meta.dirname, '..', 'dist');
const OUT = join(import.meta.dirname, '..', '..', 'firmware', 'data');

async function main() {
  if (!existsSync(DIST)) {
    console.error('dist/ not found. Run `npm run build` first.');
    process.exit(1);
  }
  await mkdir(OUT, { recursive: true });

  const files = await readdir(DIST, { recursive: true });
  const html = files.find((f) => /index\.html$/.test(f));
  if (!html) {
    console.error('index.html not found in dist/');
    process.exit(1);
  }
  const htmlBuffer = await readFile(join(DIST, html));
  // Rewrite /assets/* to ./assets/* (relative), so the page works from any IP/subpath.
  const relHtml = htmlBuffer.toString().replace(/"(?=\/assets\/)/g, '"./');

  await writeFile(join(OUT, 'index.html.gz'), gzipSync(Buffer.from(relHtml), { level: 9 }));
  console.log('wrote firmware/data/index.html.gz  (%d bytes raw -> %d gz)',
    Buffer.byteLength(relHtml), gzipSync(Buffer.from(relHtml)).length);

  // Copy speeduino.ini next to the page so fetch('/speeduino.ini') works.
  // The source of truth is reference_speeduino.ini at the repo root; it must be
  // present (tracked in git) for the packed bundle to serve the app.
  const iniSrc = join(import.meta.dirname, '..', '..', 'reference_speeduino.ini');
  if (existsSync(iniSrc)) {
    const iniBytes = await readFile(iniSrc);
    await writeFile(join(OUT, 'speeduino.ini'), iniBytes);
    await writeFile(join(OUT, 'speeduino.ini.gz'), gzipSync(iniBytes, { level: 9 }));
    console.log('wrote firmware/data/speeduino.ini  (%d bytes)', iniBytes.length);
  } else {
    console.error('!! reference_speeduino.ini not found at repo root. ' +
      'The app fetches /speeduino.ini at runtime — this bundle would 404.');
    process.exit(1);
  }

  // Other assets (js/css) -> static.gz (concatenation; firmware serves as blob)
  // For a single-page app with Vite, assets are separate files. Simplest robust
  // approach: gzip each asset individually under its own name.
  for (const f of files) {
    if (/index\.html$/.test(f)) continue;
    const full = join(DIST, f);
    if ((await stat(full)).isDirectory()) continue;
    const rel = f.replace(/\\/g, '/');
    const buf = await readFile(full);
    const gz = gzipSync(buf, { level: 9 });
    // name: assets_... so it never collides with index
    const safeName = rel.replace(/[/\\]/g, '_');
    await writeFile(join(OUT, safeName + '.gz'), gz);
    console.log(`wrote firmware/data/${safeName}.gz (${buf.length} -> ${gz.length})`);
  }
  console.log('\nDone. Upload firmware/data/ to ESP32 SPIFFS/LittleFS.');
}

main().catch((e) => { console.error(e); process.exit(1); });
