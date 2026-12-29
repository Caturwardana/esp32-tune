# ESP32 Tune — Wireless Speeduino Tuning dari HP

Tuning ECU **Speeduino** (realtime + semua tabel + burn) langsung dari browser
HP, **tanpa PC di dekat mobil** — ditulis sebagai project asli, "LibreTune
mobile" dari feature-set yang paling sering dipakai.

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
  format **sama persis** (diverifikasi byte-ke-byte + CRC), cakupan fiturnya
  terkecil yang tetap berarti: dashboard + semua tabel + burn + save/load +
  AutoTune + Datalog. Fitur yang butuh OS/binary (git versioning, plugin
  WASM, MCP server, Discord RPC) tidak hidup di "nol PC + HP".

## Status: VERIFIED

- [x] INI parser membaca `reference/speeduino.ini` asli (477 KB):
      15 pages, 21 tabel 2D (`veTable`, `advTable1`, `lambdaTable`, `afrTable`…),
      248 OCH channels termasuk computed (`coolant`, `iat`, …)
- [x] Command builder menghasilkan byte persis wire:
      `p 02 00 00 00 fb 00` (pageRead), `M 02 00 00 00 01 00 64` (write),
      `r 00 30 00 00 8b 00` (OCH)
- [x] Envelope little-endian `[len u16][payload][crc32 u32]`, CRC atas
      payload — `crc32([0x51]) = ce6e8eef` cocok dengan zlib/crc32fast
- [x] `npm run build` sukses; seluruh suite test hijau (protocol, INI,
      AutoTune 30 assertion, Datalog 13 assertion) — lihat `docs/TESTING.md`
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
│   ├── src/components/  #   AnalogGauge, AutoTunePanel, DatalogPanel
│   ├── scripts/         #   build-data + 4 self-test (protocol/ini/autotune/datalog)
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
- **Semua tabel & curve** dari INI (bukan hardcode): 2D grid editor
  mobile-first + axis hints (rpmBins / fuelLoadBins)
- **Send to ECU (RAM)** — `M%2i%2o%2c%v` per chunk 251 byte
- **Burn (flash)** — `B%2i` dengan konfirmasi ganda
- **Save/Load tune** — export semua page ke file JSON, import balik ke ECU RAM
- **AutoTune** (V2 + V2.1):
  - Koreksi VE `current · (AFR terukur / AFR target)` ala libretune-core
  - **AFR transport-delay correlation** (AFR di-atribusikan ke sel yang
    ditempati mesin `delay` ms lalu), mode delay: RPM-curve / fixed /
    flow-scaled; **strict-match** drop
  - Authority clamp, min-change, filter (RPM/CLT/AFR-rail/fuel-cut),
    **cell-lock** (ketuk sel), lambda normalisasi, heat-map
- **Datalog** (V3): pilih channel, rekam, live sparkline (ring buffer
  `LIVE_TAIL=2048`), export **CSV** seluruh sesi

## Roadmap

- [x] V1   Dashboard gauge + editor tabel + burn + save/load tune
- [x] V2   AutoTune client-side (koreksi AFR + authority + heat-map) — 19 assertion
- [x] V2.1  AFR transport-delay correlation + cell-lock + lambda norm — 30 assertion
- [x] V3   Datalog (rekam + live graph + CSV) — 13 assertion
- [ ] V4   Konfigurasi pins/constants sederhana dari HP
- [ ] V5   AFR delay test otomatis (port libretune-core `delay_measure`)
- [ ] V6   Dukungan firmware compile di CI dijadikan wajib setelah validasi hardware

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
