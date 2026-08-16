# wake-up-by-esp32

Wake a sleeping MacBook with an HTTP request. An ESP32 pretends to be a bonded
Bluetooth keyboard and presses one harmless key on demand.

A sleeping Mac has no reachable network stack, so nothing on the LAN can address
it. macOS does honour wake events from a bonded Bluetooth HID keyboard — that is
the entire trick.

```
  client (phone / laptop, anywhere on the tailnet)
        │  POST https://<lxc>.ts.net/wake-up
        │  X-API-Key: <key>
        ▼
  ┌───────────────────────────────────┐
  │ Proxmox LXC "wakeup-api"          │
  │   tailscaled  ── tailscale serve  │  ← TLS terminates here
  │   Express in Docker: auth, limit  │
  └───────────────┬───────────────────┘
                  │ LAN  POST http://192.168.x.x/trigger
                  │      X-Device-Key: <shared>
  ┌───────────────▼───────────────────┐
  │ ESP32-WROOM-32                    │
  │   WiFi STA (static DHCP lease)    │
  │   HTTP server: /trigger, /status  │
  │   BLE HID keyboard, bonded        │
  └───────────────┬───────────────────┘
                  │ BLE HID: Left Shift, press + release
  ┌───────────────▼───────────────────┐
  │ MacBook (asleep) ──▶ wakes        │
  └───────────────────────────────────┘
```

The ESP32 never joins the tailnet — there is no practical Tailscale client for
it. The LXC is the only tailnet-facing component.

## Layout

```
firmware/   PlatformIO project — BLE keyboard + WiFi + HTTP
service/    Node/Express app — the tailnet-facing API, runs in Docker
openspec/   specs and change proposals
```

## Prerequisites

**macOS:** System Settings → Bluetooth → Advanced → *Allow Bluetooth devices to
wake this computer* must be enabled. Without it nothing here works.

**Wi-Fi:** the ESP32-WROOM-32 has a 2.4GHz radio only, and does not support
WPA3-only networks. The SSID must be reachable on 2.4GHz.

**Power:** the ESP32 must run from a wall adapter. Powering it from the
MacBook's USB port means the Mac cuts power when it sleeps, killing the very
device meant to wake it.

## Setup

### 1. Firmware

```bash
cp firmware/src/secrets.h.example firmware/src/secrets.h
# fill in WIFI_SSID, WIFI_PASSWORD, DEVICE_KEY
pio run -t upload -d firmware
pio device monitor -d firmware
```

`secrets.h` is gitignored. Generate the device key with `openssl rand -hex 32`.

On boot the device prints its station MAC and, once associated, its IP:

```
[wifi] MAC 24:6f:28:ab:cd:ef
[wifi] connected, IP 192.168.1.87
```

Use that MAC for a DHCP reservation on the router. If you would rather the
device not depend on the router at all, set `USE_STATIC_IP 1` in
`firmware/src/config.h` and fill in the address, gateway, subnet, and DNS. A
reservation is usually the better choice — one source of truth, and changing it
later doesn't mean re-flashing.

### 2. Pairing

1. Power the ESP32. It advertises as **ESP32 Wake Key**.
2. On the Mac: System Settings → Bluetooth → connect to it.
3. Confirm with `status` on the serial console — `ble.bonded` and
   `ble.connected` should both be true.
4. Power-cycle the ESP32 and check it reconnects on its own.

The bond lives in the ESP32's NVS. **`esptool erase_flash` destroys it** — after
a full erase you must remove the device in macOS Bluetooth settings and pair
again. A normal `pio run -t upload` does not erase it.

### 3. Verify Bluetooth before touching the network

With the serial monitor open:

```
wake      → emits the configured keystroke
status    → prints WiFi / BLE / MAC / uptime as JSON
unpair    → forgets all BLE bonds, so you can pair fresh
```

