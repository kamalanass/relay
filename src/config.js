import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const env = process.env
const dataDir = path.resolve(env.DATA_DIR || './data')
fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true, mode: 0o700 })

const keyFile = path.join(dataDir, 'secret.key')
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 })

export const config = {
  port: Number(env.PORT || 8080),
  baseUrl: (env.BASE_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : 'http://localhost:8080')).replace(/\/+$/, ''),
  password: env.ADMIN_PASSWORD || '',
  reviewPassword: env.REVIEW_PASSWORD || '',
  clientId: env.GOOGLE_CLIENT_ID || '',
  clientSecret: env.GOOGLE_CLIENT_SECRET || '',
  contact: env.CONTACT_EMAIL || '',
  timezone: env.TIMEZONE || 'Africa/Casablanca',
  dataDir,
  mediaDir: path.join(dataDir, 'media'),
  key: Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex'),
  maxBytes: Number(env.MAX_VIDEO_GB || 20) * 1024 ** 3,
  allowPrivateSources: env.ALLOW_PRIVATE_SOURCES === 'true',
  workerMs: Number(env.WORKER_INTERVAL_MS || 15000),
  lockAfterMs: Number(env.LOCK_CHECK_MS || 20 * 60000),
  buffer: { key: (env.BUFFER_API_KEY || '').trim(), api: env.BUFFER_API_URL || 'https://api.buffer.com', pollMs: Number(env.TIKTOK_POLL_MS || 60000), statsMs: Number(env.TIKTOK_STATS_MS || 3600000) },
  google: {
    auth: env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    token: env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    revoke: env.GOOGLE_REVOKE_URL || 'https://oauth2.googleapis.com/revoke',
    api: env.GOOGLE_API_URL || 'https://www.googleapis.com',
    analytics: env.GOOGLE_ANALYTICS_URL || 'https://youtubeanalytics.googleapis.com'
  }
}

export function assertConfig() {
  if (config.password.length < 12) throw new Error('ADMIN_PASSWORD must be set and at least 12 characters long')
  if (config.reviewPassword && (config.reviewPassword.length < 12 || config.reviewPassword === config.password)) throw new Error('REVIEW_PASSWORD must be at least 12 characters long and different from ADMIN_PASSWORD')
  const url = new URL(config.baseUrl)
  const local = ['localhost', '127.0.0.1'].includes(url.hostname)
  if (url.protocol !== 'https:' && !local) throw new Error('BASE_URL must use https')
}
