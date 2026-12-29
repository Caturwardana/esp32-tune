// Fallback placeholder page when filesystem (LittleFS/SPIFFS) is not flashed.
// The real web app lives in firmware/data/ (see scripts/build-data.mjs) and is
// served from flash when USE_LITTLEFS (or USE_SPIFFS) is defined.

#ifndef WEBPAGE_H
#define WEBPAGE_H

const char PLACEHOLDER_HTML[] PROGMEM =
  "<!doctype html><html><head><meta charset=\"utf-8\">"
  "<meta name=viewport content='width=device-width,initial-scale=1'>"
  "<style>body{font-family:sans-serif;background:#0d1117;color:#e6edf3;"
  "padding:24px;max-width:640px;margin:auto}code{background:#1c2128;padding:2px 6px;"
  "border-radius:4px}</style></head><body>"
  "<h1>&#9889; ESP32 Tune</h1>"
  "<p>Web app belum di-upload ke flash ESP32.</p>"
  "<ol><li><code>cd web && npm run build:data</code></li>"
  "<li>Aktifkan <code>USE_LITTLEFS</code> di <code>firmware.ino</code> dan upload "
  "folder <code>firmware/data</code> (Tools &gt; ESP32 Sketch Data Upload).</li></ol>"
  "<p>WebSocket bridge tetap aktif di <code>ws://this-ip:8765</code>.</p>"
  "</body></html>";

#endif
