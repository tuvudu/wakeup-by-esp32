#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <esp_gap_ble_api.h>

#include "config.h"
#include "secrets.h"

BleKeyboard bleKeyboard(BLE_DEVICE_NAME, BLE_MANUFACTURER, 100);
WebServer server(HTTP_PORT);

static unsigned long lastKeystrokeMs = 0;
static unsigned long lastWifiCheckMs = 0;
static bool wifiWasConnected = false;

// Compares in constant time so a wrong key cannot be recovered by timing the
// response. Length is still observable; the key is fixed-length in practice.
static bool secureEquals(const String &a, const char *b) {
  size_t bLen = strlen(b);
  if (a.length() != bLen) {
    return false;
  }
  uint8_t diff = 0;
  for (size_t i = 0; i < bLen; i++) {
    diff |= (uint8_t)a[i] ^ (uint8_t)b[i];
  }
  return diff == 0;
}

static bool bleBonded() {
  return esp_ble_get_bond_device_num() > 0;
}

// Forgets every bonded host. macOS must also be told to forget the device —
// a bond is two-sided, and clearing only one end leaves the Mac refusing to
// re-pair with what it still thinks is a known device.
static void clearBonds() {
  int count = esp_ble_get_bond_device_num();
  if (count <= 0) {
    Serial.println("[ble] no bonds stored");
    return;
  }

  esp_ble_bond_dev_t *devices = (esp_ble_bond_dev_t *)malloc(sizeof(esp_ble_bond_dev_t) * count);
  if (devices == nullptr) {
    Serial.println("[ble] out of memory reading bond list");
    return;
  }

  esp_ble_get_bond_device_list(&count, devices);
  for (int i = 0; i < count; i++) {
    esp_ble_remove_bond_device(devices[i].bd_addr);
  }
  free(devices);

  Serial.printf("[ble] removed %d bond(s)\n", count);
  Serial.println("[ble] now forget \"" BLE_DEVICE_NAME "\" in macOS Bluetooth settings, then pair again");
}

// Emits the configured keystroke. Returns false when there is no BLE
// connection to deliver it over — the caller must not report success.
static bool sendWakeKey() {
  if (!bleKeyboard.isConnected()) {
    return false;
  }
  bleKeyboard.press(WAKE_KEYCODE);
  delay(WAKE_KEY_HOLD_MS);
  bleKeyboard.release(WAKE_KEYCODE);
  lastKeystrokeMs = millis();
  return true;
}

static String statusJson() {
  String json = "{";

  json += "\"wifi\":{";
  json += "\"connected\":" + String(WiFi.status() == WL_CONNECTED ? "true" : "false");
  json += ",\"mac\":\"" + WiFi.macAddress() + "\"";
  json += ",\"ip\":\"" + WiFi.localIP().toString() + "\"";
  json += ",\"rssi\":" + String(WiFi.RSSI());
  json += "},";

  json += "\"ble\":{";
  json += "\"bonded\":" + String(bleBonded() ? "true" : "false");
  json += ",\"connected\":" + String(bleKeyboard.isConnected() ? "true" : "false");
  json += "},";

  json += "\"uptimeMs\":" + String(millis()) + ",";

  // No RTC and no guaranteed NTP access, so this is reported relative to now.
  // The service stamps wall-clock time when it reads this.
  if (lastKeystrokeMs == 0) {
    json += "\"lastKeystrokeAgoMs\":null";
  } else {
    json += "\"lastKeystrokeAgoMs\":" + String(millis() - lastKeystrokeMs);
  }

  json += "}";
  return json;
}

static void handleTrigger() {
  if (!secureEquals(server.header("X-Device-Key"), DEVICE_KEY)) {
    Serial.println("[http] /trigger rejected: bad device key");
    server.send(401, "application/json", "{\"error\":\"invalid_device_key\"}");
    return;
  }

  if (!sendWakeKey()) {
    Serial.println("[http] /trigger failed: no BLE connection");
    server.send(503, "application/json", "{\"error\":\"ble_not_connected\"}");
    return;
  }

  Serial.println("[http] /trigger: keypress sent");
  server.send(200, "application/json", "{\"result\":\"keypress_sent\"}");
}

static void handleStatus() {
  server.send(200, "application/json", statusJson());
}

static void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);

  // The station MAC — what a router DHCP reservation needs.
  Serial.printf("[wifi] MAC %s\n", WiFi.macAddress().c_str());

#if USE_STATIC_IP
  if (!WiFi.config(IPAddress(STATIC_IP), IPAddress(STATIC_GATEWAY), IPAddress(STATIC_SUBNET),
                   IPAddress(STATIC_DNS))) {
    Serial.println("[wifi] static IP config rejected, falling back to DHCP");
  }
#endif

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[wifi] connecting to %s\n", WIFI_SSID);
}

// Serial commands exist so the BLE path can be exercised with no network at
// all — the first bring-up step, and the fastest way to isolate a failure.
static void handleSerialCommand() {
  String line = Serial.readStringUntil('\n');
  line.trim();

  if (line == "wake") {
    if (sendWakeKey()) {
      Serial.println("[serial] keypress sent");
    } else {
      Serial.println("[serial] failed: no BLE connection");
    }
  } else if (line == "status") {
    Serial.println(statusJson());
  } else if (line == "unpair") {
    clearBonds();
  } else if (line.length() > 0) {
    Serial.println("[serial] commands: wake | status | unpair");
  }
}

void setup() {
  Serial.begin(115200);
  Serial.println();
  Serial.println("[boot] wake-up-by-esp32");

  bleKeyboard.begin();
  Serial.printf("[ble] advertising as \"%s\"\n", BLE_DEVICE_NAME);

  connectWifi();

  // WebServer only exposes headers it was told to collect.
  const char *headers[] = {"X-Device-Key"};
  server.collectHeaders(headers, 1);

  server.on("/trigger", HTTP_POST, handleTrigger);
  server.on("/status", HTTP_GET, handleStatus);
  server.begin();
  Serial.printf("[http] listening on port %d\n", HTTP_PORT);

  Serial.println("[serial] commands: wake | status | unpair");
}

void loop() {
  // Nothing here blocks: BLE reconnection is driven by the stack in the
  // background, so HTTP stays responsive even while BLE is down.
  server.handleClient();

  if (Serial.available()) {
    handleSerialCommand();
  }

  // Announce the address on every transition into connected — this is how you
  // find the device the first time, and after the lease ever changes.
  bool wifiConnected = WiFi.status() == WL_CONNECTED;
  if (wifiConnected && !wifiWasConnected) {
    Serial.printf("[wifi] connected, IP %s\n", WiFi.localIP().toString().c_str());
    Serial.printf("[http] curl -X POST -H \"X-Device-Key: ...\" http://%s/trigger\n",
                  WiFi.localIP().toString().c_str());
  }
  wifiWasConnected = wifiConnected;

  unsigned long now = millis();
  if (now - lastWifiCheckMs >= WIFI_CHECK_INTERVAL_MS) {
    lastWifiCheckMs = now;
    if (!wifiConnected) {
      Serial.println("[wifi] disconnected, reconnecting");
      WiFi.reconnect();
    }
  }
}
