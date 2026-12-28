import fs from 'node:fs'
import { all, get, run, now, uid } from './db.js'
import { fail } from './errors.js'
import { parseWhen, toLocal, day, assertZone } from './time.js'
import * as yt from './youtube.js'
import * as tiktok from './tiktok.js'
import { directLink, discard, mediaPath } from './media.js'

const memo = new Map()
async function cached(key, ttl, load) {
  const hit = memo.get(key)
  if (hit && hit.until > Date.now()) return hit.value
  const value = await load()
  if (memo.size > 500) memo.clear()
  memo.set(key, { value, until: Date.now() + ttl })
  return value
}
const TEN_MIN = 600000

const publicChannel = c => ({
  id: c.id, title: c.title, handle: c.handle, thumb: c.thumb, timezone: c.timezone,
  made_for_kids: !!c.made_for_kids, needs_reconnect: !!c.needs_reconnect
})

export const listChannels = () => all('SELECT * FROM channels ORDER BY created_at').map(publicChannel)

export function channel(id) {
  const row = id
    ? get('SELECT * FROM channels WHERE id=?', id)
    : all('SELECT * FROM channels').length === 1 ? get('SELECT * FROM channels') : null
  if (!row) throw fail(404, id ? 'Channel not connected' : 'Several or no channels are connected: give a channel_id')
  return row
}

export function updateChannel(id, input) {
  const row = channel(id)
  run('UPDATE channels SET timezone=?, made_for_kids=? WHERE id=?',
    assertZone(input.timezone ?? row.timezone), Number(input.made_for_kids ?? row.made_for_kids), id)
  return publicChannel(channel(id))
}

export async function removeChannel(id) {
  const ch = channel(id)
  for (const post of all('SELECT id FROM posts WHERE channel_id=?', id)) await tiktok.cancelForPost(post.id).catch(error => console.error(`tiktok ${post.id}: ${error.message}`))
  await yt.revoke(ch)
  for (const post of all("SELECT * FROM posts WHERE channel_id=? AND source_type='file'", id)) await discard(post.source)
  run('DELETE FROM posts WHERE channel_id=?', id)
  run('DELETE FROM competitors WHERE channel_id=?', id)
  run('DELETE FROM channels WHERE id=?', id)
  yt.forget(id)
}

function present(post, zone) {
  return {
    id: post.id, channel_id: post.channel_id, title: post.title, description: post.description,
    tags: JSON.parse(post.tags), category_id: post.category_id, source_type: post.source_type,
    source: post.source_type === 'file' ? null : post.source, thumbnail_url: post.thumbnail_url,
    publish_at: post.publish_at, publish_at_local: toLocal(post.publish_at, zone), timezone: zone,
    visibility: post.visibility, made_for_kids: !!post.made_for_kids, ai_generated: !!post.synthetic,
    status: post.status, message: post.message,
    video_id: post.video_id, video_url: post.video_id ? `https://youtu.be/${post.video_id}` : null,
    tiktok: tiktok.ofPost(post.id)
  }
}

export function listPosts({ channel_id, status, from, to, limit = 200 } = {}) {
  const zones = Object.fromEntries(all('SELECT id, timezone FROM channels').map(c => [c.id, c.timezone]))
  const where = []
  const args = []
  if (channel_id) { where.push('channel_id=?'); args.push(channel(channel_id).id) }
  if (status) { where.push('status=?'); args.push(status) }
  const zone = channel_id ? zones[channel_id] : Object.values(zones)[0] || 'UTC'
  if (from) { where.push('publish_at>=?'); args.push(parseWhen(from, zone)) }
  if (to) { where.push('publish_at<?'); args.push(parseWhen(to, zone)) }
  const sql = `SELECT * FROM posts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY publish_at LIMIT ?`
  return all(sql, ...args, limit).map(p => present(p, zones[p.channel_id] || 'UTC'))
}

function findPost(id) {
  const post = get('SELECT * FROM posts WHERE id=?', id)
  if (!post) throw fail(404, 'Post not found')
  return post
}

export const getPost = id => {
  const post = findPost(id)
  return present(post, channel(post.channel_id).timezone)
}

