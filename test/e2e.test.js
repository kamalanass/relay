import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { mockGoogle, mockBuffer, mockEnv } from './mock-google.js'

const PASS = 'correct horse battery'
const wait = ms => new Promise(r => setTimeout(r, ms))
const children = []

async function boot(port, googlePort, options) {
  const google = await mockGoogle(googlePort, options)
  const buffer = options?.buffer ? await mockBuffer(googlePort + 100) : null
  const base = `http://localhost:${port}`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'))
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
    env: { ...process.env, ...mockEnv(google.base), DATA_DIR: dir, ADMIN_PASSWORD: PASS, REVIEW_PASSWORD: 'reviewer password 1', BASE_URL: base, PORT: String(port), WORKER_INTERVAL_MS: '300', LOCK_CHECK_MS: '1500', BUFFER_API_KEY: buffer ? 'buffer-key' : '', BUFFER_API_URL: buffer?.base || '', TIKTOK_POLL_MS: '300', TIKTOK_STATS_MS: '0' },
    stdio: ['ignore', 'ignore', 'inherit']
  })
  children.push(child, { kill: () => { google.server.close(); buffer?.server.close() } })
  for (let i = 0; i < 50; i++) if (await fetch(`${base}/health`).then(r => r.ok, () => false)) break; else await wait(100)
  let cookie = ''
  const http = async (url, { method = 'GET', body, raw, header = true } = {}) => {
    const res = await fetch(base + url, { method, redirect: 'manual', body: raw || (body && JSON.stringify(body)), headers: { cookie, ...(header ? { 'x-relay': '1' } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } })
    for (const c of res.headers.getSetCookie()) cookie = [...cookie.split('; ').filter(x => x && !x.startsWith(c.split('=')[0])), c.split(';')[0]].join('; ')
    return res
  }
  await http('/api/login', { method: 'POST', body: { password: PASS } })
  const go = await http('/connect/google')
  const back = await fetch(go.headers.get('location'), { redirect: 'manual' })
  const done = await http(back.headers.get('location').replace(base, ''))
  assert.match(done.headers.get('location'), /connected=Demo/)
  return { google, buffer, base, http, dir }
}

