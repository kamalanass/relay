import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { config } from './config.js'

const db = new DatabaseSync(path.join(config.dataDir, 'relay.db'))

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, handle TEXT, thumb TEXT, uploads TEXT,
  refresh_token TEXT NOT NULL, timezone TEXT NOT NULL, made_for_kids INTEGER NOT NULL DEFAULT 0,
  needs_reconnect INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]', category_id TEXT NOT NULL DEFAULT '24',
  source_type TEXT NOT NULL, source TEXT NOT NULL, video_id TEXT, thumbnail_url TEXT,
  publish_at TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'public',
  made_for_kids INTEGER NOT NULL DEFAULT 0, synthetic INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL, message TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_try TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS posts_status ON posts(status, publish_at);
CREATE TABLE IF NOT EXISTS tiktoks (
  id TEXT PRIMARY KEY, post_id TEXT, caption TEXT NOT NULL, source_type TEXT NOT NULL, source TEXT NOT NULL,
  publish_at TEXT NOT NULL, timezone TEXT NOT NULL, synthetic INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
  buffer_id TEXT, url TEXT, message TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_try TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tiktoks_status ON tiktoks(status, publish_at);
CREATE INDEX IF NOT EXISTS tiktoks_post ON tiktoks(post_id);
CREATE TABLE IF NOT EXISTS tiktok_stats (
  tiktok_id TEXT NOT NULL, day TEXT NOT NULL, updated_at TEXT NOT NULL, views INTEGER NOT NULL, likes INTEGER NOT NULL,
  comments INTEGER NOT NULL, shares INTEGER NOT NULL, watch_seconds REAL NOT NULL, watch_minutes REAL NOT NULL,
  PRIMARY KEY (tiktok_id, day)
);
CREATE TABLE IF NOT EXISTS competitors (
  channel_id TEXT NOT NULL, yt_id TEXT NOT NULL, title TEXT NOT NULL, handle TEXT, thumb TEXT, uploads TEXT,
  PRIMARY KEY (channel_id, yt_id)
);
DROP TABLE IF EXISTS snapshots;
CREATE TABLE IF NOT EXISTS oauth_clients (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT, data TEXT, expires_at INTEGER NOT NULL
);
`)

const cache = new Map()
const stmt = sql => {
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql))
  return cache.get(sql)
}

export const all = (sql, ...args) => stmt(sql).all(...args).map(row => ({ ...row }))
export const get = (sql, ...args) => {
  const row = stmt(sql).get(...args)
  return row ? { ...row } : null
}
export const run = (sql, ...args) => stmt(sql).run(...args)

export const now = () => new Date().toISOString()
export const uid = () => crypto.randomBytes(8).toString('hex')
export const sha = value => crypto.createHash('sha256').update(value).digest('hex')

export function encrypt(text) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', config.key, iv)
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}

export function decrypt(value) {
  const raw = Buffer.from(value, 'base64')
  const decipher = crypto.createDecipheriv('aes-256-gcm', config.key, raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}

export function issueToken(kind, seconds, clientId = null, data = null) {
  const token = crypto.randomBytes(32).toString('base64url')
  run('INSERT INTO tokens VALUES (?,?,?,?,?)', sha(token), kind, clientId, data ? JSON.stringify(data) : null, Date.now() + seconds * 1000)
  return token
}

export function readToken(kind, token) {
  if (!token) return null
  const row = get('SELECT * FROM tokens WHERE hash=? AND kind=? AND expires_at>?', sha(token), kind, Date.now())
  return row ? { ...row, data: row.data ? JSON.parse(row.data) : null } : null
}

export const dropToken = token => run('DELETE FROM tokens WHERE hash=?', sha(token))
export const purgeTokens = () => run('DELETE FROM tokens WHERE expires_at<?', Date.now())
