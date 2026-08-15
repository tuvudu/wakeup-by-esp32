/** Service tests with the ESP32 stubbed — no hardware required. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createApp } from '../src/app.js'

const API_KEY = 'test-api-key-0000000000000000000'
const DEVICE_KEY = 'test-device-key-00000000000000000'

/** Collects log lines so tests can assert secrets never reach them. */
function recordingLogger() {
  const lines = []
  const push = (...args) => lines.push(args.join(' '))
  return { lines, info: push, warn: push, error: push, log: push }
}

const okDevice = (url) =>
  url.endsWith('/status')
    ? new Response(
        JSON.stringify({
          wifi: { connected: true, ip: '192.0.2.10', rssi: -50 },
          ble: { bonded: true, connected: true },
          uptimeMs: 1000,
          lastKeystrokeAgoMs: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    : new Response(JSON.stringify({ result: 'keypress_sent' }), { status: 200 })

const deviceReturning = (status, body) => () =>
  new Response(JSON.stringify(body), { status })

/** Runs the app on an ephemeral port. Returns a request helper and call log. */
async function withServer(deviceHandler, overrides, fn) {
  const calls = []
  const logger = recordingLogger()

  const app = createApp({
    apiKey: API_KEY,
    deviceKey: DEVICE_KEY,
    deviceUrl: 'http://192.0.2.10',
    logger,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      const result = deviceHandler(url, init)
      if (result instanceof Error) throw result
      return result
    },
    ...overrides,
  })

  const server = app.listen(0)
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const call = (path, { method = 'POST', key } = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: key ? { 'X-API-Key': key } : {},
    })

  try {
    await fn({ call, calls, logger })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('valid key triggers the device', async () => {
  await withServer(okDevice, {}, async ({ call, calls }) => {
    const res = await call('/wake-up', { key: API_KEY })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).result, 'keypress_sent')
    assert.equal(calls.length, 1)
    assert.ok(calls[0].url.endsWith('/trigger'))
    assert.equal(calls[0].init.headers['X-Device-Key'], DEVICE_KEY)
  })
})

test('response does not claim the Mac woke', async () => {
  await withServer(okDevice, {}, async ({ call }) => {
    const body = await (await call('/wake-up', { key: API_KEY })).json()
    const text = Object.values(body).join(' ').toLowerCase()
    assert.ok(!text.includes('woke'))
    assert.ok(!text.includes('awake'))
  })
})

test('missing key is rejected without touching the device', async () => {
  await withServer(okDevice, {}, async ({ call, calls }) => {
    assert.equal((await call('/wake-up')).status, 401)
    assert.equal(calls.length, 0)
  })
})

test('wrong key is rejected without touching the device', async () => {
  await withServer(okDevice, {}, async ({ call, calls }) => {
    assert.equal((await call('/wake-up', { key: 'nope' })).status, 401)
    assert.equal(calls.length, 0)
  })
})

test('rate limit blocks a burst', async () => {
  await withServer(okDevice, { rateLimit: 2 }, async ({ call, calls }) => {
    for (let i = 0; i < 2; i++) {
      assert.equal((await call('/wake-up', { key: API_KEY })).status, 200)
    }
    const res = await call('/wake-up', { key: API_KEY })
    assert.equal(res.status, 429)
    assert.equal((await res.json()).error, 'rate_limited')
    // The throttled request never reached the device.
    assert.equal(calls.length, 2)
  })
})

test('device unreachable maps to 502', async () => {
  const unreachable = () => Object.assign(new Error('refused'), { name: 'TypeError' })
  await withServer(unreachable, {}, async ({ call }) => {
    const res = await call('/wake-up', { key: API_KEY })
    assert.equal(res.status, 502)
    assert.equal((await res.json()).error, 'device_unreachable')
  })
})

test('device key mismatch maps to 502', async () => {
  await withServer(deviceReturning(401, { error: 'invalid_device_key' }), {}, async ({ call }) => {
    const res = await call('/wake-up', { key: API_KEY })
    assert.equal(res.status, 502)
    assert.equal((await res.json()).error, 'device_key_mismatch')
  })
})

test('BLE down maps to 503', async () => {
  await withServer(deviceReturning(503, { error: 'ble_not_connected' }), {}, async ({ call }) => {
    const res = await call('/wake-up', { key: API_KEY })
    assert.equal(res.status, 503)
    assert.equal((await res.json()).error, 'ble_link_down')
  })
})

test('unexpected device status maps to 502', async () => {
  await withServer(deviceReturning(500, { error: 'boom' }), {}, async ({ call }) => {
    const res = await call('/wake-up', { key: API_KEY })
    assert.equal(res.status, 502)
    assert.equal((await res.json()).error, 'device_error')
  })
})

test('status proxies device health', async () => {
  await withServer(okDevice, {}, async ({ call }) => {
    const res = await call('/status', { method: 'GET', key: API_KEY })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).device.ble.bonded, true)
  })
})

test('status requires an api key', async () => {
  await withServer(okDevice, {}, async ({ call, calls }) => {
    assert.equal((await call('/status', { method: 'GET' })).status, 401)
    assert.equal(calls.length, 0)
  })
})

test('secrets never appear in logs', async () => {
  await withServer(okDevice, {}, async ({ call, logger }) => {
    await call('/wake-up', { key: API_KEY })
    await call('/wake-up', { key: 'wrong-key' })
    const logged = logger.lines.join('\n')
    assert.ok(!logged.includes(API_KEY))
    assert.ok(!logged.includes(DEVICE_KEY))
  })
})
