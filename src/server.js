import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import { config, assertConfig } from './config.js'
import { run, now, encrypt, readToken, dropToken } from './db.js'
import { fail } from './errors.js'
import * as auth from './auth.js'
import * as service from './service.js'
import * as yt from './youtube.js'
import * as tiktok from './tiktok.js'
import { analytics as tiktokAnalytics } from './tiktok-stats.js'
import { save, mediaPath } from './media.js'
import { pages } from './pages.js'
import { handleMcp } from './mcp.js'
import { startWorker, tick } from './worker.js'

assertConfig()
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const mcpUrl = new URL(`${config.baseUrl}/mcp`)
const app = express()
app.disable('x-powered-by')
app.set('trust proxy', 'loopback, uniquelocal, 100.64.0.0/10')

app.use((req, res, next) => {
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'same-origin')
  res.setHeader('x-frame-options', 'DENY')
  res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
  next()
})

app.get('/health', (req, res) => res.json({ ok: true }))
for (const [url, page] of Object.entries(pages)) app.get(url, (req, res) => res.type('html').send(page()))
app.use(mcpAuthRouter({ provider: auth.provider, issuerUrl: new URL(config.baseUrl), resourceServerUrl: mcpUrl, resourceName: 'Relay', scopesSupported: ['relay'] }))

app.post('/oauth/approve', express.urlencoded({ extended: false }), (req, res) => {
  const row = readToken('ticket', req.body.ticket)
  if (!row) throw fail(400, 'This request expired. Start again from Claude.')
  const retry = message => res.status(401).send(auth.approvalPage(req.body.ticket, row.data.name, new URL(row.data.redirect).host, message))
  try {
    if (!auth.checkPassword(req.ip, req.body.password)) return retry('Wrong password.')
  } catch (error) {
    return retry(error.message)
  }
  res.redirect(auth.approve(req.body.ticket))
})

app.put('/upload/:token', async (req, res) => {
  const row = readToken('upload', req.params.token)
  if (!row) throw fail(404, 'This upload link expired or was already used')
  dropToken(req.params.token)
  await save(req, row.data.file_id)
  res.json({ file_id: row.data.file_id })
})

app.get('/media/:token/video.mp4', (req, res, next) => {
  const row = readToken('media', req.params.token)
  if (!row) throw fail(404, 'This link expired')
  res.sendFile(mediaPath(row.data.file), { dotfiles: 'allow', cacheControl: false, headers: { 'content-type': 'video/mp4', 'cache-control': 'private, no-store' } }, error => {
    if (error && !res.headersSent) next(fail(404, 'This video is no longer available'))
  })
})

