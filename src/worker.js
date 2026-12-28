import fs from 'node:fs'
import { config } from './config.js'
import { all, get, run, now, purgeTokens } from './db.js'
import * as yt from './youtube.js'
import * as tiktok from './tiktok.js'
import { refresh as refreshTikTok } from './tiktok-stats.js'
import { download, discard, image, mediaPath } from './media.js'
import { resourceOf, refreshAccess } from './service.js'

const TRANSIENT = new Set(['quotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'uploadLimitExceeded', 'backendError'])

const setStatus = (id, status, message = null) =>
  run('UPDATE posts SET status=?, message=?, updated_at=? WHERE id=?', status, message, now(), id)

export function recover() {
  tiktok.recover()
  run("UPDATE posts SET status='failed', message=? WHERE status='uploading' AND video_id IS NULL",
    'The server stopped during the upload. Check YouTube Studio for a partial or duplicate video, then retry.')
  run("UPDATE posts SET status='scheduled' WHERE status='uploading' AND source_type!='video'")
  run("UPDATE posts SET status='queued' WHERE status='uploading'")
}

async function thumbnail(post, videoId) {
  if (!post.thumbnail_url) return null
  try {
    const { bytes, type } = await image(post.thumbnail_url)
    await yt.setThumbnail(post.channel_id, videoId, bytes, type)
    return null
  } catch (error) {
    return `Video sent, but the thumbnail was not applied: ${error.message}`
  }
}

async function send(post) {
  let temporary = null
  let uploading = false
  setStatus(post.id, 'uploading')
  try {
    let videoId = post.video_id
    if (post.source_type === 'video') {
      await yt.updateVideo(post.channel_id, videoId, resourceOf(post))
    } else {
      const name = post.source_type === 'file' ? post.source : (temporary = await download(post.source))
      uploading = true
      const video = await yt.uploadVideo(post.channel_id, mediaPath(name), resourceOf(post))
      videoId = video.id
      run('UPDATE posts SET video_id=? WHERE id=?', videoId, post.id)
    }
    const warning = await thumbnail(post, videoId)
    setStatus(post.id, 'scheduled', warning)
    if (post.source_type === 'file') await discard(post.source)
  } catch (error) {
    const network = !error.status && !uploading
    const retry = (network || TRANSIENT.has(error.reason) || (error.status === 502 && !uploading)) && post.attempts < 5
    console.error(`post ${post.id}: ${error.message}`)
    if (retry) {
      const wait = error.reason?.includes('LimitExceeded') || error.reason === 'quotaExceeded' ? 3600000 : 60000 * 2 ** post.attempts
      run("UPDATE posts SET status='queued', message=?, attempts=attempts+1, next_try=? WHERE id=?",
        `Will retry: ${error.message}`, new Date(Date.now() + wait).toISOString(), post.id)
    } else {
      const hint = uploading && !error.google ? ' Check YouTube Studio before retrying, to avoid a duplicate.' : ''
      setStatus(post.id, 'failed', error.message + hint)
    }
  } finally {
    if (temporary) await discard(temporary)
  }
}

async function verify(post) {
  const [video] = await yt.videosById(post.channel_id, [post.video_id], 'status')
  if (!video) return setStatus(post.id, 'failed', 'The video no longer exists on YouTube.')
  const { uploadStatus, rejectionReason, failureReason, privacyStatus } = video.status
  if (['rejected', 'failed'].includes(uploadStatus)) {
    return setStatus(post.id, 'failed', `YouTube refused the video: ${rejectionReason || failureReason || uploadStatus}`)
  }
  if (privacyStatus === post.visibility) return setStatus(post.id, 'published', post.message)
  if (Date.now() - Math.max(Date.parse(post.publish_at), Date.parse(post.updated_at)) > config.lockAfterMs) {
    setStatus(post.id, 'locked', 'YouTube kept this video private. This is what happens until your Google project passes the YouTube API audit (see the setup guide).')
  }
}

let busy = false
export async function tick() {
  if (busy) return
  busy = true
  try {
    const stamp = now()
    const queue = all(`SELECT * FROM posts WHERE status='queued' AND (next_try IS NULL OR next_try<=?)
      AND (visibility='public' OR publish_at<=?) ORDER BY publish_at LIMIT 5`, stamp, stamp)
    for (const { id } of queue) {
      const fresh = get("SELECT * FROM posts WHERE id=? AND status='queued'", id)
      if (fresh) await send(fresh)
    }
    for (const post of all("SELECT * FROM posts WHERE status='scheduled' AND publish_at<=? LIMIT 20", now())) {
      await verify(post).catch(error => console.error(`verify ${post.id}: ${error.message}`))
    }
    await tiktok.tick()
  } finally {
    busy = false
  }
}

async function sweep() {
  purgeTokens()
  const used = new Set(all("SELECT source FROM posts WHERE source_type='file'").map(p => p.source).concat(tiktok.filesInUse()))
  for (const name of await fs.promises.readdir(config.mediaDir)) {
    if (used.has(name) || !/^[a-f0-9]{16}$/.test(name)) continue
    const { mtimeMs } = await fs.promises.stat(mediaPath(name))
    if (Date.now() - mtimeMs > 86400000) await discard(name)
  }
  await refreshTikTok()
  await refreshAccess()
}

export function startWorker() {
  recover()
  const guard = fn => () => fn().catch(error => console.error(error.message))
  setInterval(guard(tick), config.workerMs)
  setInterval(guard(sweep), 6 * 3600000)
  setTimeout(guard(sweep), 5000)
}
