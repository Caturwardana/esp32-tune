# Pengujian (Testing)

Semua logika inti diuji dengan **self-test** yang bisa jalan tanpa ESP32/hardware.
Jalankan dari `web/`:

```bash
npm test                 # seluruh suite sekaligus
# atau per-suite:
npm run test:protocol    # wire format + CRC
npm run test:ini         # parser INI Speeduino asli
npm run test:autotune    # matematika AutoTune
npm run test:datalog     # recorder + CSV
```

## Apa yang diuji

| Suite | File | Cakupan |
|---|---|---|
| protocol | `scripts/protocol-test.mts` | command builder byte-ke-byte, envelope LE, `crc32([0x51])=ce6e8eef`, decoder round-trip, write command |
| ini | `scripts/self-test.mts` | parse `reference_speeduino.ini` (477 KB): 15 pages, 21 tabel 2D, 248 OCH channels (incl. computed), commands/burn/OCH, bins |
| autotune | `scripts/autotune-test.mts` | 30 assertions: lean→rich fuel, rich→lean, authority clamp, filter CLT/AFR-rail/fuel-cut, lambda normalisasi, cell lock, **delay correlation** (AFR → sel historis), flow-delay model, apply cap & lock-skip |
| datalog | `scripts/datalog-test.mts` | lifecycle record/stop, malformed dropped+counted, LIVE_TAIL ring buffer, CSV header/rounding |

Setiap suite keluar dengan `exit 0` hanya jika semua `check` lulus — cocok untuk CI.

## Bagaimana self-test dipanggil tanpa framework

Script memakai `ts.transpileModule` + `data:` URL untuk menggabungkan modul TS
`.ts` (yang punya `import`/`export`) menjadi satu bundle yang `import`-able oleh
Node — tanpa runtime/bundler tambahan (lihat header tiap test). Ini juga yang
dipakai CI.

## CI (GitHub Actions)

`.github/workflows/ci.yml`:

- **Job `web`** (wajib): `npm ci` → `typecheck` → `build` (tsc + vite) →
  `build:data` (pastikan `reference_speeduino.ini` ada & gz-pack) → keempat suite test.
- **Job `firmware-compile`** (best-effort, `continue-on-error`): arduino-cli
  install `esp32:esp32` + lib `WebSockets` → compile `firmware/firmware.ino`
  untuk FQBN `esp32:esp32:esp32`. Tidak pernah menggagalkan CI web kalau
  toolchain Arduino bermasalah.

## Belum teruji (butuh hardware)

- Timing/baud UART2 nyata dan perilaku burn di Speeduino tertentu.
- Round-trip end-to-end dengan ECU fisik (protocol test hanya memverifikasi
  byte/konsep, bukan respons ECU sebenarnya).

## Menambah test baru

1. Tulis `web/scripts/<name>-test.mts` memakai pola `loadTs('lib/<mod>.ts')`
   + `check()`.
2. Daftarkan di `package.json` (`test:<name>` dan tambah ke `test`).
3. Jalankan `npm test` sampai `0 failed`.
