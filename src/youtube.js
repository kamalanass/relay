import fs from 'node:fs'
import { config } from './config.js'
import { get, run, decrypt } from './db.js'
import { fail } from './errors.js'

export const SCOPES = [
  'https://www.googleapis.com/auth/youtube',
  'https://www.googleapis.com/auth/yt-analytics.readonly'
]

const access = new Map()
const CHUNK = 16 * 1024 * 1024
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function tokenRequest(params) {
  const res = await fetch(config.google.token, {
    method: 'POST',
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
    signal: AbortSignal.timeout(30000)
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw fail(502, body.error_description || body.error || 'Google sign-in failed', { reason: body.error })
  return body
}

export async function revoke(channel) {
  try {
    const res = await fetch(config.google.revoke, { method: 'POST', body: new URLSearchParams({ token: decrypt(channel.refresh_token) }), signal: AbortSignal.timeout(15000) })
    if (!res.ok && res.status !== 400) throw new Error(`Google answered ${res.status}`)
  } catch (error) {
    console.error(`revoke ${channel.id}: ${error.message}`)
  }
  access.delete(channel.id)
}

export function forget(channelId) {
  access.delete(channelId)
}

async function accessToken(channelId) {
  const cached = access.get(channelId)
  if (cached && cached.until > Date.now()) return cached.token
  const channel = get('SELECT refresh_token FROM channels WHERE id=?', channelId)
  if (!channel) throw fail(404, 'Channel not connected')
  try {
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decrypt(channel.refresh_token) })
    access.set(channelId, { token: body.access_token, until: Date.now() + (body.expires_in - 120) * 1000 })
    run('UPDATE channels SET needs_reconnect=0 WHERE id=?', channelId)
    return body.access_token
  } catch (error) {
    if (error.reason === 'invalid_grant') {
      run('UPDATE channels SET needs_reconnect=? WHERE id=? AND needs_reconnect<2', Date.now(), channelId)
      throw fail(401, 'Google access expired for this channel. Reconnect it from the dashboard.', { reason: 'reconnect' })
    }
    throw error
  }
}

async function readError(res) {
  const body = await res.json().catch(() => ({}))
  const reason = body.error?.errors?.[0]?.reason || body.error?.status
  const message = String(body.error?.message || `YouTube answered ${res.status}`).replace(/<[^>]+>/g, '')
  return fail(res.status >= 500 ? 502 : res.status, message, { reason, google: true })
}

