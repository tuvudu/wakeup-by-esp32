// Non-secret configuration. Secrets live in secrets.h (gitignored).
#pragma once

#include <BleKeyboard.h>

// Shown in the macOS Bluetooth device list during pairing.
#define BLE_DEVICE_NAME "ESP32 Wake Key"
#define BLE_MANUFACTURER "wake-up-by-esp32"

// The key emitted to wake the Mac.
//
// KEY_LEFT_SHIFT is the default: it has no binding in macOS, so it wakes the
// display without activating whatever has focus on an already-unlocked Mac.
// Verified by hand on the target MacBook before this firmware was written.
//
// KEY_F13 is the documented fallback — also unbound in macOS, but a regular
// keycode rather than a modifier.
#define WAKE_KEYCODE KEY_LEFT_SHIFT

// How long the key is held before release.
#define WAKE_KEY_HOLD_MS 50

#define HTTP_PORT 80

// Static IP, off by default.
//
// A DHCP reservation on the router is usually the better choice — one source
// of truth, changeable without a reflash. Set this to 1 only if you would
// rather the device not depend on the router at all. Changing the address then
// means re-flashing, and nothing stops you colliding with the DHCP pool.
#define USE_STATIC_IP 0
#define STATIC_IP 192, 168, 1, 50
#define STATIC_GATEWAY 192, 168, 1, 1
#define STATIC_SUBNET 255, 255, 255, 0
#define STATIC_DNS 1, 1, 1, 1

// How often to re-check that WiFi is still associated.
#define WIFI_CHECK_INTERVAL_MS 10000
