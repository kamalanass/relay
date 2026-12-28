import crypto from 'node:crypto'
import { config } from './config.js'
import { get, run, all, issueToken, readToken, dropToken, sha } from './db.js'
import { fail } from './errors.js'
import { InvalidGrantError, InvalidTokenError, InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js'

const HOUR = 3600
const DAY = 86400
const attempts = new Map()

const same = (value, secret) => crypto.timingSafeEqual(Buffer.from(sha(String(value || ''))), Buffer.from(sha(secret)))

export function checkPassword(ip, value, allowReview = false) {
  const entry = attempts.get(ip)
  if (entry && entry.count >= 8 && entry.until > Date.now()) throw fail(429, 'Too many attempts. Wait 15 minutes.')
  const role = same(value, config.password) ? 'owner' : allowReview && config.reviewPassword && same(value, config.reviewPassword) ? 'review' : null
  if (role) {
    attempts.delete(ip)
    return role
  }
  if (attempts.size > 10000) attempts.clear()
  attempts.set(ip, { count: entry && entry.until > Date.now() ? entry.count + 1 : 1, until: Date.now() + 15 * 60000 })
  return null
}

export const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => {
  const i = c.indexOf('=')
  return i < 0 ? ['', ''] : [c.slice(0, i).trim(), c.slice(i + 1).trim()]
}))

const secure = config.baseUrl.startsWith('https:')
export const cookieOptions = { httpOnly: true, sameSite: 'lax', secure, path: '/' }

export function login(res, role) {
  res.cookie('relay_session', issueToken('session', 30 * DAY, null, { role }), { ...cookieOptions, maxAge: 30 * DAY * 1000 })
}

export const roleOf = req => {
  const session = readToken('session', cookies(req).relay_session)
  if (!session) return null
  if (session.data?.role !== 'review') return 'owner'
  return config.reviewPassword ? 'review' : null
}

export function requireSession(req, res, next) {
  req.role = roleOf(req)
  if (!req.role) throw fail(401, 'Sign in first')
  if (req.role === 'review' && req.method !== 'GET' && req.path !== '/logout') throw fail(403, 'This reviewer account is view only')
  if (req.method !== 'GET' && req.headers['x-relay'] !== '1') throw fail(403, 'Missing request header')
  next()
}

const allowed = uri => {
  const url = new URL(uri)
  if (['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'].includes(uri)) return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

const escape = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

export function approvalPage(ticket, name, host, error = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to Relay</title><link rel="stylesheet" href="/style.css"></head><body class="gate"><main class="gate-box">
<p class="brand">Relay</p><h1>Allow ${escape(name)} to use your channels?</h1>
<p>It will be able to read your analytics and create, edit or cancel scheduled videos. You will be sent back to <b>${escape(host)}</b>.</p>
<form method="post" action="/oauth/approve"><input type="hidden" name="ticket" value="${escape(ticket)}">
<label>Your Relay password<input type="password" name="password" autocomplete="current-password" autofocus required></label>
${error ? `<p class="error" role="alert">${escape(error)}</p>` : ''}<button class="primary">Allow access</button></form></main></body></html>`
}

function tokensFor(clientId) {
  return {
    access_token: issueToken('access', HOUR, clientId),
    refresh_token: issueToken('refresh', 90 * DAY, clientId),
    token_type: 'bearer', expires_in: HOUR, scope: 'relay'
  }
}

export const provider = {
  clientsStore: {
    getClient(id) {
      const row = get('SELECT data FROM oauth_clients WHERE id=?', id)
      return row ? JSON.parse(row.data) : undefined
    },
    registerClient(client) {
      if (!client.redirect_uris?.length || !client.redirect_uris.every(uri => allowed(String(uri)))) {
        throw new InvalidClientMetadataError('Redirect address not allowed')
      }
      if (all('SELECT id FROM oauth_clients').length >= 200) {
        run(`DELETE FROM oauth_clients WHERE id NOT IN (SELECT client_id FROM tokens WHERE client_id IS NOT NULL)`)
      }
      const full = { ...client, client_id: client.client_id || crypto.randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) }
      run('INSERT INTO oauth_clients VALUES (?,?,?)', full.client_id, JSON.stringify(full), Date.now())
      return full
    }
  },
  async authorize(client, params, res) {
    const name = client.client_name || 'This app'
    const ticket = issueToken('ticket', 900, client.client_id, {
      name, redirect: params.redirectUri, state: params.state, challenge: params.codeChallenge
    })
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.send(approvalPage(ticket, name, new URL(params.redirectUri).host))
  },
  async challengeForAuthorizationCode(client, code) {
    const row = readToken('code', code)
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError('Invalid code')
    return row.data.challenge
  },
  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    const row = readToken('code', code)
    if (!row || row.client_id !== client.client_id || (redirectUri && redirectUri !== row.data.redirect)) throw new InvalidGrantError('Invalid code')
    dropToken(code)
    return tokensFor(client.client_id)
  },
  async exchangeRefreshToken(client, token) {
    const row = readToken('refresh', token)
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError('Invalid refresh token')
    run('UPDATE tokens SET expires_at=min(expires_at, ?) WHERE hash=?', Date.now() + 60000, sha(token))
    return tokensFor(client.client_id)
  },
  async verifyAccessToken(token) {
    const row = readToken('access', token)
    if (!row) throw new InvalidTokenError('Expired or unknown token')
    return { token, clientId: row.client_id, scopes: ['relay'], expiresAt: Math.floor(row.expires_at / 1000) }
  },
  async revokeToken(client, { token }) {
    run('DELETE FROM tokens WHERE hash=? AND client_id=?', sha(token), client.client_id)
  }
}

export function approve(ticket) {
  const row = readToken('ticket', ticket)
  if (!row) throw fail(400, 'This request expired. Start again from Claude.')
  dropToken(ticket)
  const url = new URL(row.data.redirect)
  url.searchParams.set('code', issueToken('code', 120, row.client_id, row.data))
  if (row.data.state) url.searchParams.set('state', row.data.state)
  return url.toString()
}

export const connectedApps = () => all(`SELECT c.id, c.data, max(t.expires_at) AS until FROM oauth_clients c
  JOIN tokens t ON t.client_id=c.id AND t.kind='refresh' AND t.expires_at>? GROUP BY c.id`, Date.now())
  .map(r => ({ id: r.id, name: JSON.parse(r.data).client_name || 'Unnamed app', connected_at: JSON.parse(r.data).client_id_issued_at * 1000 }))

export function disconnectApp(id) {
  run('DELETE FROM tokens WHERE client_id=?', id)
  run('DELETE FROM oauth_clients WHERE id=?', id)
}
