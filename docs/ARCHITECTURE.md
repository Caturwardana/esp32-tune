# Arsitektur

`esp32-tune` menaruh **seluruh logika tuning di browser HP** dan menjadikan ESP32
sebagai **transparent byte bridge** antara WebSocket dan UART Speeduino.

```
┌────────────────────────────────────────┐   WebSocket :8765   ┌────────────┐   UART 115200   ┌─────────────┐
│  Browser HP (web app)                  │ ───────────────────► │   ESP32     │ ────────────────► │  Speeduino  │
│  ┌──────────────────────────────────┐  │ ◄─────────────────── │  (bridge)   │ ◄──────────────── │  (ECU)      │
│  │ iniParser  → EcuDefinition        │  │    opcode:2 raw     └────────────┘                  └─────────────┘
│  │ protocol   → EnvelopeDecoder/     │  │    (byte echo)        │ Serial2: TX2=GPIO17, RX2=GPIO16
│  │              CommandBuilder       │  │                       └──────────
│  │ realtime   → OCH decode           │  │  ESP32 meneruskan byte mentah UART ⇄ WS,
│  │ hub        → TuneHub (koordinator)│  │  TANPA parsing (RAM 320KB tidak cukup).
│  │ autotune   → AutoTuner (VE)       │  │
│  │ datalog    → DataLogger (CSV)     │  │
│  └──────────────────────────────────┘  │
└────────────────────────────────────────┘
```

## Kenapa browser menjalankan protokol?

Speeduino INI (477 KB) + parser + semua tabel + burn tidak muat di 320 KB RAM
ESP32 classic. Browser HP modern punya JIT + megabyte RAM; ESP32 cukup kuat
hanya untuk meneruskan byte. Keputusan ini yang membuat "full tuning tanpa PC"
benar-benar tercapai.

## Lapisan kode (web/src/lib)

| File | Peran |
|---|---|
| `iniUtils.ts` | Tipe definisi ECU (`EcuDefinition`, `IniField`) + tokenizer INI |
| `iniParser.ts` | INI Speeduino → `EcuDefinition`: pages, tables, constants, output channels, computed channels, protokol commands |
| `crc.ts` | CRC-32 reflected (`0xEDB88320`, sama dgn `crc32fast`/zlib) + envelope little-endian `[len u16][payload][crc32 u32]` |
| `protocol.ts` | `EcuSession` (read/write/burn/OCH), `EnvelopeDecoder`, `CommandBuilder`, encode/decode scalar & array, chunking ≤ 251 B |
| `realtime.ts` | Decode OCH block (139 B) → nilai channel (scalar/bits/computed) |
| `hub.ts` | `TuneHub`: load INI, connect WS, tanya OCH berkala, grid read/write, burn, save/load tune, context AutoTune |
| `autotune.ts` | `AutoTuner`: koreksi VE `current·(AFR/target)`, delay correlation, authority clamp, filter, lock cell, lambda normalisasi |
| `datalog.ts` | `DataLogger`: ring buffer `LIVE_TAIL=2048` + sesi penuh + CSV |

## Aliran data realtime

1. `hub` membuka WebSocket `ws://<esp32>:8765`
2. Setiap N ms (500 ms) hub kirim `ochGetCommand` (`r\x00\x30 00 00 8b 00`)
3. ESP32 meneruskan ke Speeduino; jawaban dikembalikan melalui WS
4. `realtime.decodeOch` memetakan 139 byte → channel bernama (RPM, MAP, CLT, AFR…)
5. `App` me-render gauge + panel; `AutoTuner`/`DataLogger` membaca snapshot yang sama

## Aliran data tabel

1. `iniParser` menemukan semua array 2D/1D + binaries + protokol dari `[MegaTune]`
2. `TuneHub.readTableGrid` → `pageRead` (`p%2i%2o%2c`) chunked 251 B → decode per-cell
3. Edit di grid → `writeTableGrid` → `pageValueWrite` (`M%2i%2o%2c%v`) chunked
4. `burnPage` → `burnCommand` (`B%2i`) — selalu dengan konfirmasi ganda

## Firmware (firmware/firmware.ino)

- WiFi station mode (SSID/password di konstanta)
- `WebServer` on :80 — serve halaman (gzip dari LittleFS/SPIFFS)
- `WebSocketsServer` on :8765 — terima byte dari browser → tulis ke `Serial2`
  (GPIO17 TX2) dan baca `Serial2` (GPIO16 RX2) → kirim balik ke browser
- Bridge murni: tidak menyentuh isi payload

## Kenapa bukan "port LibreTune"?

LibreTune = Rust `libretune-core` di PC (backend berat) + React desktop. Di HP
tidak ada Rust, jadi logika inti ditulis ulang dalam TypeScript. Protokol/wire
format **sama** (diverifikasi byte-ke-byte + CRC vs zlib), tapi cakupan fitur
dibagi:

```
[●] V1   Dashboard + semua tabel + burn + save/load tune
[●] V2   AutoTune (koreksi AFR + authority + heat-map)
[●] V2.1 AFR delay correlation + cell-lock + lambda normalisasi
[●] V3   Datalog (rekam + live graph + CSV)
[ ] V4   Konfigurasi pins/constants dari HP
[ ] V5   AFR delay test otomatis
```
Fitur desktop yang butuh OS/binary (git versioning, plugin WASM, MCP server,
Discord RPC) tidak hidup di "nol PC + HP" — lihat README.

## Batas / jujur

- Belum diverifikasi di ECU nyata (butuh hardware): baud/timing UART-2,
  perilaku burn pada Speeduino tertentu.
- `fuelLoadBins`/`mapBins1` wall scale pakai `{expr}` yang belum dievaluasi
  penuh — bins axis diperlakukan sebagai label; tidak menghalangi edit nilai Z.