function checkText({ title, description, tags }) {
  if (!title?.trim()) throw fail(400, 'A title is required')
  if ([...title].length > 100) throw fail(400, 'YouTube titles are limited to 100 characters')
  if (/[<>]/.test(title + description)) throw fail(400, 'YouTube refuses the characters < and > in titles and descriptions')
  if (Buffer.byteLength(description) > 5000) throw fail(400, 'YouTube descriptions are limited to 5000 bytes')
  if (tags.reduce((n, t) => n + t.length + (/\s/.test(t) ? 3 : 1), 0) > 500) throw fail(400, 'Tags are limited to 500 characters in total')
}

function checkLink(link) {
  try {
    if (!/^https?:$/.test(new URL(link).protocol)) throw 0
    directLink(link)
  } catch (error) {
    throw error?.status ? error : fail(400, 'This is not a valid link')
  }
}

export async function createPost(input) {
  const ch = channel(input.channel_id)
  const sources = ['video_url', 'file_id', 'youtube_video_id'].filter(k => input[k])
  if (sources.length !== 1) throw fail(400, 'Give exactly one video source: a link, an uploaded file or an existing YouTube video id')
  const type = { video_url: 'url', file_id: 'file', youtube_video_id: 'video' }[sources[0]]
  const source = input[sources[0]]
  const text = { title: input.title, description: input.description || '', tags: input.tags || [] }
  checkText(text)
  if (type === 'url') checkLink(source)
  if (input.thumbnail_url) checkLink(input.thumbnail_url)
  if (type === 'file' && !fs.existsSync(mediaPath(source))) throw fail(400, 'Uploaded file not found')
  if (type === 'video') {
    const [video] = await yt.videosById(ch.id, [source], 'snippet,status')
    if (!video || video.snippet.channelId !== ch.id) throw fail(400, 'This video is not on the selected channel')
    if (video.status.privacyStatus !== 'private') throw fail(400, 'Only a private video can be scheduled')
    if (get("SELECT id FROM posts WHERE video_id=? AND status NOT IN ('failed')", source)) throw fail(409, 'This video is already in the planner')
  }
  const at = input.publish_at ? parseWhen(input.publish_at, ch.timezone) : now()
  if (Date.parse(at) < Date.now() - 5 * 60000 && !input.draft) throw fail(400, 'The publishing time is in the past')
  const caption = input.tiktok_caption?.trim() || tiktok.captionFor(text)
  if (input.tiktok) {
    tiktok.assertReady()
    tiktok.checkCaption(caption)
    if (type === 'video') throw fail(400, 'A video that is already on YouTube cannot be sent to TikTok: give a link or an uploaded file')
    if ((input.visibility || 'public') !== 'public') throw fail(400, 'Only a public video can also go to TikTok')
  }
  const id = uid()
  run(`INSERT INTO posts (id, channel_id, title, description, tags, category_id, source_type, source, video_id, thumbnail_url,
    publish_at, visibility, made_for_kids, synthetic, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, ch.id, text.title.trim(), text.description, JSON.stringify(text.tags), input.category_id || '24', type, source,
  type === 'video' ? source : null, input.thumbnail_url || null, at, input.visibility || 'public',
  Number(input.made_for_kids ?? ch.made_for_kids), Number(input.ai_generated ?? false), input.draft ? 'draft' : 'queued', now(), now())
  if (input.tiktok) tiktok.add({ post_id: id, caption, source_type: type, source, publish_at: at, timezone: ch.timezone, ai: input.ai_generated, draft: input.draft })
  return getPost(id)
}

export const resourceOf = post => ({
  snippet: { title: post.title, description: post.description, tags: JSON.parse(post.tags), categoryId: post.category_id },
  status: {
    ...(post.visibility === 'public' && Date.parse(post.publish_at) > Date.now() + 60000
      ? { privacyStatus: 'private', publishAt: post.publish_at }
      : { privacyStatus: post.visibility }),
    selfDeclaredMadeForKids: !!post.made_for_kids,
    containsSyntheticMedia: !!post.synthetic
  }
})

export async function updatePost(id, input) {
  const post = findPost(id)
  const ch = channel(post.channel_id)
  if (post.status === 'uploading') throw fail(409, 'This video is being sent to YouTube. Try again in a moment.')
  const merged = { ...post }
  for (const key of ['title', 'description', 'category_id', 'visibility']) if (input[key] !== undefined) merged[key] = input[key]
  if (input.tags) merged.tags = JSON.stringify(input.tags)
  if (input.thumbnail_url !== undefined) {
    if (input.thumbnail_url) checkLink(input.thumbnail_url)
    merged.thumbnail_url = input.thumbnail_url || null
  }
  if (input.made_for_kids !== undefined) merged.made_for_kids = Number(input.made_for_kids)
  if (input.ai_generated !== undefined) merged.synthetic = Number(input.ai_generated)
  if (input.publish_at) merged.publish_at = parseWhen(input.publish_at, ch.timezone)
  checkText({ ...merged, tags: JSON.parse(merged.tags) })

  const live = ['scheduled', 'published', 'locked'].includes(post.status)
  if (live && ['published', 'locked'].includes(post.status) && (input.publish_at || input.visibility)) {
    throw fail(400, 'This video has already reached its publishing time. Change its visibility in YouTube Studio.')
  }
  if (live && input.thumbnail_url) throw fail(400, 'The video is already on YouTube. Change its thumbnail in YouTube Studio.')
  if (post.status === 'scheduled' && input.publish_at && Date.parse(merged.publish_at) < Date.now()) throw fail(400, 'The publishing time is in the past')
  if (input.visibility && input.visibility !== 'public' && ['draft', 'waiting', 'sending', 'scheduled'].includes(tiktok.ofPost(id)?.status)) throw fail(400, 'This video is also planned on TikTok, where it would be public. Cancel the TikTok post first.')
  if (input.publish_at) await tiktok.move(id, merged.publish_at)
  if (live) {
    const resource = resourceOf(merged)
    if (post.status !== 'scheduled') delete resource.status
    await yt.updateVideo(ch.id, post.video_id, resource)
  }
  let status = post.status
  if (!live) {
    if (input.draft === true) status = 'draft'
    if (input.draft === false || (post.status === 'failed' && input.draft === undefined)) {
      if (Date.parse(merged.publish_at) < Date.now() - 5 * 60000) throw fail(400, 'The publishing time is in the past: choose a new one')
      if (post.source_type === 'file' && !fs.existsSync(mediaPath(post.source))) throw fail(400, 'The uploaded file is no longer stored here. Create the post again.')
      status = 'queued'
    }
  }
  run(`UPDATE posts SET title=?, description=?, tags=?, category_id=?, visibility=?, thumbnail_url=?, made_for_kids=?, synthetic=?,
    publish_at=?, status=?, message=?, attempts=0, next_try=NULL, updated_at=? WHERE id=?`,
  merged.title, merged.description, merged.tags, merged.category_id, merged.visibility, merged.thumbnail_url, merged.made_for_kids,
  merged.synthetic, merged.publish_at, status, live ? post.message : null, now(), id)
  if (!live && status !== post.status) tiktok.release(id, status === 'draft')
  return getPost(id)
}

export async function deletePost(id) {
  const post = findPost(id)
  if (post.status === 'uploading') throw fail(409, 'This video is being sent to YouTube. Try again in a moment.')
  await tiktok.cancelForPost(id)
  let note = 'Removed from the planner.'
  if (post.status === 'scheduled') {
    const [video] = await yt.videosById(post.channel_id, [post.video_id], 'status')
    if (video?.status.publishAt) {
      await yt.updateVideo(post.channel_id, post.video_id, { status: { privacyStatus: 'private' } })
      note = 'Publishing cancelled. The video stays private on your channel; delete it in YouTube Studio if you no longer want it.'
    } else if (video) {
      note = 'Removed from the planner. The video is still on YouTube with its current visibility.'
    }
  } else if (['published', 'locked'].includes(post.status)) {
    note = 'Removed from the planner. The video itself is still on YouTube.'
  }
  if (post.source_type === 'file') await discard(post.source)
  run('DELETE FROM posts WHERE id=?', id)
  return { deleted: id, note }
}

const DAILY = ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'averageViewPercentage', 'likes', 'comments', 'shares', 'subscribersGained', 'subscribersLost']

const rows = body => (body.rows || []).map(r => Object.fromEntries(body.columnHeaders.map((h, i) => [h.name, r[i]])))

function period({ days = 28, from, to }) {
  const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v)
  if (from || to) {
    if (!isDay(from) || !isDay(to) || from > to) throw fail(400, 'Give from and to as YYYY-MM-DD')
    return { from, to, length: Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1 }
  }
  const length = Math.min(Math.max(1, Number(days) || 28), 730)
  return { from: day(-length), to: day(-1), length }
}

export async function analytics(input) {
  const ch = channel(input.channel_id)
  const p = period(input)
  return cached(`a:${ch.id}:${p.from}:${p.to}`, TEN_MIN, async () => {
    const shift = d => new Date(Date.parse(d) - p.length * 86400000).toISOString().slice(0, 10)
    const query = (from, to) => yt.report(ch.id, { startDate: from, endDate: to, metrics: DAILY.join(','), dimensions: 'day', sort: 'day' }).then(rows)
    const sum = async (from, to) => {
      const [r = {}] = rows(await yt.report(ch.id, { startDate: from, endDate: to, metrics: DAILY.join(',') }))
      return {
        views: r.views || 0, watch_minutes: r.estimatedMinutesWatched || 0, avg_view_seconds: r.averageViewDuration || 0,
        avg_view_percent: r.averageViewPercentage || 0, likes: r.likes || 0, comments: r.comments || 0, shares: r.shares || 0,
        subscribers_gained: r.subscribersGained || 0, subscribers_lost: r.subscribersLost || 0
      }
    }
    const [current, totals, previous, info] = await Promise.all([
      query(p.from, p.to), sum(p.from, p.to), sum(shift(p.from), shift(p.to)), yt.channelInfo(ch.id, { id: ch.id })
    ])
    return {
      channel: { id: ch.id, title: ch.title, subscribers: info[0]?.subscribers, lifetime_views: info[0]?.views, videos: info[0]?.videos },
      from: p.from, to: p.to, last_day_with_data: current.at(-1)?.day || null,
      totals, previous_totals: previous, daily: current
    }
  })
}

const BREAKDOWNS = {
  traffic_source: { dimensions: 'insightTrafficSourceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' },
  country: { dimensions: 'country', metrics: 'views,estimatedMinutesWatched,averageViewPercentage', sort: '-views', maxResults: 25 },
  device: { dimensions: 'deviceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' },
  content_type: { dimensions: 'creatorContentType', metrics: 'views,estimatedMinutesWatched,averageViewPercentage' },
  age_gender: { dimensions: 'ageGroup,gender', metrics: 'viewerPercentage' }
}
export const BREAKDOWN_NAMES = Object.keys(BREAKDOWNS)

export async function breakdown(input) {
  const ch = channel(input.channel_id)
  const p = period(input)
  const spec = BREAKDOWNS[input.by]
  if (!spec) throw fail(400, `Choose one of: ${BREAKDOWN_NAMES.join(', ')}`)
  return cached(`b:${input.by}:${ch.id}:${p.from}:${p.to}`, TEN_MIN, async () => ({
    from: p.from, to: p.to, by: input.by, rows: rows(await yt.report(ch.id, { startDate: p.from, endDate: p.to, ...spec }))
  }))
}

const seconds = iso => {
  const m = (iso || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/) || []
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0)
}

const presentVideo = v => ({
  id: v.id, title: v.snippet.title, published_at: v.snippet.publishedAt, thumb: v.snippet.thumbnails?.medium?.url || null,
  seconds: seconds(v.contentDetails?.duration), privacy: v.status?.privacyStatus, publish_at: v.status?.publishAt || null,
  made_for_kids: v.status?.madeForKids ?? null, views: Number(v.statistics?.viewCount || 0),
  likes: Number(v.statistics?.likeCount || 0), comments: Number(v.statistics?.commentCount || 0), url: `https://youtu.be/${v.id}`
})