const bearer = requireBearerAuth({ verifier: auth.provider, requiredScopes: ['relay'], resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) })
app.post('/mcp', bearer, express.json({ limit: '2mb' }), handleMcp)
app.all('/mcp', bearer, (req, res) => res.status(405).set('allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }))

app.get('/connect/google', (req, res) => {
  if (auth.roleOf(req) !== 'owner') return res.redirect('/')
  if (!config.clientId || !config.clientSecret) throw fail(400, 'Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the .env file, then restart Relay')
  const state = crypto.randomBytes(16).toString('hex')
  res.cookie('relay_state', state, { ...auth.cookieOptions, maxAge: 600000 })
  const url = new URL(config.google.auth)
  for (const [key, value] of Object.entries({
    client_id: config.clientId, redirect_uri: `${config.baseUrl}/connect/google/callback`, response_type: 'code',
    scope: yt.SCOPES.join(' '), access_type: 'offline', prompt: 'consent select_account', state
  })) url.searchParams.set(key, value)
  res.redirect(url.toString())
})

app.get('/connect/google/callback', async (req, res) => {
  const back = message => res.redirect(`/?${new URLSearchParams(message)}#settings`)
  if (auth.roleOf(req) !== 'owner' || !req.query.state || req.query.state !== auth.cookies(req).relay_state) throw fail(400, 'This sign-in expired. Start again.')
  res.clearCookie('relay_state', auth.cookieOptions)
  if (!req.query.code) return back({ error: 'Google sign-in was cancelled' })
  try {
    const tokens = await yt.tokenRequest({ grant_type: 'authorization_code', code: String(req.query.code), redirect_uri: `${config.baseUrl}/connect/google/callback` })
    const granted = (tokens.scope || '').split(' ')
    if (!yt.SCOPES.every(s => granted.includes(s))) return back({ error: 'Tick every permission box on the Google page, then try again' })
    if (!tokens.refresh_token) return back({ error: 'Google did not return a lasting access. Try again.' })
    const [info] = await yt.channelInfo(null, { mine: 'true' }, tokens.access_token)
    if (!info) return back({ error: 'This Google account has no YouTube channel' })
    run(`INSERT INTO channels (id,title,handle,thumb,uploads,refresh_token,timezone,created_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, handle=excluded.handle, thumb=excluded.thumb, uploads=excluded.uploads,
      refresh_token=excluded.refresh_token, needs_reconnect=0`,
    info.id, info.title, info.handle, info.thumb, info.uploads, encrypt(tokens.refresh_token), config.timezone, now())
    yt.forget(info.id)
    back({ connected: info.title })
  } catch (error) {
    console.error(error.message)
    back({ error: error.message })
  }
})

const api = express.Router()
api.post('/login', express.json(), (req, res) => {
  const role = auth.checkPassword(req.ip, req.body?.password, true)
  if (!role) throw fail(401, 'Wrong password')
  auth.login(res, role)
  res.json({ ok: true })
})
api.use(auth.requireSession)
api.post('/logout', (req, res) => {
  run('DELETE FROM tokens WHERE hash=?', readToken('session', auth.cookies(req).relay_session).hash)
  res.clearCookie('relay_session', auth.cookieOptions).json({ ok: true })
})
api.put('/files', async (req, res) => res.json({ file_id: await save(req) }))
api.use(express.json({ limit: '1mb' }))
api.get('/state', (req, res) => res.json({
  channels: service.listChannels(), google_ready: !!(config.clientId && config.clientSecret), mcp_url: mcpUrl.toString(),
  redirect_uri: `${config.baseUrl}/connect/google/callback`, role: req.role, tiktok: !!config.buffer.key, apps: req.role === 'owner' ? auth.connectedApps() : []
}))
const query = req => ({ ...req.query, ...(req.query.limit ? { limit: Number(req.query.limit) } : {}) })
const route = (path, fn) => api.get(path, async (req, res) => res.json(await fn(query(req))))
route('/posts', service.listPosts)
route('/analytics', service.analytics)
route('/top', service.topVideos)
route('/breakdown', service.breakdown)
route('/videos', service.videos)
route('/retention', service.retention)
route('/competitors', service.competitors)
route('/tiktok', tiktok.list)
route('/tiktok/analytics', tiktokAnalytics)
const wake = value => {
  tick().catch(error => console.error(error.message))
  return value
}
api.post('/tiktok', async (req, res) => res.status(201).json(wake(await tiktok.create(req.body))))
api.post('/tiktok/:id/retry', (req, res) => res.json(wake(tiktok.retry(req.params.id, req.body?.publish_at))))
api.delete('/tiktok/:id', async (req, res) => res.json(await tiktok.cancel(req.params.id)))
api.post('/posts', async (req, res) => {
  const post = await service.createPost(req.body)
  tick().catch(error => console.error(error.message))
  res.status(201).json(post)
})
api.patch('/posts/:id', async (req, res) => res.json(await service.updatePost(req.params.id, req.body)))
api.delete('/posts/:id', async (req, res) => res.json(await service.deletePost(req.params.id)))
api.patch('/channels/:id', (req, res) => res.json(service.updateChannel(req.params.id, req.body)))
api.delete('/channels/:id', async (req, res) => {
  await service.removeChannel(req.params.id)
  res.json({ ok: true })
})
api.post('/competitors', async (req, res) => res.status(201).json(await service.addCompetitor(req.body)))
api.delete('/competitors/:id', (req, res) => res.json(service.removeCompetitor({ channel_id: req.query.channel_id, competitor_id: req.params.id })))
api.delete('/apps/:id', (req, res) => {
  auth.disconnectApp(req.params.id)
  res.json({ ok: true })
})
app.use('/api', api)

app.get('/font.woff2', (req, res) => res.sendFile(path.join(root, 'node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2')))
app.use(express.static(path.join(root, 'public')))

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error)
  const status = error.status || 500
  if (status === 500) console.error(error)
  const message = status === 500 ? 'Internal error' : error.message
  if (req.path.startsWith('/api') || req.path === '/mcp' || req.path.startsWith('/upload/')) return res.status(status).json({ error: message })
  res.status(status).type('text/plain').send(message)
})

app.listen(config.port, () => {
  console.log(`Relay is running on ${config.baseUrl}`)
  startWorker()
})
