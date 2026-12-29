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
│  │ snapshot   → versioning IndexedDB │  │
│  │ demoHub    → mode demo browser    │  │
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
| `iniUtils.ts` | Tipe definisi ECU (`EcuDefinition`, `IniField`) + tokenizer INI; `resolveMenuRef` (map-menu → grid), `resolveDialogFields`, `collectPanelCurves` |
| `iniParser.ts` | INI Speeduino → `EcuDefinition`: pages, tables, `[TableEditor]`, kurva `[CurveEditor]`, dialogs `[UserDefined]`, constants, `[PcVariables]`, output channels, computed channels, protokol commands, menu tree |
| `crc.ts` | CRC-32 reflected (`0xEDB88320`, sama dgn `crc32fast`/zlib) + envelope little-endian `[len u16][payload][crc32 u32]` |
| `protocol.ts` | `EcuSession` (read/write/burn/OCH), `EnvelopeDecoder`, `CommandBuilder`, encode/decode scalar & array, chunking ≤ 251 B |
| `realtime.ts` | Decode OCH block (139 B) → nilai channel (scalar/bits/computed) |
| `hub.ts` | `TuneHub`: load INI, connect WS, tanya OCH berkala, grid read/write, constants state (LIVE/OFFLINE), kurva, burn, save/load tune, context AutoTune |
| `demoHub.ts` | `DemoHub`: implementasi `TunableHub` penuh di browser (tanpa ESP32) — memakai `tune_url=demo` atau tombol Demo di header |
| `autotune.ts` | `AutoTuner`: koreksi VE `current·(AFR/target)`, delay correlation, authority clamp, filter, lock cell, lambda normalisasi |
| `datalog.ts` | `DataLogger`: ring buffer `LIVE_TAIL=2048` + sesi penuh + CSV |
| `snapshot.ts` | Snapshot versioning IndexedDB (pengganti git) |
| `iniStore.ts` | Client API multi-INI `/ini/*` + gzip (CompressionStream) + fallback `/speeduino.ini` |

## Menjaga kode tetap sama dengan LibreTune

Setiap fitur yang di-port mengikuti cara kerja persis file Rust acuan
(`../LibreTune/crates/libretune-core/src/ini/*`):

- **Menu → grid** lewat `[TableEditor]` `map_name` → `zBins`
  (`get_table_by_name_or_map`), bukan tebakan alias.
- **Tokenize menu** `split_ini_line` (koma) lalu `split_on_bare_whitespace` —
  format `subMenu = dwell_tblMap "Dwell Map", {…}` (tanpa koma setelah ref)
  terurai benar.
- **Dialog** `[UserDefined]` → `resolveDialogFields` memetakan menu → dialog →
  panel → field, hanya fields dialog itu sendiri.
- **`[PcVariables]`** ditandai `is_pc_variable` (LibreTune) → read-only,
  dibaca dari default tune cache, tidak pernah ditulis.
- **Kurva-dalam-dialog** (`primePW` → `priming_pw_curve`) → `collectPanelCurves`
  membuka curve editor langsung.
- Cakupan beda diukur automatis dengan `web/scripts/menu-audit.mts` (95/95
  covered) supaya "lagi dan lagi" bisa dibandingkan dengan satu perintah.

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

## Aliran data constants (settings)

1. Menu item → dialog `[UserDefined]` (via `resolveMenuRef`/`resolveDialogFields`)
2. `TuneHub.readConstantState` (names): **LIVE** baca halaman ECU; **OFFLINE**
   baca `defaultValue` INI (disimpan dalam satuan display, tanpa inverse-scale)
3. Edit di-stage di `offConst` sampai terhubung; Send menulis ke RAM ECU saja
4. Bidang `isPcVariable` (`[PcVariables]`) selalu read-only, dibaca dari default

## Firmware (firmware/firmware.ino)

- WiFi station mode (SSID/password di konstanta)
- `WebServer` on :80 — serve halaman (gzip dari LittleFS/SPIFFS)
- `WebSocketsServer` on :8765 — terima byte dari browser → tulis ke `Serial2`
  (GPIO17 TX2) dan baca `Serial2` (GPIO16 RX2) → kirim balik ke browser
- Bridge murni: tidak menyentuh isi payload
- **Multi-INI**: `GET /ini/list`, `GET /ini/get?name=`, `POST /ini/upload?slug=`
  (body gzip), `GET /ini/delete?name=`, `GET /ini/activate?name=` — menyimpan
  beberapa INI sebagai `/ini/<slug>.ini.gz`, penanda aktif di `/ini_active`,
  disajikan sebagai `/speeduino.ini`. Semua `.gz` diserve dengan
  `Content-Encoding: gzip` (fetch().text() mendekompres transparently).

## Kenapa bukan "port LibreTune"?

LibreTune = Rust `libretune-core` di PC (backend berat) + React desktop. Di HP
tidak ada Rust, jadi logika inti ditulis ulang dalam TypeScript. Protokol/wire
format **sama** (diverifikasi byte-ke-byte + CRC vs zlib), dan **seluruh
feature-set desktop yang bisa hidup di browser di-port penuh**:

```
[●] V1   Dashboard + semua tabel + burn + save/load tune
[●] V2   AutoTune (koreksi AFR + authority + heat-map)
[●] V2.1 AFR delay correlation + cell-lock + lambda normalisasi
[●] V3   Datalog (rekam + live graph + CSV)
[●] V4   Settings panel per-dialog + constants offline + kurva + tema/units/prefs
[●] V5   Menu [Menu] penuh (95/95): TableEditor map, kurva-in-dialog,
         PcVariables read-only, snapshot versioning, undo/redo, demo mode
```
Fitur desktop yang butuh OS/binary (git nyata, plugin WASM, MCP server,
Discord RPC) tidak hidup di "nol PC + HP" — diwakili jujur sebagai catatan UI,
bukan dijalankan palsu. Lihat README.

## Batas / jujur

- Belum diverifikasi di ECU nyata (butuh hardware): baud/timing UART-2,
  perilaku burn pada Speeduino tertentu.
- `fuelLoadBins`/`mapBins1` wall scale pakai `{expr}` yang belum dievaluasi
  penuh — bins axis diperlakukan sebagai label; tidak menghalangi edit nilai Z.
- Command button ECU native (`stm32cmd` reboot) & help topics (`helpGeneral`)
  tampil sebagai panel note (butuh infrastruktur desktop).
