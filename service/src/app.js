import { timingSafeEqual } from 'node:crypto'
import express from 'express'

/** Fixed-window counter, keyed per API key. */
export class RateLimiter {
  constructor(limit, windowMs) {
    this.limit = limit
    this.windowMs = windowMs
    this.hits = new Map()
  }

  allow(key, now = Date.now()) {
    const hits = (this.hits.get(key) ?? []).filter((t) => now - t <= this.windowMs)
    if (hits.length >= this.limit) {
      this.hits.set(key, hits)
      return false
    }
    hits.push(now)
    this.hits.set(key, hits)
    return true
  }
}

/**
 * Constant-time so a wrong key cannot be recovered by timing responses.
 * Length is still observable; keys are fixed-length in practice.
 */
function secureEquals(a, b) {
  if (typeof a !== 'string' || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

const fail = (res, status, error, message) => res.status(status).json({ error, message })

/**
 * @param {object} config
 * @param {Function} [config.fetchImpl] injected in tests to stub the ESP32
 * @param {Console} [config.logger]
 */
export function createApp(config) {
  const {
    apiKey,
    deviceKey,
    deviceUrl,
    deviceTimeoutMs = 5000,
    rateLimit = 6,
    rateWindowMs = 60_000,
    fetchImpl = globalThis.fetch,
    logger = console,
  } = config

  const limiter = new RateLimiter(rateLimit, rateWindowMs)
  const app = express()
  app.disable('x-powered-by')

  const authorize = (req, res, next) => {
    const supplied = req.get('X-API-Key')
    if (!supplied || !secureEquals(supplied, apiKey)) {
      logger.warn('request rejected: invalid api key')
      return fail(res, 401, 'unauthorized', 'Missing or invalid API key.')
    }
    next()
  }

  const callDevice = (path, init) =>
    fetchImpl(`${deviceUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(deviceTimeoutMs),
    })

  app.post('/wake-up', authorize, async (req, res) => {
    if (!limiter.allow(req.get('X-API-Key'))) {
      logger.warn('request rejected: rate limited')
      return fail(res, 429, 'rate_limited', 'Too many wake requests. Try again shortly.')
    }

    let response
    try {
      response = await callDevice('/trigger', {
        method: 'POST',
        headers: { 'X-Device-Key': deviceKey },
      })
    } catch (err) {
      logger.error(`wake failed at device hop: unreachable (${err.name})`)
      return fail(res, 502, 'device_unreachable', 'The ESP32 did not respond.')
    }

    if (response.status === 401) {
      logger.error('wake failed at device hop: device key mismatch')
      return fail(
        res,
        502,
        'device_key_mismatch',
        'The ESP32 rejected the device key. Service and firmware are out of sync.',
      )
    }

    if (response.status === 503) {
      logger.error('wake failed at device hop: BLE link down')
      return fail(res, 503, 'ble_link_down', 'The ESP32 has no Bluetooth connection to the MacBook.')
    }

    if (response.status !== 200) {
      logger.error(`wake failed at device hop: unexpected status ${response.status}`)
      return fail(res, 502, 'device_error', 'The ESP32 returned an unexpected response.')
    }

    logger.info('wake ok: keypress sent')
    // Deliberately does not claim the Mac woke — neither hop can observe that.
    res.json({ result: 'keypress_sent', detail: 'Keypress sent to the paired Mac.' })
  })

  app.get('/status', authorize, async (req, res) => {
    let response
    try {
      response = await callDevice('/status', { method: 'GET' })
    } catch {
      logger.error('status failed at device hop: unreachable')
      return fail(res, 502, 'device_unreachable', 'The ESP32 did not respond.')
    }

    if (response.status !== 200) {
      return fail(res, 502, 'device_error', 'The ESP32 returned an unexpected response.')
    }

    res.json({ device: await response.json() })
  })

  return app
}
