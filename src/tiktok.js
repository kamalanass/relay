import fs from 'node:fs'
import { config } from './config.js'
import { all, get, run, now, uid, issueToken } from './db.js'
import { fail } from './errors.js'
import { parseWhen, toLocal } from './time.js'
import { directLink, discard, download, mediaPath } from './media.js'

const PENDING = ['draft', 'waiting', 'sending', 'scheduled']
const HOUR = 3600000

export async function buffer(query, variables, mutation = false) {
  if (!config.buffer.key) throw fail(400, 'TikTok is not set up: add BUFFER_API_KEY to the variables of Relay')
  let res
  let body
  try {
    res = await fetch(config.buffer.api, {
      method: 'POST', signal: AbortSignal.timeout(90000),
      headers: { authorization: `Bearer ${config.buffer.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ query, variables })
    })
    body = await res.json().catch(() => ({}))
  } catch {
    throw fail(502, 'Buffer did not answer', { transient: !mutation, unsure: mutation })
  }
  const error = body.errors?.[0]
  const code = error?.extensions?.code
  if (res.status === 429 || code === 'RATE_LIMIT_EXCEEDED') {
    throw fail(429, 'Buffer asks Relay to slow down', { transient: true, after: Number(res.headers.get('retry-after') || error?.extensions?.retryAfterSeconds) || 900 })
  }
  if ([401, 403].includes(res.status) || ['UNAUTHORIZED', 'FORBIDDEN'].includes(code)) throw fail(400, 'Buffer refused the key: create a new one and update BUFFER_API_KEY', { denied: res.status === 403 || code === 'FORBIDDEN' })
  if (code === 'NOT_FOUND') throw fail(404, 'This post no longer exists in Buffer')
  if (res.status >= 500 || code === 'UNEXPECTED') throw fail(502, 'Buffer has a problem right now', { transient: !mutation, unsure: mutation })
  if (!body.data || (error && !Object.values(body.data).some(Boolean))) throw fail(400, `Buffer refused the request: ${error?.message || res.status}`)
  return body.data
}

let known = null
export function forgetAccount() { known = null }

export async function account() {
  if (known && known.until > Date.now()) return known.value
  const { account: me } = await buffer('query { account { organizations { id } } }')
  const found = []
  for (const { id } of me.organizations) {
    const { channels } = await buffer('query Channels($input: ChannelsInput!) { channels(input: $input) { id name displayName service isDisconnected isLocked } }', { input: { organizationId: id } })
    found.push(...channels.filter(c => c.service === 'tiktok').map(c => ({ ...c, organization: id })))
  }
  if (!found.length) throw fail(400, 'No TikTok account is connected in Buffer')
  const usable = found.filter(c => !c.isDisconnected && !c.isLocked)
  if (!usable.length) throw fail(400, 'Buffer lost access to the TikTok account: reconnect it in Buffer')
  if (usable.length > 1) throw fail(400, 'Several TikTok accounts are connected in Buffer: keep only one')
  const value = { id: usable[0].id, organization: usable[0].organization, name: usable[0].displayName || usable[0].name }
  known = { value, until: Date.now() + 10 * 60000 }
  return value
}

export async function status() {
  if (!config.buffer.key) return { ready: false, configured: false, account: null, problem: 'BUFFER_API_KEY is missing' }
  try {
    return { ready: true, configured: true, account: (await account()).name, problem: null }
  } catch (error) {
    if (!error.status) throw error
    return { ready: false, configured: true, account: null, problem: error.message }
  }
}

const zoneOf = () => get('SELECT timezone FROM channels ORDER BY created_at')?.timezone || config.timezone

const present = row => ({
  id: row.id, post_id: row.post_id, caption: row.caption, publish_at: row.publish_at, publish_at_local: toLocal(row.publish_at, row.timezone),
  timezone: row.timezone, status: row.status, message: row.message, url: row.url
})

const find = id => {
  const row = get('SELECT * FROM tiktoks WHERE id=?', id)
  if (!row) throw fail(404, 'TikTok post not found')
  return row
}

export const ofPost = postId => {
  const row = get('SELECT * FROM tiktoks WHERE post_id=? ORDER BY created_at DESC', postId)
  return row ? present(row) : null
}

export async function list({ limit = 50 } = {}) {
  const state = await status()
  return { ...state, posts: all('SELECT * FROM tiktoks ORDER BY publish_at DESC LIMIT ?', Math.min(limit, 200)).map(present) }
}

const mark = (id, state, message = null, next = null) =>
  run('UPDATE tiktoks SET status=?, message=?, next_try=?, updated_at=? WHERE id=?', state, message, next, now(), id)

export function captionFor({ title, description }) {
  const clean = text => (text || '').replace(/#shorts\b/gi, '').replace(/[ \t]+$/gm, '').trim()
  return [clean(title), clean(description)].filter(Boolean).join('\n\n')
}

export function checkCaption(caption) {
  if (!caption?.trim()) throw fail(400, 'A TikTok caption is required')
  if (caption.length > 2200) throw fail(400, 'TikTok captions are limited to 2200 characters')
}

export function assertReady() {
  if (!config.buffer.key) throw fail(400, 'TikTok is not set up: add BUFFER_API_KEY to the variables of Relay')
}

export function add({ post_id = null, caption, source_type, source, publish_at, timezone, ai, draft }) {
  assertReady()
  checkCaption(caption)
  let name = source
  if (source_type === 'file' && post_id) {
    name = uid()
    fs.linkSync(mediaPath(source), mediaPath(name))
  }
  const id = uid()
  run(`INSERT INTO tiktoks (id, post_id, caption, source_type, source, publish_at, timezone, synthetic, status, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, post_id, caption.trim(), source_type, name, publish_at, timezone, Number(!!ai), draft ? 'draft' : 'waiting', now(), now())
  return present(find(id))
}

export async function create(input) {
  assertReady()
  if (!!input.file_id === !!input.video_url) throw fail(400, 'Give exactly one video source: a link or an uploaded file')
  if (input.file_id && !fs.existsSync(mediaPath(input.file_id))) throw fail(400, 'Uploaded file not found')
  if (input.video_url) {
    try {
      if (!/^https?:$/.test(new URL(input.video_url).protocol)) throw 0
      directLink(input.video_url)
    } catch (error) {
      throw error?.status ? error : fail(400, 'This is not a valid link')
    }
  }
  if (input.file_id && (get("SELECT id FROM tiktoks WHERE source=?", input.file_id) || get('SELECT id FROM posts WHERE source=?', input.file_id))) throw fail(409, 'This file is already used by another post')
  const timezone = zoneOf()
  const at = input.publish_at ? parseWhen(input.publish_at, timezone) : now()
  if (Date.parse(at) < Date.now() - 5 * 60000) throw fail(400, 'The publishing time is in the past')
  return add({ caption: input.caption, source_type: input.file_id ? 'file' : 'url', source: input.file_id || input.video_url, publish_at: at, timezone, ai: input.ai_generated })
}

async function withdraw(row) {
  if (row.status === 'sending') throw fail(409, 'This video is being sent to TikTok. Try again in a moment.')
  if (row.status !== 'scheduled' || !row.buffer_id) return
  const { post } = await buffer('query Post($input: PostInput!) { post(input: $input) { status } }', { input: { id: row.buffer_id } })
    .catch(error => { if (error.status === 404) return { post: null }; throw error })
  if (!post) return
  if (['sending', 'sent'].includes(post.status)) throw fail(409, 'This video is already going out on TikTok')
  const { deletePost: out } = await buffer(`mutation Drop($input: DeletePostInput!) { deletePost(input: $input) { __typename ... on DeletePostSuccess { id } ... on MutationError { message } } }`, { input: { id: row.buffer_id } }, true)
  if (!out?.id) throw fail(502, `Buffer could not cancel the TikTok post: ${out?.message || 'unknown reason'}`)
}

export async function move(postId, at) {
  const row = get('SELECT * FROM tiktoks WHERE post_id=? ORDER BY created_at DESC', postId)
  if (!row || !PENDING.includes(row.status) || row.publish_at === at) return
  await withdraw(row)
  run('UPDATE tiktoks SET publish_at=?, buffer_id=NULL, status=?, next_try=NULL, attempts=0, updated_at=? WHERE id=?', at, row.status === 'draft' ? 'draft' : 'waiting', now(), row.id)
}

export const release = (postId, draft) =>
  run('UPDATE tiktoks SET status=?, updated_at=? WHERE post_id=? AND status=?', draft ? 'draft' : 'waiting', now(), postId, draft ? 'waiting' : 'draft')

async function remove(row) {
  await withdraw(row)
  if (row.source_type === 'file') await discard(row.source)
  run('DELETE FROM tiktok_stats WHERE tiktok_id=?', row.id)
  run('DELETE FROM tiktoks WHERE id=?', row.id)
}

export async function cancel(id) {
  const row = find(id)
  await remove(row)
  return { deleted: id, note: row.status === 'published' ? 'Removed from Relay. The video is still on TikTok.' : 'The TikTok post is cancelled.' }
}

export async function cancelForPost(postId) {
  for (const row of all('SELECT * FROM tiktoks WHERE post_id=?', postId)) {
    if (row.status === 'published') run('UPDATE tiktoks SET post_id=NULL WHERE id=?', row.id)
    else await remove(row)
  }
}

export function retry(id, publish_at) {
  const row = find(id)
  if (row.status !== 'failed') throw fail(400, 'Only a failed TikTok post can be tried again')
  if (row.source_type === 'file' && !fs.existsSync(mediaPath(row.source))) throw fail(400, 'The video file is no longer stored here. Create the TikTok post again.')
  const at = publish_at ? parseWhen(publish_at, row.timezone) : Date.parse(row.publish_at) > Date.now() ? row.publish_at : now()
  if (Date.parse(at) < Date.now() - 5 * 60000) throw fail(400, 'The publishing time is in the past')
  forgetAccount()
  run("UPDATE tiktoks SET status='waiting', message=NULL, buffer_id=NULL, attempts=0, next_try=NULL, publish_at=?, updated_at=? WHERE id=?", at, now(), id)
  return present(find(id))
}

export function recover() {
  run("UPDATE tiktoks SET status='failed', message=? WHERE status='sending'", 'The server stopped while sending. Check your TikTok and Buffer before trying again, to avoid a duplicate.')
}

const CREATE = `mutation Create($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id status } } ... on MutationError { message } } }`

async function send(row) {
  mark(row.id, 'sending')
  try {
    if (row.source_type === 'url') {
      row.source = await download(row.source).catch(error => { throw error.status ? error : fail(502, error.message, { transient: true }) })
      run("UPDATE tiktoks SET source_type='file', source=? WHERE id=?", row.source, row.id)
    }
    const channel = await account()
    const wait = Date.parse(row.publish_at) - Date.now()
    const token = issueToken('media', Math.ceil((Math.max(0, wait) + 72 * HOUR) / 1000), null, { file: row.source })
    const { createPost: out } = await buffer(CREATE, { input: {
      channelId: channel.id, text: row.caption, schedulingType: 'automatic', needsApproval: false,
      ...(wait > 90000 ? { mode: 'customScheduled', dueAt: row.publish_at } : { mode: 'shareNow' }),
      assets: [{ video: { url: `${config.baseUrl}/media/${token}/video.mp4` } }],
      metadata: { tiktok: { isAiGenerated: !!row.synthetic } }
    } }, true)
    if (!out?.post?.id) throw fail(400, `Buffer refused the video: ${out?.message || 'unknown reason'}`)
    run('UPDATE tiktoks SET buffer_id=? WHERE id=?', out.post.id, row.id)
    mark(row.id, 'scheduled')
  } catch (error) {
    console.error(`tiktok ${row.id}: ${error.message}`)
    if (error.transient && row.attempts < 5) {
      run('UPDATE tiktoks SET attempts=attempts+1 WHERE id=?', row.id)
      return mark(row.id, 'waiting', `Will retry: ${error.message}`, new Date(Date.now() + (error.after || 60 * 2 ** row.attempts) * 1000).toISOString())
    }
    forgetAccount()
    mark(row.id, 'failed', error.unsure ? `${error.message}. Check your TikTok and Buffer before trying again, to avoid a duplicate.` : error.status ? error.message : 'Internal error')
  }
}

async function check(row) {
  const later = () => mark(row.id, 'scheduled', null, new Date(Date.now() + config.buffer.pollMs).toISOString())
  try {
    const { post } = await buffer('query Post($input: PostInput!) { post(input: $input) { status externalLink error { message } } }', { input: { id: row.buffer_id } })
    if (post.status === 'sent') {
      run('UPDATE tiktoks SET url=? WHERE id=?', /^https:\/\//.test(post.externalLink || '') ? post.externalLink : null, row.id)
      mark(row.id, 'published')
      return discard(row.source)
    }
    if (post.status === 'error') return mark(row.id, 'failed', `TikTok refused the video: ${post.error?.message || 'no reason given'}`)
    if (Date.now() - Date.parse(row.publish_at) > 24 * HOUR) return mark(row.id, 'failed', 'Buffer has not published this video after a day. Open Buffer to see why.')
    later()
  } catch (error) {
    if (error.status === 404) return mark(row.id, 'failed', error.message)
    console.error(`tiktok ${row.id}: ${error.message}`)
    later()
  }
}

export async function tick() {
  const stamp = now()
  for (const { id } of all("SELECT id FROM tiktoks WHERE status='waiting' AND (next_try IS NULL OR next_try<=?) ORDER BY publish_at LIMIT 5", stamp)) {
    const row = get("SELECT * FROM tiktoks WHERE id=? AND status='waiting'", id)
    if (row) await send(row)
  }
  for (const row of all("SELECT * FROM tiktoks WHERE status='scheduled' AND publish_at<=? AND (next_try IS NULL OR next_try<=?) LIMIT 10", now(), now())) await check(row)
}

export const filesInUse = () => all("SELECT source FROM tiktoks WHERE source_type='file' AND (status IN ('draft','waiting','sending','scheduled') OR (status='failed' AND updated_at>?))",
  new Date(Date.now() - 7 * 24 * HOUR).toISOString()).map(r => r.source)
