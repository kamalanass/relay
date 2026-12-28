import http from 'node:http'
import crypto from 'node:crypto'

const DAY = 86400000
const wave = (i, a, b) => Math.round(a + b * Math.sin(i / 3) + b * .6 * Math.cos(i / 7) + i * a * .012)
const iso = t => new Date(t).toISOString()

export function mockGoogle(port, { locked = false } = {}) {
  const log = { uploads: [], updates: [], thumbnails: 0, dropped: false }
  const sessions = new Map()
  const videos = new Map()
  const names = ['Can you find the red car?', 'Counting apples from 1 to 10', 'What sound does the cow make?', 'Which shape is missing?', 'Guess the animal by its shadow', 'Colours of the rainbow game', 'Big or small? Pick one', 'Where is the hidden star?']
  const own = 'UCmock0000000000000000aa'
  const rival = 'UCmock0000000000000000bb'
  const put = (channelId, title, at, views, extra = {}) => {
    const id = crypto.randomBytes(8).toString('base64url')
    videos.set(id, {
      id, snippet: { title, description: '', tags: [], categoryId: '24', channelId, publishedAt: iso(at), thumbnails: {} },
      status: { privacyStatus: 'public', uploadStatus: 'processed', embeddable: true, license: 'youtube', publicStatsViewable: true, madeForKids: true, ...extra },
      contentDetails: { duration: 'PT42S' }, statistics: { viewCount: String(views), likeCount: String(Math.round(views / 40)), commentCount: '0' }
    })
    return id
  }
  for (let i = 0; i < 36; i++) put(own, names[i % 8], Date.now() - (i * 2 + 1) * DAY - (i % 5) * 3 * 3600000, wave(i, 1900, 1100))
  for (let i = 0; i < 14; i++) put(rival, `Rival song ${i + 1}`, Date.now() - (i + 1) * DAY, wave(i, 8200, 2400))
  const ready = put(own, 'Uploaded by hand in Studio', Date.now() - DAY, 0, { privacyStatus: 'private' })
  const status = v => {
    const s = v.status
    if (s.publishAt && Date.parse(s.publishAt) <= Date.now() && !(locked && v.viaApi)) { s.privacyStatus = 'public'; delete s.publishAt }
    return v
  }
  const channel = id => ({
    id, snippet: { title: id === own ? 'Demo Kids Channel' : 'Rival Songs', customUrl: id === own ? '@demokids' : '@rivalsongs', thumbnails: {} },
    statistics: { subscriberCount: id === own ? '4210' : '58300', viewCount: id === own ? '312400' : '9120000', videoCount: '37' },
    contentDetails: { relatedPlaylists: { uploads: id.replace('UC', 'UU') } }
  })
  const table = (cols, rows) => ({ columnHeaders: cols.map(name => ({ name })), rows })
  const analytics = q => {
    const from = Date.parse(q.get('startDate'))
    const to = Math.min(Date.parse(q.get('endDate')), Date.now() - 3 * DAY)
    const metrics = q.get('metrics').split(',')
    const dim = q.get('dimensions')
    if (!dim) {
      const days = Math.round((to - from) / DAY) + 1
      return table(metrics, [[days * 2900, days * 1450, 29, 69.9, days * 69, 0, days * 9, days * 18, days * 3]])
    }
    if (dim === 'day') {
      const rows = []
      for (let t = from; t <= to; t += DAY) {
        const i = Math.floor(t / DAY) % 97
        const v = wave(i, 2100, 700)
        rows.push([iso(t).slice(0, 10), v, Math.round(v * .5), 29, 66 + i % 9, Math.round(v / 42), 0, Math.round(v / 300), Math.round(v / 160), Math.round(v / 900)])
      }
      return table(['day', ...metrics], rows)
    }
    if (dim === 'video') {
      const list = [...videos.values()].filter(v => v.snippet.channelId === own && +v.statistics.viewCount).sort((a, b) => b.statistics.viewCount - a.statistics.viewCount).slice(0, +q.get('maxResults'))
      return table(['video', ...metrics], list.map((v, i) => [v.id, +v.statistics.viewCount, Math.round(v.statistics.viewCount * .5), 30, 74 - i, +v.statistics.likeCount, 0, 9, 14 - i]))
    }
    if (dim === 'insightTrafficSourceType') return table([dim, ...metrics], [['SHORTS', 41200, 20000], ['YT_SEARCH', 6100, 3000], ['YT_CHANNEL', 2900, 1400], ['RELATED_VIDEO', 1700, 800]])
    if (dim === 'country') return table([dim, ...metrics], [['US', 18800, 9000, 71], ['IN', 12900, 6000, 64], ['MA', 6400, 3000, 70], ['GB', 5100, 2500, 72], ['PH', 3600, 1700, 66]])
    if (dim === 'creatorContentType') return table([dim, ...metrics], [['shorts', 47000, 21000, 70], ['videoOnDemand', 4900, 6000, 41]])
    if (dim === 'elapsedVideoTimeRatio') return table([dim, ...metrics], Array.from({ length: 100 }, (_, i) => [(i + 1) / 100, 1.1 - i / 130, .5]))
    return table([dim, ...metrics], [])
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`)
    const q = url.searchParams
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    const send = (body, code = 200, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)) }
    const refuse = (code, reason) => send({ error: { message: reason, errors: [{ reason }] } }, code)
    if (url.pathname === '/auth') { res.writeHead(302, { location: `${q.get('redirect_uri')}?code=good&state=${q.get('state')}` }); return res.end() }
    if (url.pathname === '/revoke') { log.revoked = (log.revoked || 0) + 1; return send({}) }
    if (url.pathname === '/token') return send({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/yt-analytics.readonly' })
    if (url.pathname === '/clip.mp4') { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(Buffer.alloc(20 * 1024 * 1024, 7)) }
    if (url.pathname === '/page') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>') }
    if (url.pathname === '/thumb.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.alloc(500)) }
    if (url.pathname.startsWith('/session/')) {
      const s = sessions.get(url.pathname)
      const range = req.headers['content-range']
      if (range.startsWith('bytes */')) return s.got ? send({}, 308, { range: `bytes=0-${s.got - 1}` }) : send({}, 308)
      const [, a, b, size] = range.match(/bytes (\d+)-(\d+)\/(\d+)/).map(Number)
      if (a !== s.got || b - a + 1 !== raw.length) return refuse(400, 'badRange')
      if (a > 0 && !log.dropped) { log.dropped = true; return refuse(503, 'backendError') }
      s.got = b + 1
      s.hash.update(raw)
      if (s.got < size) return send({}, 308, { range: `bytes=0-${b}` })
      const id = put(own, s.resource.snippet.title, Date.now(), 0, s.resource.status)
      const v = videos.get(id)
      v.viaApi = true
      if (locked) v.status.privacyStatus = 'private'
      Object.assign(v.snippet, s.resource.snippet)
      log.uploads.push({ id, size, hash: s.hash.digest('hex'), resource: s.resource })
      return send(v)
    }
    if (req.headers.authorization !== 'Bearer at') return refuse(401, 'authError')
    if (url.pathname === '/v2/reports') return send(analytics(q))
    if (url.pathname === '/upload/youtube/v3/videos') {
      const path = `/session/${crypto.randomUUID()}`
      sessions.set(path, { got: 0, hash: crypto.createHash('sha256'), resource: JSON.parse(raw) })
      return send({}, 200, { location: `http://localhost:${port}${path}` })
    }
    if (url.pathname === '/upload/youtube/v3/thumbnails/set') { log.thumbnails++; return send({}) }
    if (url.pathname === '/youtube/v3/channels') {
      const ids = q.get('mine') ? [own] : q.get('forHandle') ? (/rival/i.test(q.get('forHandle')) ? [rival] : []) : q.get('id').split(',')
      return send({ items: ids.map(channel) })
    }
    if (url.pathname === '/youtube/v3/playlistItems') {
      const id = q.get('playlistId').replace('UU', 'UC')
      const list = [...videos.values()].filter(v => v.snippet.channelId === id).sort((a, b) => b.snippet.publishedAt.localeCompare(a.snippet.publishedAt))
      return send({ items: list.slice(0, +q.get('maxResults')).map(v => ({ contentDetails: { videoId: v.id } })) })
    }
    if (url.pathname === '/youtube/v3/videos' && req.method === 'GET') return send({ items: q.get('id').split(',').map(id => videos.get(id)).filter(Boolean).map(status) })
    if (url.pathname === '/youtube/v3/videos' && req.method === 'PUT') {
      const body = JSON.parse(raw)
      const v = videos.get(body.id)
      if (body.status?.publishAt && body.status.privacyStatus !== 'private') return refuse(400, 'invalidPublishAt')
      v.snippet = { ...v.snippet, ...body.snippet }
      if (body.status) v.status = { uploadStatus: 'processed', ...body.status }
      log.updates.push(body)
      return send(v)
    }
    refuse(404, 'notFound')
  })
  return new Promise(resolve => server.listen(port, () => resolve({ server, log, ready, videos, base: `http://localhost:${port}` })))
}

