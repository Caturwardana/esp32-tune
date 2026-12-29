// ESP32 Tune — Wireless Speeduino Tuning from Phone
//
// ESP32 acts as: WebSocket serial-bridge + static web server (LittleFS/SPIFFS).
//
// The heavy lifting (INI parsing, all tables, realtime decode, burn) runs in
// the browser web app. The ESP32 simply forwards raw bytes between the
// browser's WebSocket and the ECU's UART (transparent byte bridge).
//
// Wiring (Speeduino serial):
//   ESP32 GPIO17 (TX2)  -> Speeduino RX
//   ESP32 GPIO16 (RX2)  -> Speeduino TX
//   GND                 -> GND
//
// Dependencies (Arduino Library Manager):
//   - WebSockets by Markus Sattler (Links2004/WebSockets)
//   - (optional, untuk serve html dari LittleFS) filesystem: install
//     "ESP32 FS" via platform; on Arduino IDE, flash sketch includes data
//     upload partition (Tools > Flash Size > ... ; gunakan "ESP32 Sketch Data
//     Upload" tool).
//
// If filesystem is not flashed, the firmware falls back to a built-in
// "under construction" page.

#include <WiFi.h>
#include <WebServer.h>
#include <WebSocketsServer.h>
#include <FS.h>
#include "webpage.h"   // PLACEHOLDER_HTML fallback quando filesystem kosong

// Uncomment one filesystem for serving the built web app from flash.
// #define USE_LITTLEFS 1
// #define USE_SPIFFS   1

#if defined(USE_LITTLEFS)
  #include <LittleFS.h>
  #define FILESYSTEM LittleFS
#elif defined(USE_SPIFFS)
  #include <SPIFFS.h>
  #define FILESYSTEM SPIFFS
#endif

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const char* WIFI_SSID     = "YOUR_HOTSPOT_SSID";
const char* WIFI_PASSWORD = "YOUR_HOTSPOT_PASS";

// UART to Speeduino (Serial2 on classic ESP32)
#define ECU_SERIAL        Serial2
#define ECU_TX_PIN        17   // ESP32 TX -> ECU RX
#define ECU_RX_PIN        16   // ESP32 RX <- ECU TX
#define ECU_BAUD          115200

// Web server
const int HTTP_PORT = 80;
WebServer httpServer(HTTP_PORT);
WebSocketsServer wsServer(8765);   // WebSocket bridge port

// Forwarding ring buffer
const size_t UART_RX_BUF = 2048;
uint8_t uartBuffer[UART_RX_BUF];

