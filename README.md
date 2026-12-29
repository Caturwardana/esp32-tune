# ESP32 Tune — Wireless Speeduino Tuning dari HP

Tuning ECU **Speeduino** (realtime + semua tabel + kurva + dialog settings +
burn) langsung dari browser HP, **tanpa PC di dekat mobil** — ditulis sebagai
project asli, "LibreTune mobile" yang meniru **seluruh feature-set desktop
LibreTune** yang bisa hidup di browser.

```
┌─────────────┐   WebSocket   ┌──────────┐   UART   ┌──────────────┐
│ Browser HP   │ ────────────► │  ESP32   │  ──────► │   Speeduino  │
│ (dashboard,  │ ◄──────────── │ (bridge) │  ◄────── │   (ECU)      │
│  edit tabel, │               └──────────┘          └──────────────┘
│  burn)       │
└─────────────┘
```

Folder ini adalah **rumah baru** dari feature-set tuner yang ditargetkan ke
ESP32 + HP. **LibreTune desktop tidak diperlukan** untuk memakai ini.

## Kenapa, dan kenapa bukan port

- **Kenapa browser yang menjalankan protokol:** INI Speeduino (477 KB) + parser
  + seluruh tabel + burn tidak muat di 320 KB RAM ESP32 classic. Browser HP
  kuat; ESP32 cukup jadi **transparent byte bridge** (WebSocket ⇄ UART).
- **Kenapa bukan "persis LibreTune":** LibreTune = Rust `libretune-core` di PC.
  HP tidak jalanin Rust, jadi logika inti ditulis ulang di TypeScript. Wire
  format **sama persis** (diverifikasi byte-ke-byte + CRC), dan **setiap fitur
  desktop yang bisa hidup di browser di-port penuh**: semua tabel (`[TableEditor]`
  map-menu), semua kurva, semua dialog settings (termasuk offline), AutoTune,
  Datalog, undo/redo + copy/paste, snapshot versioning, theme/units/prefs.
  Fitur yang butuh OS/binary (git nyata, plugin WASM, MCP server, Discord RPC)
  **tidak hidup di "nol PC + HP"** — diwakili jujur (catatan di UI), bukan
  bohong dijalankan.

## Status: VERIFIED

- [x] INI parser membaca `reference/speeduino.ini` asli (477 KB):
      15 pages, 21 tabel 2D (`veTable`, `advTable1`, `lambdaTable`, `afrTable`…),
      248 OCH channels termasuk computed (`coolant`, `iat`, …)
- [x] Command builder menghasilkan byte persis wire:
      `p 02 00 00 00 fb 00` (pageRead), `M 02 00 00 00 01 00 64` (write),
      `r 00 30 00 00 8b 00` (OCH)
- [x] Envelope little-endian `[len u16][payload][crc32 u32]`, CRC atas
      payload — `crc32([0x51]) = ce6e8eef` cocok dengan zlib/crc32fast
- [x] **Seluruh `[Menu]` Speeduino ter-port (95/95 node)** — tabel,
      kurva, dialog settings, dialog-kurva, help — diverifikasi
      `web/scripts/menu-audit.mts` (0 gap)
- [x] `npm run build` sukses; seluruh suite test hijau (protocol, INI,
      AutoTune 30, Datalog 13, lib 25, curve 46 assertion) — lihat `docs/TESTING.md`
- [x] GitHub Actions CI: `web` (wajib) + `firmware-compile` (best-effort)

Belum diverifikasi di ECU nyata (butuh hardware): baud/timing UART-2 dan
perilaku burn pada Speeduino tertentu.

## Struktur

```
esp32-tune/
├── firmware/            # Arduino ESP32: WebSocket serial-bridge + webserver
│   ├── firmware.ino     #   WiFi station, WebServer :80, WebSockets :8765, UART2
│   ├── webpage.h        #   placeholder bila filesystem kosong
│   └── data/            #   hasil build web (gzip) untuk di-upload
├── web/                 # React + TS web app (protokol Speeduino di browser)
│   ├── src/lib/         #   iniParser, protocol, realtime, hub, autotune, datalog
│   ├── src/components/  #   AnalogGauge, AutoTunePanel, DatalogPanel, SettingsPanel…
│   ├── scripts/         #   build-data + self-test + menu-audit
│   └── public/          #   speeduino.ini (di-serve sebagai '/speeduino.ini')
├── docs/                # Arsitektur, protokol, wiring, testing, safety
├── .github/workflows/   # CI (web + firmware compile)
├── reference_speeduino.ini  # INI speeduino asli — source of truth untuk test
└── README.md
```

## Fitur

- **Dashboard analog gauge** ala LibreTune (canvas): RPM besar + redline, MAP,
  COOL(°C), IAT, AFR — update realtime setiap 500 ms
- **Realtime channels**: RPM, MAP, CLT(coolant), IAT, AFR, battery + puluhan
  channel lain (otomatis dari INI `[OutputChannels]`, incl. computed)
- **Semua tabel & kurva dari INI** (bukan hardcode):
  - Tabel 2D + 3D (`[TableEditor]` map-menu → grid) — mobile-first,
    seleksi *block* sel + toolbar (no popup sel), rebin
  - Kurva 1D (`[CurveEditor]`) — bins X read-only, editor Y
  - Dialog settings (`[UserDefined]`) — per item menu, fields sendiri