export function mockBuffer(port) {
  const log = { created: [], deleted: [], fetched: [], mode: 'ok' }
  const posts = new Map()
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const send = (body, code = 200, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)) }
    if (req.headers.authorization !== 'Bearer buffer-key') return send({ errors: [{ message: 'no', extensions: { code: 'UNAUTHORIZED' } }] })
    const { query, variables } = JSON.parse(Buffer.concat(chunks))
    if (query.includes('organizations')) return send({ data: { account: { organizations: [{ id: 'org1' }] } } })
    if (query.includes('channels(')) {
      if (variables.input.organizationId !== 'org1') return send({ errors: [{ message: 'bad org' }] })
      return send({ data: { channels: [{ id: 'yt', name: 'x', service: 'youtube', isDisconnected: false, isLocked: false }, { id: 'tt1', name: 'tiltvillestories', displayName: 'TiltvilleStories', service: 'tiktok', isDisconnected: log.mode === 'gone', isLocked: false }] } })
    }
    if (query.includes('createPost')) {
      const i = variables.input
      if (log.mode === 'slow') { log.mode = 'ok'; return send({}, 429, { 'retry-after': '1' }) }
      if (log.mode === 'refuse') return send({ data: { createPost: { __typename: 'InvalidInputError', message: 'Video too long' } } })
      if (log.mode === 'crash') return send({ errors: [{ message: 'x', extensions: { code: 'UNEXPECTED' } }], data: null })
      const url = i.assets[0].video.url
      const part = await fetch(url, { headers: { range: 'bytes=0-9' } })
      const file = await fetch(url)
      log.fetched.push({ url, range: part.status, partial: (await part.arrayBuffer()).byteLength, type: file.headers.get('content-type'), size: (await file.arrayBuffer()).byteLength })
      const id = `b${posts.size + 1}`
      posts.set(id, { id, status: 'scheduled', dueAt: i.mode === 'shareNow' ? new Date().toISOString() : i.dueAt, fail: i.text.includes('TOO SPICY') })
      log.created.push(i)
      return send({ data: { createPost: { __typename: 'PostActionSuccess', post: { id, status: 'scheduled' } } } })
    }
    if (query.includes('posts(')) {
      const { organizationId, filter } = variables.input
      if (organizationId !== 'org1' || filter.status[0] !== 'sent' || filter.channelIds[0] !== 'tt1') return send({ data: null, errors: [{ message: 'bad filter' }] })
      if (log.mode === 'nostats') return send({ data: null, errors: [{ message: 'scope', extensions: { code: 'FORBIDDEN' } }] })
      const sent = [...posts.values()].filter(p => Date.parse(p.dueAt) <= Date.now() && !p.fail)
      const start = Number(variables.after || 0)
      const value = (p, k) => k * (log.growth || 1) * Number(p.id.slice(1))
      return send({ data: { posts: { edges: sent.slice(start, start + 1).map(p => ({ node: { id: p.id, metricsUpdatedAt: log.freshAt || null, metrics: log.freshAt ? [['views', 100], ['reactions', 10], ['comments', 2], ['shares', 1], ['averageTimeWatched', 0], ['totalTimeWatched', 30]].map(([type, k]) => ({ type, value: type === 'averageTimeWatched' ? 20 : value(p, k) })) : [] } })), pageInfo: { endCursor: String(start + 1), hasNextPage: start + 1 < sent.length } } } })
    }
    const post = posts.get(variables.input.id)
    if (!post) return send({ data: null, errors: [{ message: 'gone', extensions: { code: 'NOT_FOUND' } }] })
    if (query.includes('deletePost')) { posts.delete(post.id); log.deleted.push(post.id); return send({ data: { deletePost: { __typename: 'DeletePostSuccess', id: post.id } } }) }
    const due = Date.parse(post.dueAt) <= Date.now()
    send({ data: { post: { status: due ? post.fail ? 'error' : 'sent' : 'scheduled', externalLink: due && !post.fail ? `https://www.tiktok.com/@tiltvillestories/video/${post.id}` : null, error: post.fail ? { message: 'Guidelines' } : null } } })
  })
  return new Promise(resolve => server.listen(port, () => resolve({ server, log, base: `http://localhost:${port}` })))
}

export const mockEnv = base => ({
  GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_AUTH_URL: `${base}/auth`, GOOGLE_TOKEN_URL: `${base}/token`, GOOGLE_REVOKE_URL: `${base}/revoke`,
  GOOGLE_API_URL: base, GOOGLE_ANALYTICS_URL: base, ALLOW_PRIVATE_SOURCES: 'true'
})
