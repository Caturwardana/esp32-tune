# ESP32 Tune — Web App

Frontend (React + TypeScript + Vite) yang di-host oleh ESP32 dan diakses dari
browser HP. Bersama `firmware/`, ini membentuk "full" tuner wireless:

- Real-time output channels (OCH) — RPM, MAP, CLT, IAT, AFR, dst.
- Parser INI Speeduino asli → daftar SEMUA tabel + constants (scalar/array/bits)
- Baca / Tulis / Burn tabel via protocol serial Speeduino
- Mobile-first UI

## Arsitektur

```
Browser (HP)                                    ESP32               Speeduino
┌────────────────────────────────┐   WebSocket   ┌──────────┐  UART  ┌──────────┐
│  ini.ts    protokol paket CRC  │ ───────────►  │  bridge  │ ─────► │  ECU     │
│  parser INI → daftar tabel     │               │ raw bytes│        │ (serial) │
│  realtime + editor + burn      │ ◄───────────  └──────────┘ ◄───── └──────────┘
└────────────────────────────────┘
```

Browser mengimplementasikan protocol Speeduino persis seperti yang dilakukan
`libretune-core` (framer CRC32 + format strings `%2i`/`%2o`/`%2c`), sehingga
semua tabel bisa dibaca/ditulis/diburn.

## Protokol (ringkas, dari reference/speeduino.ini)

- Envelope binary (msEnvelope_1.0): `[len u16 LE][payload][crc32 u32 LE]`,
  CRC atas **payload saja**.
- `pageReadCommand` = `p%2i%2o%2c`
- `pageValueWrite` = `M%2i%2o%2c%v`
- `burnCommand` = `B%2i`
- `ochGetCommand` = `r\$tsCanId\x30%2o%2c` (canId default 0x00)
- `ochBlockSize` = 139
- Types: `U08`/`S08`/`U16`/`S16`/`U32`/`S32`
- offset `lastOffset` = offset dihitung dari list sebelumnya
- Array shape `[16x16]` = tabel 2D, `[16]` = bins/curve 1D

## Development

```bash
npm install
npm run dev       # Vite dev server (untuk pengembangan)
npm run build     # build production ke dist/
npm run build:data # gzip dist/index.html -> firmware/data/index.html.gz
```

Setelah build, firmware membaca file gzip dari LittleFS/SPIFFS sebagai halaman
statis. Jika file belum di-upload, firmware menampilkan "under construction"
(dari `webpage.h`).