// ---------------------------------------------------------------------------
// Gzip file serving.
//
// All on-flash web assets are pre-gzipped (index.html.gz, asset .gz, INI .gz).
// We stream the raw gzip bytes and set `Content-Encoding: gzip`; browsers
// transparently decode it in fetch()/streamFile. Never decompress on ESP32.
// ---------------------------------------------------------------------------
void sendGzFile(const String& path, const String& contentType) {
#if defined(USE_LITTLEFS) || defined(USE_SPIFFS)
  if (!FILESYSTEM.exists(path)) {
    httpServer.send(404, "text/plain", "not found");
    return;
  }
  File f = FILESYSTEM.open(path, "r");
  if (!f) {
    httpServer.send(500, "text/plain", "open failed");
    return;
  }
  httpServer.sendHeader("Content-Encoding", "gzip");
  httpServer.streamFile(f, contentType);
  f.close();
#else
  (void)path; (void)contentType;
  httpServer.send(404, "text/plain", "fs disabled");
#endif
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------
void handleRoot() {
#if defined(USE_LITTLEFS) || defined(USE_SPIFFS)
  sendGzFile("/index.html.gz", "text/html");
#else
  httpServer.send_P(200, "text/html", PLACEHOLDER_HTML);
#endif
}

void handleGzAsset() {
  String p = httpServer.uri();
  if (p.endsWith(".gz")) p = p.substring(0, p.length() - 3);
  sendGzFile("/" + p + ".gz", "application/octet-stream");
}

// The web app fetches /speeduino.ini (the real Speeduino INI) at load time.
// Serve it with a proper content type so fetch().text() works; gzip is
// transparently negotiated the same way as any asset.
void handleIni() {
  sendGzFile("/speeduino.ini.gz", "text/plain; charset=utf-8");
}

// ---------------------------------------------------------------------------
// Multi-INI config manager — store several INI files in flash and pick one.
//
// Files are stored gzip-compressed (compression happens in the browser) under
// `/ini/<slug>.ini.gz`. A small `/ini_active` file records which one the app
// serves as `/speeduino.ini` (kept for backward compatibility).
//
// API (all JSON unless noted):
//   GET    /ini/list                 -> { active, ecus:[{name,bytes}] }
//   GET    /ini/get?name=<slug>      -> the active/given INI (text, gzip on wire)
//   POST   /ini/upload?slug=<s>      -> raw body is gzip'd INI; saves + sets active if none
//   GET    /ini/delete?name=<slug>   -> remove a stored INI
//   GET    /ini/activate?name=<slug> -> set `/speeduino.ini` source
// ---------------------------------------------------------------------------
#if defined(USE_LITTLEFS) || defined(USE_SPIFFS)
const String INI_DIR    = "/ini";
const char* INI_ACTIVE_PATH = "/ini_active";
const char* LEGACY_SLUG     = "speeduino"; // file name of the packed default

String slugify(const String& s) {
  String out;
  for (unsigned i = 0; i < s.length(); i++) {
    char c = s.charAt(i);
    if (isalnum((unsigned char)c) || c == '-' || c == '_' || c == '.') out += c;
    else out += '_';
  }
  if (out.length() == 0) out = LEGACY_SLUG;
  if (out.length() > 48) out = out.substring(0, 48);
  return out;
}

String readActiveIni() {
  if (FILESYSTEM.exists(INI_ACTIVE_PATH)) {
    File f = FILESYSTEM.open(INI_ACTIVE_PATH, "r");
    if (f) {
      String s = f.readString();
      f.close();
      s.trim();
      if (s.length() > 0) return slugify(s);
    }
  }
  return LEGACY_SLUG;
}

void writeActiveIni(const String& name) {
  File f = FILESYSTEM.open(INI_ACTIVE_PATH, "w");
  if (f) { f.print(name); f.close(); }
}

String iniPath(const String& slug) { return INI_DIR + "/" + slug + ".ini.gz"; }

bool iniExists(const String& slug) { return FILESYSTEM.exists(iniPath(slug)); }

void handleIniList() {
  String json = "{\"active\":\"";
  json += readActiveIni();
  json += "\",\"ecus\":[";
  bool first = true;
  File dir = FILESYSTEM.open(INI_DIR);
  if (dir && dir.isDirectory()) {
    while (File f = dir.openNextFile()) {
      String name = String(f.name());
      if (!name.endsWith(".ini.gz")) continue;
      // "/ini/speeduino.ini.gz" -> "speeduino"
      int slash = name.lastIndexOf('/');
      String slug = name.substring(slash + 1, name.length() - 7);
      if (!first) json += ",";
      first = false;
      json += "{\"name\":\"";
      json += slug;
      json += "\",\"bytes\":";
      json += f.size();
      json += "}";
    }
    dir.close();
  }
  json += "]}";
  httpServer.send(200, "application/json", json);
}

void handleIniGet() {
  String name = slugify(httpServer.arg("name"));
  if (name.length() == 0) name = readActiveIni();
  sendGzFile(iniPath(name), "text/plain; charset=utf-8");
}

void handleIniUpload() {
  if (!httpServer.hasArg("slug")) {
    httpServer.send(400, "text/plain", "missing slug");
    return;
  }
  String slug = slugify(httpServer.arg("slug"));
  String body = httpServer.arg("plain"); // raw gzip body (POST no-multipart)
  if (body.length() < 8) {
    httpServer.send(400, "text/plain", "empty body");
    return;
  }
  // Flash guard: refuse absurdly large uploads.
  if (body.length() > 1024 * 1024) {
    httpServer.send(413, "text/plain", "too large (>1MB)");
    return;
  }
  if (!FILESYSTEM.exists(INI_DIR)) FILESYSTEM.mkdir(INI_DIR);
  File f = FILESYSTEM.open(iniPath(slug), "w");
  if (!f) {
    httpServer.send(500, "text/plain", "open failed");
    return;
  }
  f.write((const uint8_t*)body.c_str(), body.length());
  f.close();
  // If nothing is marked active yet, make the first upload the active one.
  if (!FILESYSTEM.exists(INI_ACTIVE_PATH)) writeActiveIni(slug);
  String json = "{\"ok\":true,\"name\":\"";
  json += slug;
  json += "\",\"bytes\":";
  json += body.length();
  json += "}";
  httpServer.send(200, "application/json", json);
}

void handleIniDelete() {
  String name = slugify(httpServer.arg("name"));
  if (name.length() == 0) name = readActiveIni();
  if (!iniExists(name)) {
    httpServer.send(404, "text/plain", "no such ini");
    return;
  }
  FILESYSTEM.remove(iniPath(name));
  // If we removed the active file, fall back to the last remaining (or legacy)
  String active = readActiveIni();
  if (name == active) {
    String fallback = LEGACY_SLUG;
    File dir = FILESYSTEM.open(INI_DIR);
    if (dir && dir.isDirectory()) {
      while (File f = dir.openNextFile()) {
        String fn = String(f.name());
        if (fn.endsWith(".ini.gz")) {
          int slash = fn.lastIndexOf('/');
          fallback = fn.substring(slash + 1, fn.length() - 7);
          break;
        }
      }
      dir.close();
    }
    writeActiveIni(fallback);
  }
  String json = "{\"ok\":true,\"deleted\":\"";
  json += name;
  json += "\",\"active\":\"";
  json += readActiveIni();
  json += "\"}";
  httpServer.send(200, "application/json", json);
}

void handleIniActivate() {
  String name = slugify(httpServer.arg("name"));
  if (!iniExists(name)) {
    httpServer.send(404, "text/plain", "no such ini");
    return;
  }
  writeActiveIni(name);
  String json = "{\"ok\":true,\"active\":\"";
  json += name;
  json += "\"}";
  httpServer.send(200, "application/json", json);
}
#endif // USE_LITTLEFS || USE_SPIFFS

void handleStatus() {
  String json = "{\"wifi\":\"";
  json += (WiFi.status() == WL_CONNECTED) ? "connected" : "disconnected";
  json += "\",\"ip\":\"";
  json += WiFi.localIP().toString();
  json += "\",\"clients\":";
  json += wsServer.connectedClients();
  json += "}";
  httpServer.send(200, "application/json", json);
}

// ---------------------------------------------------------------------------
// WebSocket bridge — raw bytes between browser and ECU UART
// ---------------------------------------------------------------------------
void onWsEvent(uint8_t clientNum, WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      Serial.printf("[WS] client %u connected\n", clientNum);
      break;
    case WStype_TEXT:
    case WStype_BIN:
      if (length > 0) {
        ECU_SERIAL.write(payload, length);
        ECU_SERIAL.flush();
      }
      break;
    case WStype_DISCONNECTED:
      Serial.printf("[WS] client %u disconnected\n", clientNum);
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Setup / loop
// ---------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println();
  Serial.println("[ESP32 Tune] boot");

#if defined(USE_LITTLEFS) || defined(USE_SPIFFS)
  if (!FILESYSTEM.begin()) {
    Serial.println("[FS] mount failed — serving placeholder page");
  } else {
    Serial.println("[FS] mounted");
  }
#endif

  // UART ke ECU
  ECU_SERIAL.begin(ECU_BAUD, SERIAL_8N1, ECU_RX_PIN, ECU_TX_PIN);

  // WiFi station
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[WiFi] connecting to %s", WIFI_SSID);
  int tries = 0;
  while (WiFi.status() != WL_CONNECTED && tries < 60) {
    delay(500);
    Serial.print(".");
    tries++;
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[WiFi] Connected. IP: %s\n", WiFi.localIP().toString().c_str());
  } else {
    Serial.println("[WiFi] FAILED. Check SSID/password (STA mode).");
  }

  // HTTP
  httpServer.on("/", handleRoot);
  httpServer.on("/status", handleStatus);
  httpServer.on("/speeduino.ini", handleIni);
#if defined(USE_LITTLEFS) || defined(USE_SPIFFS)
  httpServer.on("/ini/list", handleIniList);
  httpServer.on("/ini/get", handleIniGet);
  httpServer.on("/ini/upload", HTTP_POST, handleIniUpload);
  httpServer.on("/ini/delete", handleIniDelete);
  httpServer.on("/ini/activate", handleIniActivate);
#endif
  httpServer.on("/assets.js.gz", handleGzAsset);
  httpServer.onNotFound([]() {
    String p = httpServer.uri();
    if (p.endsWith(".js") || p.endsWith(".css")) {
      handleGzAsset();
    } else {
      handleRoot(); // SPA fallback
    }
  });
  httpServer.begin();

  // WS
  wsServer.begin();
  wsServer.onEvent(onWsEvent);

  Serial.printf("[HTTP] http://%s/   [WS] ws://%s:8765\n",
                WiFi.localIP().toString().c_str(),
                WiFi.localIP().toString().c_str());
}

void loop() {
  httpServer.handleClient();
  wsServer.loop();

  // UART (dari ECU) -> WebSocket (ke browser) — transparent forward
  size_t avail = ECU_SERIAL.available();
  if (avail > 0) {
    size_t n = ECU_SERIAL.readBytes(uartBuffer, min(avail, UART_RX_BUF));
    if (n > 0) {
      wsServer.broadcastBIN(uartBuffer, n);
    }
  }
}