export async function videos(input) {
  const ch = channel(input.channel_id)
  const limit = Math.min(input.limit || 50, 200)
  return cached(`v:${ch.id}:${limit}`, 120000, async () => (await yt.uploads(ch.id, ch.uploads, limit)).map(presentVideo))
}

export async function topVideos(input) {
  const ch = channel(input.channel_id)
  const p = period(input)
  const limit = Math.min(input.limit || 10, 50)
  return cached(`t:${ch.id}:${p.from}:${p.to}:${limit}`, TEN_MIN, async () => {
    const list = rows(await yt.report(ch.id, {
      startDate: p.from, endDate: p.to, dimensions: 'video', sort: '-views', maxResults: limit,
      metrics: 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares,subscribersGained'
    }))
    const meta = new Map((await yt.videosById(ch.id, list.map(r => r.video))).map(v => [v.id, presentVideo(v)]))
    return {
      from: p.from, to: p.to,
      videos: list.map(({ video, ...stats }) => {
        const m = meta.get(video)
        return { id: video, title: m?.title || 'Deleted video', thumb: m?.thumb || null, published_at: m?.published_at || null, seconds: m?.seconds || null, ...stats }
      })
    }
  })
}

export async function retention(input) {
  const ch = channel(input.channel_id)
  const body = await yt.report(ch.id, {
    startDate: '2015-01-01', endDate: day(-1), dimensions: 'elapsedVideoTimeRatio', filters: `video==${input.video_id}`,
    metrics: 'audienceWatchRatio,relativeRetentionPerformance'
  })
  return { video_id: input.video_id, points: rows(body) }
}