async function connectClaude(base) {
  const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()
  const redirect = 'https://claude.ai/api/mcp/auth_callback'
  const register = uri => fetch(meta.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [uri], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) })
  assert.equal((await register('https://evil.example/cb')).status, 400)
  const client = await (await register(redirect)).json()
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const page = await (await fetch(`${meta.authorization_endpoint}?${new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: `${base}/mcp` })}`)).text()
  const ticket = page.match(/name="ticket" value="([^"]+)"/)[1]
  const approve = password => fetch(`${base}/oauth/approve`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ticket, password }) })
  assert.equal((await approve('nope')).status, 401)
  const back = new URL((await approve(PASS)).headers.get('location'))
  assert.equal(back.origin + back.pathname, redirect)
  assert.equal(back.searchParams.get('state'), 'xyz')
  const code = back.searchParams.get('code')
  const exchange = params => fetch(meta.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: client.client_id, ...params }) })
  const tokens = await (await exchange({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect })).json()
  assert.equal((await exchange({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect })).status, 400)
  const fresh = await (await exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })).json()
  const mcp = new Client({ name: 'test', version: '1' })
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${fresh.access_token}` } } }))
  return {
    mcp, call: async (name, args = {}) => {
      const out = await mcp.callTool({ name, arguments: args })
      return out.isError ? { error: out.content[0].text } : JSON.parse(out.content[0].text)
    }
  }
}

const until = async (load, check, tries = 80) => {
  let value
  for (let i = 0; i < tries; i++) { value = await load(); if (check(value)) return value; await wait(200) }
  assert.fail(`Timed out: ${JSON.stringify(value)}`)
}
const soon = ms => new Date(Date.now() + ms).toISOString()

test.after(() => children.forEach(c => c.kill()))

test('full flow against a simulated YouTube', async t => {
  const { google, base, http } = await boot(8181, 8191)
  const { mcp, call } = await connectClaude(base)

  await t.test('public pages', async () => {
    for (const url of ['/about', '/privacy', '/terms']) {
      const res = await fetch(base + url)
      assert.equal(res.status, 200)
      assert.match(res.headers.get('content-type'), /html/)
    }
  })

  await t.test('closed without sign-in', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' })
    assert.equal(res.status, 401)
    assert.match(res.headers.get('www-authenticate'), /resource_metadata/)
    assert.equal((await fetch(`${base}/api/state`)).status, 401)
    assert.equal((await http('/api/posts', { method: 'POST', body: {}, header: false })).status, 403)
  })

  await t.test('tools and analytics', async () => {
    assert.equal((await mcp.listTools()).tools.length, 19)
    assert.equal((await call('list_channels'))[0].title, 'Demo Kids Channel')
    const a = await call('get_analytics', { days: 28 })
    assert.ok(a.totals.views > 0 && a.previous_totals.views > 0 && a.daily.length >= 25)
    assert.equal((await call('get_top_videos', { limit: 5 })).videos.length, 5)
    for (const by of ['traffic_source', 'country', 'content_type']) assert.ok((await call('get_breakdown', { by })).rows.length)
  })

  await t.test('schedules from a link, survives an interrupted upload, publishes on time', async () => {
    const post = await call('create_post', { title: 'Find the star', video_url: `${google.base}/clip.mp4`, thumbnail_url: `${google.base}/thumb.png`, publish_at: soon(75000), made_for_kids: true, ai_generated: true, tags: ['kids', 'game'] })
    assert.equal(post.status, 'queued')
    const sent = await until(() => call('list_posts', {}).then(l => l.find(p => p.id === post.id)), p => p.status === 'scheduled')
    assert.equal(sent.message, null)
    const up = google.log.uploads.at(-1)
    assert.ok(google.log.dropped)
    assert.equal(up.size, 20 * 1024 * 1024)
    assert.equal(up.hash, crypto.createHash('sha256').update(Buffer.alloc(up.size, 7)).digest('hex'))
    assert.deepEqual(up.resource.status, { privacyStatus: 'private', publishAt: post.publish_at, selfDeclaredMadeForKids: true, containsSyntheticMedia: true })
    assert.equal(google.log.thumbnails, 1)
    const moved = await call('update_post', { post_id: post.id, title: 'Find the gold star', publish_at: soon(62000) })
    assert.equal(google.videos.get(up.id).status.publishAt, moved.publish_at)
    assert.equal(google.videos.get(up.id).snippet.title, 'Find the gold star')
    await wait(1000)
    assert.equal((await call('list_posts', {})).find(p => p.id === post.id).status, 'scheduled')
    await until(() => call('list_posts', {}).then(l => l.find(p => p.id === post.id)), p => p.status === 'published', 350)
    assert.ok(Date.now() >= Date.parse(moved.publish_at))
  })

  await t.test('schedules a video uploaded by hand, then cancels it', async () => {
    const post = await call('create_post', { title: 'By hand', youtube_video_id: google.ready, publish_at: '2030-07-01T18:30' })
    assert.equal(post.publish_at_local, '2030-07-01T18:30')
    await until(() => call('list_posts', { status: 'scheduled' }), l => l.some(p => p.id === post.id))
    assert.equal(google.videos.get(google.ready).status.publishAt, post.publish_at)
    assert.match((await call('delete_post', { post_id: post.id })).note, /cancelled/)
    assert.equal(google.videos.get(google.ready).status.publishAt, undefined)
    assert.equal(google.videos.get(google.ready).status.privacyStatus, 'private')
  })

  await t.test('dashboard file upload, draft and clear errors', async () => {
    const { file_id } = await (await http('/api/files', { method: 'PUT', raw: Buffer.alloc(300000, 3) })).json()
    const draft = await (await http('/api/posts', { method: 'POST', body: { title: 'From disk', file_id, draft: true } })).json()
    assert.equal(draft.status, 'draft')
    await wait(800)
    assert.equal((await call('list_posts', { status: 'draft' })).length, 1)
    await call('update_post', { post_id: draft.id, draft: false, publish_at: soon(1000) })
    await until(() => call('list_posts', { status: 'published' }), l => l.some(p => p.id === draft.id))
    assert.match((await call('create_post', { title: 'x', video_url: 'https://a.b/c', publish_at: '2020-01-01T10:00' })).error, /past/)
    assert.match((await call('create_post', { title: 'x' })).error, /exactly one/)
    assert.match((await call('create_post', { title: 'a<b', video_url: 'https://a.b/c' })).error, /< and >/)
    const bad = await call('create_post', { title: 'Not a file', video_url: `${google.base}/page` })
    const failed = await until(() => call('list_posts', { status: 'failed' }), l => l.length)
    assert.equal(failed[0].id, bad.id)
    assert.match(failed[0].message, /web page/)
  })

  await t.test('Claude uploads a file through a single-use link', async () => {
    const { file_id, upload_url } = await call('create_upload')
    const send = () => fetch(upload_url, { method: 'PUT', body: Buffer.alloc(400000, 5) })
    assert.equal((await (await send()).json()).file_id, file_id)
    assert.equal((await send()).status, 404)
    const post = await call('create_post', { title: 'From Claude', file_id })
    await until(() => call('list_posts', { status: 'published' }), l => l.some(p => p.id === post.id))
    assert.equal(google.log.uploads.at(-1).size, 400000)
  })

  await t.test('competitors', async () => {
    assert.equal((await call('add_competitor', { handle: '@rivalsongs' })).title, 'Rival Songs')
    const list = await call('get_competitors')
    assert.equal(list.length, 2)
    assert.ok(list[1].subscribers > 0 && list[1].top_recent.length)
  })
})

test('reviewer account is view only and disconnecting revokes access', async () => {
  const { google, base, http } = await boot(8183, 8193)
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'reviewer password 1' }) })
  const headers = { cookie: login.headers.getSetCookie()[0].split(';')[0], 'x-relay': '1', 'content-type': 'application/json' }
  const state = await (await fetch(`${base}/api/state`, { headers })).json()
  assert.equal(state.role, 'review')
  const id = state.channels[0].id
  assert.equal((await fetch(`${base}/api/analytics?channel_id=${id}`, { headers })).status, 200)
  assert.equal((await fetch(`${base}/api/posts`, { method: 'POST', headers, body: '{}' })).status, 403)
  assert.equal((await fetch(`${base}/api/channels/${id}`, { method: 'DELETE', headers })).status, 403)
  assert.equal((await fetch(`${base}/connect/google`, { headers, redirect: 'manual' })).headers.get('location'), '/')
  assert.equal((await http(`/api/channels/${id}`, { method: 'DELETE' })).status, 200)
  assert.equal(google.log.revoked, 1)
})

test('reports videos that YouTube locks as private', async () => {
  const { google, base } = await boot(8182, 8192, { locked: true })
  const { call } = await connectClaude(base)
  const post = await call('create_post', { title: 'Locked', video_url: `${google.base}/clip.mp4` })
  const [locked] = await until(() => call('list_posts', { status: 'locked' }), l => l.length)
  assert.equal(locked.id, post.id)
  assert.match(locked.message, /audit/)
})

test('publishes on TikTok through Buffer', async t => {
  const { google, buffer, base, http, dir } = await boot(8184, 8194, { buffer: true })
  const { call } = await connectClaude(base)
  const upload = async (size = 500000) => {
    const { file_id, upload_url } = await call('create_upload')
    await fetch(upload_url, { method: 'PUT', body: Buffer.alloc(size, 9) })
    return file_id
  }
  const tiktok = async id => (await call('list_tiktoks')).posts.find(p => p.id === id)
  const post = async id => (await call('list_posts', {})).find(p => p.id === id)

  await t.test('same video on both, at the same time', async () => {
    assert.equal((await call('list_tiktoks')).account, 'TiltvilleStories')
    const p = await call('create_post', { title: 'In This World 😱 #Shorts', description: 'Would you run?\n\n#story #shorts', file_id: await upload(), publish_at: soon(100000), tiktok: true })
    assert.equal(p.tiktok.caption, 'In This World 😱\n\nWould you run?\n\n#story')
    const both = await until(() => post(p.id), x => x.status === 'scheduled' && x.tiktok.status === 'scheduled')
    const sent = buffer.log.created.at(-1)
    assert.equal(sent.channelId, 'tt1')
    assert.equal(sent.mode, 'customScheduled')
    assert.equal(sent.dueAt, both.publish_at)
    assert.deepEqual({ ...buffer.log.fetched.at(-1), url: '' }, { url: '', range: 206, partial: 10, type: 'video/mp4', size: 500000 })
    assert.equal(google.log.uploads.at(-1).size, 500000)
    const moved = await call('update_post', { post_id: p.id, publish_at: soon(5000) })
    assert.equal(buffer.log.deleted.length, 1)
    const out = await until(() => post(p.id), x => x.status === 'published' && x.tiktok.status === 'published', 100)
    assert.equal(buffer.log.created.at(-1).mode, 'shareNow')
    assert.match(out.tiktok.url, /tiktok\.com/)
    assert.ok(moved)
    await wait(300)
    assert.equal(fs.readdirSync(path.join(dir, 'media')).length, 0)
    assert.equal((await fetch(buffer.log.fetched.at(-1).url)).status, 404)
  })

  await t.test('TikTok only, slow down, refusal and retry', async () => {
    buffer.log.mode = 'slow'
    const a = await call('create_tiktok', { caption: 'Only here #story', file_id: await upload() })
    await until(() => tiktok(a.id), x => x.status === 'published')
    buffer.log.mode = 'refuse'
    const b = await call('create_tiktok', { caption: 'Second', file_id: await upload() })
    assert.match((await until(() => tiktok(b.id), x => x.status === 'failed')).message, /too long/)
    buffer.log.mode = 'ok'
    await call('retry_tiktok', { tiktok_id: b.id })
    await until(() => tiktok(b.id), x => x.status === 'published')
    const c = await call('create_tiktok', { caption: 'TOO SPICY', video_url: `${google.base}/clip.mp4` })
    assert.match((await until(() => tiktok(c.id), x => x.status === 'failed')).message, /Guidelines/)
  })

  await t.test('statistics are read, kept per day and turned into gains', async () => {
    const empty = await call('get_tiktok_analytics')
    assert.equal(empty.totals.videos, 3)
    assert.equal(empty.totals.videos_with_stats, 0)
    assert.equal(empty.daily.length, 0)
    const day = n => new Date(Date.now() - n * 86400000).toISOString()
    buffer.log.freshAt = day(3)
    const one = await call('get_tiktok_analytics')
    assert.equal(one.totals.videos_with_stats, 3)
    assert.ok(one.totals.views > 0)
    assert.equal(one.totals.avg_watch_seconds, 20)
    buffer.log.freshAt = day(1)
    buffer.log.growth = 3
    const two = await call('get_tiktok_analytics', { days: 7 })
    assert.equal(two.totals.views, one.totals.views * 3)
    assert.deepEqual(two.daily.map(d => d.views), [one.totals.views, 0, one.totals.views * 2])
    assert.equal(two.videos.find(v => v.caption.startsWith('Second')).stats.likes * 10, two.videos.find(v => v.caption.startsWith('Second')).stats.views)
    buffer.log.mode = 'nostats'
    const denied = await call('get_tiktok_analytics')
    assert.match(denied.problem, /insights/)
    assert.equal(denied.totals.views, two.totals.views)
    buffer.log.mode = 'ok'
    assert.equal((await call('get_tiktok_analytics')).problem, null)
  })

  await t.test('never sends twice when the answer is unclear', async () => {
    buffer.log.mode = 'crash'
    const before = buffer.log.created.length
    const a = await call('create_tiktok', { caption: 'Unclear', file_id: await upload() })
    assert.match((await until(() => tiktok(a.id), x => x.status === 'failed')).message, /duplicate/)
    buffer.log.mode = 'ok'
    await wait(1000)
    assert.equal(buffer.log.created.length, before)
  })

  await t.test('drafts wait, cancelling reaches Buffer, wrong input is refused', async () => {
    const before = buffer.log.created.length
    const d = await call('create_post', { title: 'Draft', file_id: await upload(), publish_at: soon(600000), draft: true, tiktok: true, tiktok_caption: 'Mine' })
    await wait(900)
    assert.equal(buffer.log.created.length, before)
    await call('update_post', { post_id: d.id, draft: false })
    await until(() => post(d.id), x => x.status === 'scheduled' && x.tiktok.status === 'scheduled')
    assert.equal(buffer.log.created.at(-1).text, 'Mine')
    assert.match((await call('update_post', { post_id: d.id, visibility: 'private' })).error, /TikTok/)
    const drops = buffer.log.deleted.length
    await call('delete_post', { post_id: d.id })
    assert.equal(buffer.log.deleted.length, drops + 1)
    assert.match((await call('create_post', { title: 'x', youtube_video_id: google.ready, tiktok: true })).error, /already on YouTube/)
    assert.match((await call('create_post', { title: 'x', video_url: 'https://a.b/c', visibility: 'private', tiktok: true })).error, /public/)
    assert.match((await call('create_tiktok', { caption: 'x' })).error, /exactly one/)
    assert.equal((await fetch(`${base}/media/nope/video.mp4`)).status, 404)
    assert.equal((await fetch(`${base}/api/tiktok`)).status, 401)
    assert.equal((await http('/api/tiktok')).status, 200)
  })
})

test('TikTok stays off without a key', async () => {
  const { base } = await boot(8185, 8195)
  const { call } = await connectClaude(base)
  assert.equal((await call('list_tiktoks')).ready, false)
  assert.match((await call('create_post', { title: 'x', video_url: 'https://a.b/c', tiktok: true })).error, /BUFFER_API_KEY/)
  assert.equal((await call('list_posts', {})).length, 0)
})

test('private network links are refused by default', async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'))
  delete process.env.ALLOW_PRIVATE_SOURCES
  const { download, directLink, isPrivate } = await import('../src/media.js')
  for (const [ip, family] of [['8.8.8.8', 4], ['142.250.200.1', 4], ['2606:4700::1111', 6], ['2a00:1450:4007:80e::200e', 6]]) assert.equal(isPrivate(ip, family), false, ip)
  for (const [ip, family] of [['10.1.2.3', 4], ['192.168.1.1', 4], ['169.254.169.254', 4], ['100.64.0.1', 4], ['::1', 6], ['fd12::1', 6], ['fe80::1', 6], ['::ffff:10.0.0.1', 6], ['::ffff:127.0.0.1', 6]]) assert.equal(isPrivate(ip, family), true, ip)
  await assert.rejects(download('https://127.0.0.1/x'), /private network/)
  await assert.rejects(download('https://[::1]/x'), /private network/)
  await assert.rejects(download('http://example.com/x'), /https/)
  assert.match(directLink('https://drive.google.com/file/d/abc_123-X/view?usp=sharing'), /id=abc_123-X&/)
})