`unpair` clears only the ESP32's side. A bond is two-sided — also remove the
device in macOS Bluetooth settings, or the Mac will refuse to re-pair with what
it still considers a known device.

Sleep the Mac, type `wake`, watch it come back. This proves the Bluetooth half
with no network involved and is the fastest way to isolate a failure later.

### 4. Service

Runs in Docker on the Proxmox LXC.

```bash
cd service
cp .env.example .env      # fill in keys and the ESP32 address
docker compose up -d
```

`WAKE_DEVICE_KEY` must match `DEVICE_KEY` in the firmware.

**Docker inside an LXC** needs nesting enabled on the container — in Proxmox,
Options → Features → *Nesting*. Without it the daemon will not start.

Locally, without Docker:

```bash
npm install
npm test              # 12 tests, no hardware needed
npm start
```

## API

### `POST /wake-up`

Header: `X-API-Key: <key>`

| Status | Body `error` | Meaning |
|---|---|---|
| 200 | — | Keypress sent to the paired Mac |
| 401 | `unauthorized` | Missing or wrong API key |
| 429 | `rate_limited` | Too many requests in the window |
| 502 | `device_unreachable` | ESP32 did not respond |
| 502 | `device_key_mismatch` | ESP32 rejected the device key |
| 502 | `device_error` | ESP32 returned something unexpected |
| 503 | `ble_link_down` | ESP32 has no Bluetooth connection to the Mac |

A 200 means **the keypress was sent**, not that the Mac woke. Neither the
service nor the ESP32 can observe whether macOS honoured the wake event — only a
human looking at the screen can confirm that.

### `GET /status`

Header: `X-API-Key: <key>`. Proxies the ESP32's health.

```json
{
  "device": {
    "wifi": {"connected": true, "ip": "192.168.1.50", "rssi": -52},
    "ble": {"bonded": true, "connected": true},
    "uptimeMs": 812345,
    "lastKeystrokeAgoMs": 4120
  }
}
```

`lastKeystrokeAgoMs` is relative because the ESP32 has no RTC and no guaranteed
NTP access. It is `null` if no keystroke has been sent since boot.

### Device endpoints (LAN only)

`POST /trigger` and `GET /status` on the ESP32, authenticated with
`X-Device-Key`. Not intended to be called directly except when debugging.

## Runbook

Read `/status` first — it tells you which hop broke.

| Symptom | Meaning | Fix |
|---|---|---|
| `502 device_unreachable` | ESP32 off, crashed, or moved IP | Check power; confirm the DHCP reservation |
| `502 device_key_mismatch` | Service and firmware keys diverged | Re-sync `WAKE_DEVICE_KEY` and `DEVICE_KEY` |
| `503 ble_link_down` | ESP32 alive, Bluetooth is not | Check `ble.bonded` below |
| `ble.bonded: false` | Bond is gone | Re-pair (see Pairing) |
| `ble.bonded: true, connected: false` | Bond intact, link dropped | Range or interference; it should recover on its own |
| 200 but the Mac stays asleep | Keypress sent, macOS ignored it | Check the Bluetooth wake setting; check lid position |
| `wifi.connected: false` | ESP32 off the network | Check the SSID is 2.4GHz and not WPA3-only |

If `wake` over serial works but HTTP does not, the fault is in the network
layer. If serial `wake` also fails, it is Bluetooth.

## Security

The ESP32's LAN endpoint is plaintext HTTP with a shared key — sniffable and
replayable by anything already on that network. This is accepted for a home lab
and deliberately bounded: the keystroke is Left Shift, which has no binding in
macOS, so a replayed request can only wake the display and never enter text.

The wake keystroke is configurable in `firmware/src/config.h`. `KEY_F13` is the
documented fallback. Avoid `KEY_ENTER` — on an unlocked, screen-asleep Mac it
confirms whatever dialog has focus, and the request is fired blind.

If the ESP32 ever moves to a less trusted network, add HMAC with a nonce, or
switch the device link to outbound MQTT.
