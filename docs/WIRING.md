# Wiring & Instalasi

## Wiring ESP32 ⇄ Speeduino (UART2)

| ESP32 (classic devkit) | Speeduino |
|---|---|
| GPIO17 (**TX2**) | **RX** (menerima) |
| GPIO16 (**RX2**) | **TX** (mengirim) |
| GND | GND (**wajib**) |

- **Jangan pernah** menyambungkan langsung ke jalur TTL Speeduino tanpa
  konfirmasi level tegangan modul WiFi/Bluetooth yang terpasang (banyak board
  Speeduino sudah punya level shifter; periksa skematik/pinout board kamu).
- Baud: **115200** (sesuai `firmware.ino` dan `[MegaTune]` INI).
- Cross: TX ESP32 → RX ECU, RX ESP32 → TX ECU, GND→GND.

> Jika board Speeduino memakai jalur serial yang sama untuk programming serial
> (USB), matikan listrik ECU / pastikan tidak ada konflik baud saat flashing.

## Deploy web ke ESP32 (satu kali)

1. Dari `web/`: `npm install` lalu `npm run build:data`
   → menghasilkan `firmware/data/index.html.gz`, asset `.gz`, `speeduino.ini`.
2. Arduino IDE:
   - Board manager: install **esp32** (espressif).
   - Library: **WebSockets** (Links2004).
   - File-system upload tool: `mklittlefs`/`ESP32FS` sesuai IDE.
3. Set `WIFI_SSID` / `WIFI_PASSWORD` di `firmware.ino` (baris ~45).
4. Aktifkan `#define USE_LITTLEFS 1` (atau `USE_SPIFFS`).
5. Upload `firmware/data/` ke flash (Tools → ESP32 Sketch Data Upload).
6. Upload sketch `firmware.ino`.
7. Serial Monitor → lihat IP yang didapat.

> Jika `firmware/data/` kosong, ESP32 menampilkan placeholder
> (`webpage.h`) — masih bisa diakses untuk cek WiFi.

## Multi-INI di flash ESP32 (beberapa versi / beberapa ECU)

Firmware mendukung **beberapa INI sekaligus** di flash, dikelola dari web:

- API: `GET /ini/list`, `GET /ini/get?name=`, `POST /ini/upload?slug=` (body
  gzip), `GET /ini/delete?name=`, `GET /ini/activate?name=`.
- Setiap INI disimpan **terkompresi gzip** di `/ini/<slug>.ini.gz` (kompresi
  terjadi di browser saat upload — hemat flash). File `/ini_active` mencatat
  yang aktif, disajikan sebagai `/speeduino.ini` (kompatibel).
- Dari HP: buka app → tombol **🗄** di header → upload file `.ini`, **import
  dari raw URL** (mis. file `rusefi.ini` di GitHub), hapus, atau aktifkan versi.
- Dropdown versi di header (simpanan `lt.ini`) untuk berpindah ECU/versi tanpa
  re-flash.
- `speeduino` (bawaan) tetap ada sebagai fallback bila `/ini/*` kosong — web
  murni statis (GitHub Pages/demo) juga jalan lewat `/speeduino.ini`.

## Pakai dari HP

1. HP join ke hotspot/router yang sama dengan ESP32.
2. Buka `http://<IP-ESP32>/` (browser HP).
3. Tekan **Connect** → WebSocket `ws://<ip>:8765` terhubung → dashboard, tabel,
   AutoTune, Datalog aktif.

> Tanpa ESP32 pun tetap bisa **mencoba seluruh UI** lewat **mode demo** di
> browser (`tune_url=demo` atau tombol Demo di header) — hub tiruan di
> `web/src/lib/demoHub.ts` tanpa hardware.

## Development tanpa hardware

```bash
cd web
npm run dev          # Vite di http://localhost:5173
```

Browser menunggu WebSocket di port 8765 (milik ESP32). Untuk tes protokol
tanpa ECU, jalankan suite test (`npm test`) atau pasang
`speeduino-serial-sim` dari repo LibreTune sebagai mock serial.
