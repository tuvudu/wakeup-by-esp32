import { createApp } from './app.js'

function required(name) {
  const value = process.env[name]
  if (!value) {
    console.error(`${name} is not set`)
    process.exit(1)
  }
  return value
}

const port = Number(process.env.PORT ?? 8000)
const deviceUrl = (process.env.WAKE_DEVICE_URL ?? 'http://192.168.1.50').replace(/\/$/, '')

const app = createApp({
  apiKey: required('WAKE_API_KEY'),
  deviceKey: required('WAKE_DEVICE_KEY'),
  deviceUrl,
  deviceTimeoutMs: Number(process.env.WAKE_DEVICE_TIMEOUT_MS ?? 5000),
  rateLimit: Number(process.env.WAKE_RATE_LIMIT ?? 6),
  rateWindowMs: Number(process.env.WAKE_RATE_WINDOW_MS ?? 60_000),
})

app.listen(port, '0.0.0.0', () => {
  console.log(`wake service up on :${port}, device=${deviceUrl}`)
})