export async function addCompetitor(input) {
  const ch = channel(input.channel_id)
  const raw = input.handle.trim()
  const id = raw.match(/(UC[\w-]{22})/)?.[1]
  const handle = raw.match(/@([^\s/?]+)/)?.[1] || raw
  const [info] = await yt.channelInfo(ch.id, id ? { id } : { forHandle: handle })
  if (!info) throw fail(404, 'No YouTube channel found with this handle')
  if (info.id === ch.id) throw fail(400, 'This is your own channel')
  if (get('SELECT count(*) n FROM competitors WHERE channel_id=?', ch.id).n >= 20) throw fail(400, 'Up to 20 competitors per channel')
  run('INSERT OR REPLACE INTO competitors VALUES (?,?,?,?,?,?)', ch.id, info.id, info.title, info.handle, info.thumb, info.uploads)
  return { id: info.id, title: info.title, handle: info.handle, subscribers: info.subscribers }
}

export function removeCompetitor(input) {
  const ch = channel(input.channel_id)
  if (!run('DELETE FROM competitors WHERE channel_id=? AND yt_id=?', ch.id, input.competitor_id).changes) throw fail(404, 'Competitor not found')
  return { removed: input.competitor_id }
}

export async function competitors(input) {
  const ch = channel(input.channel_id)
  const list = all('SELECT * FROM competitors WHERE channel_id=? ORDER BY title', ch.id)
  return Promise.all([{ yt_id: ch.id, uploads: ch.uploads, own: true }, ...list].map(c => cached(`c:${c.yt_id}`, 60 * 60000, async () => {
    const [info] = await yt.channelInfo(ch.id, { id: c.yt_id })
    if (!info) return { id: c.yt_id, title: c.title, missing: true }
      const recent = (await yt.uploads(ch.id, info.uploads, 30)).map(presentVideo).filter(v => v.privacy === 'public')
    const month = recent.filter(v => Date.now() - Date.parse(v.published_at) < 30 * 86400000)
    return {
      id: info.id, title: info.title, handle: info.handle, thumb: info.thumb, own: !!c.own,
      subscribers: info.subscribers, lifetime_views: info.views, uploads_last_30_days: month.length,
      uploads_capped: month.length === 30,
      top_recent: [...recent].sort((a, b) => b.views - a.views).slice(0, 5).map(({ id, title, views, published_at, seconds, url }) => ({ id, title, views, published_at, seconds, url }))
    }
  })))
}

export async function refreshAccess() {
  for (const ch of all('SELECT * FROM channels')) {
    if (ch.needs_reconnect > 1 && Date.now() - ch.needs_reconnect > 25 * 86400000) {
      await removeChannel(ch.id)
      continue
    }
    try {
      const [info] = await yt.channelInfo(ch.id, { mine: 'true' })
      if (info) run('UPDATE channels SET title=?, handle=?, thumb=?, uploads=? WHERE id=?', info.title, info.handle, info.thumb, info.uploads, ch.id)
      for (const c of all('SELECT * FROM competitors WHERE channel_id=?', ch.id)) {
        const [other] = await yt.channelInfo(ch.id, { id: c.yt_id })
        if (other) run('UPDATE competitors SET title=?, handle=?, thumb=?, uploads=? WHERE channel_id=? AND yt_id=?', other.title, other.handle, other.thumb, other.uploads, ch.id, c.yt_id)
        else run('DELETE FROM competitors WHERE channel_id=? AND yt_id=?', ch.id, c.yt_id)
      }
    } catch (error) {
      console.error(`refresh ${ch.id}: ${error.message}`)
    }
  }
}