export async function call(channelId, path, { params = {}, method = 'GET', body, headers = {}, base = config.google.api, token } = {}) {
  const url = new URL(base + path)
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(key, value)
  const raw = body instanceof Uint8Array
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token || await accessToken(channelId)}`,
      ...(body && !raw ? { 'content-type': 'application/json' } : {}),
      ...headers
    },
    body: body ? (raw ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(60000)
  })
  if (!res.ok) throw await readError(res)
  return res
}

const json = async (...args) => (await call(...args)).json()

export const report = (channelId, params) =>
  json(channelId, '/v2/reports', { base: config.google.analytics, params: { ids: 'channel==MINE', ...params } })

export async function channelInfo(channelId, params, token) {
  const body = await json(channelId, '/youtube/v3/channels', {
    params: { part: 'snippet,statistics,contentDetails', ...params }, token
  })
  return (body.items || []).map(item => ({
    id: item.id,
    title: item.snippet.title,
    handle: item.snippet.customUrl || null,
    thumb: item.snippet.thumbnails?.default?.url || null,
    uploads: item.contentDetails?.relatedPlaylists?.uploads || null,
    subscribers: item.statistics?.hiddenSubscriberCount ? null : Number(item.statistics?.subscriberCount || 0),
    views: Number(item.statistics?.viewCount || 0),
    videos: Number(item.statistics?.videoCount || 0)
  }))
}

export async function videosById(channelId, ids, part = 'snippet,statistics,contentDetails,status') {
  const items = []
  for (let i = 0; i < ids.length; i += 50) {
    const body = await json(channelId, '/youtube/v3/videos', { params: { part, id: ids.slice(i, i + 50).join(',') } })
    items.push(...(body.items || []))
  }
  return items
}

export async function uploads(channelId, playlistId, limit) {
  const ids = []
  let pageToken
  while (ids.length < limit) {
    let body
    try {
      body = await json(channelId, '/youtube/v3/playlistItems', {
        params: { part: 'contentDetails', playlistId, maxResults: Math.min(50, limit - ids.length), pageToken }
      })
    } catch (error) {
      if (error.reason === 'playlistNotFound') return []
      throw error
    }
    ids.push(...(body.items || []).map(item => item.contentDetails.videoId))
    pageToken = body.nextPageToken
    if (!pageToken) break
  }
  return videosById(channelId, ids)
}

export async function updateVideo(channelId, videoId, { snippet, status }) {
  const [current] = await videosById(channelId, [videoId], 'snippet,status')
  if (!current) throw fail(404, 'Video not found on this channel')
  const old = current.snippet
  const body = {
    id: videoId,
    snippet: {
      title: old.title, description: old.description, tags: old.tags || [], categoryId: old.categoryId,
      ...(old.defaultLanguage ? { defaultLanguage: old.defaultLanguage } : {}),
      ...(old.defaultAudioLanguage ? { defaultAudioLanguage: old.defaultAudioLanguage } : {}),
      ...snippet
    }
  }
  if (status) {
    const kept = current.status
    body.status = {
      privacyStatus: kept.privacyStatus, embeddable: kept.embeddable, license: kept.license,
      publicStatsViewable: kept.publicStatsViewable, selfDeclaredMadeForKids: kept.selfDeclaredMadeForKids,
      containsSyntheticMedia: kept.containsSyntheticMedia, ...status
    }
  }
  return json(channelId, '/youtube/v3/videos', {
    method: 'PUT', params: { part: status ? 'snippet,status' : 'snippet' }, body
  })
}

export async function setThumbnail(channelId, videoId, image, type) {
  await call(channelId, '/upload/youtube/v3/thumbnails/set', {
    method: 'POST', params: { videoId, uploadType: 'media' }, body: image, headers: { 'content-type': type }
  })
}

const nextByte = res => {
  const range = res.headers.get('range')
  return range ? Number(range.split('-')[1]) + 1 : 0
}

export async function uploadVideo(channelId, file, resource) {
  const { size } = await fs.promises.stat(file)
  const start = await call(channelId, '/upload/youtube/v3/videos', {
    method: 'POST',
    params: { uploadType: 'resumable', part: 'snippet,status' },
    body: resource,
    headers: { 'x-upload-content-length': String(size), 'x-upload-content-type': 'video/*' }
  })
  const session = start.headers.get('location')
  if (!session) throw fail(502, 'YouTube did not open an upload session')
  const handle = await fs.promises.open(file)
  let offset = 0
  let failures = 0
  let probe = false
  try {
    while (true) {
      try {
        let res
        if (probe) {
          res = await fetch(session, { method: 'PUT', headers: { 'content-range': `bytes */${size}` }, signal: AbortSignal.timeout(60000) })
        } else {
          const buffer = Buffer.alloc(Math.min(CHUNK, size - offset))
          await handle.read(buffer, 0, buffer.length, offset)
          res = await fetch(session, {
            method: 'PUT', body: buffer,
            headers: { 'content-range': `bytes ${offset}-${offset + buffer.length - 1}/${size}` },
            signal: AbortSignal.timeout(20 * 60000)
          })
        }
        if (res.ok) return await res.json()
        if (res.status === 308) {
          const next = nextByte(res)
          await res.arrayBuffer()
          if (next > offset) failures = 0
          offset = next
          probe = false
          continue
        }
        const error = await readError(res)
        if (res.status < 500) throw Object.assign(error, { final: true })
        throw error
      } catch (error) {
        if (error.final || ++failures > 6) throw error
        probe = true
        await sleep(Math.min(60000, 1000 * 2 ** failures))
      }
    }
  } finally {
    await handle.close()
  }
}
