import { all, run, now } from './db.js'
import { parts } from './time.js'
import { buffer, account, status } from './tiktok.js'
import { config } from './config.js'

const DAY = 86400000
const QUERY = `query Stats($input: PostsInput!, $after: String) { posts(first: 25, after: $after, input: $input) {
  edges { node { id metricsUpdatedAt metrics { type value } } } pageInfo { endCursor hasNextPage } } }`

let checked = 0
let running = null
let problem = null

const dayIn = (date, zone) => {
  const p = parts(date, zone)
  return `${p.year}-${p.month}-${p.day}`
}

function store(row, node) {
  if (!node.metricsUpdatedAt || !node.metrics?.length) return
  const m = Object.fromEntries(node.metrics.map(x => [x.type, x.value]))
  run(`INSERT INTO tiktok_stats (tiktok_id, day, updated_at, views, likes, comments, shares, watch_seconds, watch_minutes) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tiktok_id, day) DO UPDATE SET updated_at=excluded.updated_at, views=excluded.views, likes=excluded.likes, comments=excluded.comments,
    shares=excluded.shares, watch_seconds=excluded.watch_seconds, watch_minutes=excluded.watch_minutes`,
  row.id, dayIn(node.metricsUpdatedAt, row.timezone), node.metricsUpdatedAt, m.views || 0, m.reactions || 0, m.comments || 0, m.shares || m.reposts || 0,
  m.averageTimeWatched || 0, m.totalTimeWatched || 0)
}

async function load() {
  const since = new Date(Date.now() - 30 * DAY).toISOString()
  const mine = new Map(all("SELECT id, buffer_id, timezone FROM tiktoks WHERE status='published' AND buffer_id IS NOT NULL AND publish_at>?", since).map(r => [r.buffer_id, r]))
  if (!mine.size) return
  const { id, organization } = await account()
  let after = null
  for (let page = 0; page < 8; page++) {
    const { posts } = await buffer(QUERY, { after, input: { organizationId: organization, filter: { status: ['sent'], channelIds: [id], startDate: since } } })
    for (const { node } of posts.edges || []) if (mine.has(node.id)) store(mine.get(node.id), node)
    if (!posts.pageInfo?.hasNextPage) break
    after = posts.pageInfo.endCursor
  }
}

export function refresh(maxAge = 0) {
  if (!config.buffer.key || Date.now() - checked < maxAge) return Promise.resolve()
  running ||= load().then(() => { problem = null }, error => {
    if (!error.status) console.error(error)
    problem = error.denied ? 'The Buffer key cannot read statistics. Create a key that allows insights and update BUFFER_API_KEY.' : error.status ? error.message : 'The statistics could not be read'
  }).finally(() => { checked = Date.now(); running = null })
  return running
}

const SUMS = ['views', 'likes', 'comments', 'shares']

export async function analytics({ days = 28 } = {}) {
  const state = await status()
  if (state.ready) await refresh(config.buffer.statsMs)
  const videos = all("SELECT id, caption, publish_at, timezone, url FROM tiktoks WHERE status='published' ORDER BY publish_at DESC")
  const history = Map.groupBy(all('SELECT * FROM tiktok_stats ORDER BY day'), s => s.tiktok_id)
  const gained = new Map()
  const list = videos.map(v => {
    const seen = history.get(v.id) || []
    let before = null
    for (const s of seen) {
      const day = gained.get(s.day) || Object.fromEntries(SUMS.map(k => [k, 0]))
      for (const k of SUMS) day[k] += Math.max(0, s[k] - (before?.[k] || 0))
      gained.set(s.day, day)
      before = s
    }
    const last = seen.at(-1)
    return {
      id: v.id, caption: v.caption, published_at: v.publish_at, url: v.url,
      stats: last ? { views: last.views, likes: last.likes, comments: last.comments, shares: last.shares, avg_watch_seconds: last.watch_seconds, watch_minutes: last.watch_minutes, updated_at: last.updated_at } : null
    }
  })
  const known = list.filter(v => v.stats)
  const sum = key => known.reduce((n, v) => n + v.stats[key], 0)
  const watched = known.filter(v => v.stats.avg_watch_seconds)
  const weight = watched.reduce((n, v) => n + v.stats.views, 0)
  const found = [...gained.keys()].sort()
  const span = Math.min(Math.max(1, Number(days) || 28), 365)
  const daily = []
  if (found.length) {
    const end = Date.parse(found.at(-1))
    for (let t = Math.max(Date.parse(found[0]), end - (span - 1) * DAY); t <= end; t += DAY) {
      const day = new Date(t).toISOString().slice(0, 10)
      daily.push({ day, ...(gained.get(day) || Object.fromEntries(SUMS.map(k => [k, 0]))) })
    }
  }
  return {
    account: state.account, ready: state.ready, problem: state.problem || problem,
    updated_at: known.map(v => v.stats.updated_at).sort().at(-1) || null,
    totals: { videos: list.length, videos_with_stats: known.length, views: sum('views'), likes: sum('likes'), comments: sum('comments'), shares: sum('shares'),
      avg_watch_seconds: weight ? Math.round(watched.reduce((n, v) => n + v.stats.avg_watch_seconds * v.stats.views, 0) / weight * 10) / 10 : null },
    daily, videos: list, read_at: now()
  }
}