- **Settings panel per-dialog** (engine_constants, triggerSettings, …):
  - **LIVE** — baca/tulis ke ECU RAM saat terhubung
  - **OFFLINE** — baca default INI, edit di-stage sampai terhubung lalu Send
  - bidang read-only untuk konstruksi PC (`[PcVariables]`, dialogs `gaugeLimits`)
  - dialog berisi kurva (`primePW`, `pwmFan`) auto-buka curve editor
- **Send to ECU (RAM)** — `M%2i%2o%2c%v` per chunk 251 byte
- **Burn (flash)** — `B%2i` dengan konfirmasi ganda
- **Save/Load tune** — export semua page ke file JSON, import balik ke ECU RAM
- **Undo / Redo + Copy / Paste** — riwayat edit tabel (mirip history trail
  LibreTune), clipboard blok antar tabel
- **Snapshot versioning (IndexedDB)** — pengganti git untuk "nol PC": simpan
  versi tune lokal di browser, bandingkan & pulihkan, tanpa server
- **AutoTune** (V2 + V2.1):
  - Koreksi VE `current · (AFR terukur / AFR target)` ala libretune-core
  - **AFR transport-delay correlation** (AFR di-atribusikan ke sel yang
    ditempati mesin `delay` ms lalu), mode delay: RPM-curve / fixed /
    flow-scaled; **strict-match** drop
  - Authority clamp, min-change, filter (RPM/CLT/AFR-rail/fuel-cut),
    **cell-lock** (ketuk sel), lambda normalisasi, heat-map
- **Datalog** (V3): pilih channel, rekam, live sparkline (ring buffer
  `LIVE_TAIL=2048`), export **CSV** seluruh sesi
- **Preferensi lokal** (`localStorage`): tema terang/gelap, satuan
  (Decimal/Gauge/ms), preset, autocommit — tanpa server, tersimpan di HP
- **Multi-INI di flash ESP32**: simpan beberapa INI (berbagai versi Speeduino
  / ECU lain seperti **rusEFI**) di flash; pilih versi via dropdown, upload
  file `.ini` atau **import dari raw URL** (mis. GitHub), hapus — tanpa re-flash
- **Demo mode**: hub tiruan di browser (tanpa ESP32) untuk mencoba seluruh
  UI — pakai `tune_url=demo` / tombol Demo di header

### Yang jujur diwakili, bukan dijalankan

Fitur desktop yang butuh OS/binary tidak bisa hidup di browser:
- **git versioning** → snapshot IndexedDB (lihat di atas)
- **plugin (WASM), MCP server, Discord RPC** → catatan di UI, tidak berjalan
- **command button ECU native** (`stm32cmd` reboot, `[OutputChannels]` cmd) →
  panel *note* jujur
- **help topics** (`helpGeneral`) → catatan tautan dokumentasi

## Roadmap

- [x] V1   Dashboard gauge + editor tabel + burn + save/load tune
- [x] V2   AutoTune client-side (koreksi AFR + authority + heat-map) — 19 assertion
- [x] V2.1  AFR transport-delay correlation + cell-lock + lambda norm — 30 assertion
- [x] V3   Datalog (rekam + live graph + CSV) — 13 assertion
- [x] V4   Settings panel per-dialog + constants offline + kurva + tema/units/prefs
- [x] V5   Port penuh menu `[Menu]` (95/95): TableEditor map, curve-in-dialog,
           PcVariables read-only, snapshot versioning, undo/redo, demo mode
- [ ] V6   AFR delay test otomatis (port libretune-core `delay_measure`)
- [ ] V7   Dukungan firmware compile di CI dijadikan wajib setelah validasi hardware

## Quick start

```bash
cd web
npm install
npm run build          # TypeScript + Vite -> dist/
npm run build:data     # -> firmware/data/*.gz + speeduino.ini
npm test               # semua self-test (tanpa hardware)
```

Sisanya (flash firmware, upload data, wiring, pakai dari HP) ada di
**`docs/WIRING.md`**.

## Dokumentasi

| Topik | File |
|---|---|
| Arsitektur & alasan desain | `docs/ARCHITECTURE.md` |
| Wire format protokol | `docs/PROTOCOL.md` |
| Wiring & instalasi | `docs/WIRING.md` |
| Pengujian & CI | `docs/TESTING.md` |
| Keselamatan (Safety) | `docs/SAFETY.md` |
| Repo acuan (referensi implementasi) | `../LibreTune` (Rust `libretune-core`) |

## Prasyarat toolchain

- Node.js ≥ 18, npm ≥ 9
- (Firmware) Arduino IDE + core `esp32` (espressif) + library `WebSockets`
- (CI) sekadar memakai `ubuntu-latest` + setup-node; lihat `.github/workflows/ci.yml`

## Lisensi

- **Kode baru di repositori ini:** **GPL-3.0-or-later** — lihat `LICENSE`.
- **`reference_speeduino.ini` & `web/public/speeduino.ini`:** data konfigurasi
  dari project **Speeduino** (GPL-2.0 hardware), dipakai sebagai definisi
  konfigurasi/test — bukan kode program yang dimodifikasi.
- Protokol serial Speeduino adalah standar terbuka; implementasi di sini
  ditulis dari spesifikasi/kode rujukan, bukan salinan file GPL ke dalam
  repositori ini.
