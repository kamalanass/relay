const app = document.getElementById('app')
const tip = document.getElementById('tip')
const S = { state: null, channel: null, days: 28, metric: 'views', tiktok: 'views', month: null, posts: [] }

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const nf = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const full = new Intl.NumberFormat('en')
const num = v => v === null || v === undefined ? '–' : Math.abs(v) >= 10000 ? nf.format(v) : full.format(Math.round(v))
const clock = s => s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(Math.round(s % 60)).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`
const dayName = d => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const minutes = m => m >= 600 ? `${num(m / 60)} h` : `${num(m)} min`

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method, headers: { 'x-relay': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body)
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401 && path !== '/login' && data.error === 'Sign in first') { gate(); throw new Error('') }
  if (!res.ok) throw new Error(data.error || 'Something went wrong')
  return data
}
const q = (path, extra = {}) => api(`${path}?${new URLSearchParams({ channel_id: S.channel, ...extra })}`)

let toastTimer
function toast(message, bad = false) {
  if (!message) return
  const el = document.getElementById('toast')
  el.textContent = message
  el.className = bad ? 'bad' : ''
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, bad ? 8000 : 5000)
}
const attempt = fn => async (...args) => { try { return await fn(...args) } catch (e) { toast(e.message, true) } }

function gate() {
  app.className = ''
  document.body.className = 'gate'
  app.innerHTML = `<main class="gate-box"><p class="brand">Relay</p><h1>Sign in to your channels</h1>
    <form><label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label>
    <p class="error" role="alert" hidden></p><button class="primary">Sign in</button></form><p class="muted"><a href="/about">About</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p></main>`
  app.querySelector('form').onsubmit = async e => {
    e.preventDefault()
    try {
      await api('/login', { method: 'POST', body: { password: e.target.password.value } })
      start()
    } catch (error) {
      const p = app.querySelector('.error')
      p.textContent = error.message
      p.hidden = false
    }
  }
}

const VIEWS = { overview: 'Overview', planner: 'Planner', videos: 'Videos', tiktok: 'TikTok', competitors: 'Competitors', settings: 'Connections' }
const view = () => VIEWS[location.hash.slice(1)] ? location.hash.slice(1) : 'overview'
const current = () => S.state.channels.find(c => c.id === S.channel)

async function start() {
  S.state = await api('/state')
  document.body.className = ''
  let saved = null
  try { saved = localStorage.getItem('channel') } catch {}
  S.channel = S.state.channels.find(c => c.id === (S.channel || saved))?.id || S.state.channels[0]?.id || null
  app.className = 'shell'
  app.innerHTML = `<header class="rail"><div class="top"><p class="brand">Relay</p>
    ${S.state.channels.length ? `<select aria-label="Channel" id="pick">${S.state.channels.map(c => `<option value="${esc(c.id)}" ${c.id === S.channel ? 'selected' : ''}>${esc(c.title)}</option>`).join('')}</select>` : ''}</div>
    <nav>${Object.entries(VIEWS).map(([k, v]) => `<a href="#${k}">${v}</a>`).join('')}</nav>
    <div class="foot"><p class="links"><a href="/privacy">Privacy</a><a href="/terms">Terms</a></p><button id="out">Sign out</button></div></header><main class="page" id="page"></main>`
  const pick = document.getElementById('pick')
  if (pick) pick.onchange = () => {
    S.channel = pick.value
    try { localStorage.setItem('channel', S.channel) } catch {}
    render()
  }
  document.getElementById('out').onclick = attempt(async () => { await api('/logout', { method: 'POST' }); S.channel = null; gate() })
  render()
}

let turn = 0
async function render() {
  if (!S.state) return
  const mine = ++turn
  const name = view()
  tip.hidden = true
  document.querySelectorAll('.rail nav a').forEach(a => a.hash === `#${name}` ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'))
  const page = document.getElementById('page')
  if (!S.channel && !['settings', 'tiktok'].includes(name)) {
    page.innerHTML = `<div class="card empty"><h2>Connect your first YouTube channel</h2><p>Your analytics and planner appear here once it is linked.</p><a class="primary" href="#settings">Open connections</a></div>`
    return
  }
  const reviewer = S.state.role === 'review' ? '<p class="note" style="margin-bottom:16px">Reviewer account: everything is visible, but nothing can be changed.</p>' : ''
  const warning = reviewer + (current()?.needs_reconnect ? `<p class="note" style="margin-bottom:16px">Google access expired for this channel. <a href="/connect/google">Reconnect it</a></p>` : '')
  if (page.dataset.view !== name) page.innerHTML = `<div class="head"><h1>${VIEWS[name]}</h1></div><p class="muted">Loading…</p>`
  page.dataset.view = name
  try {
    const { html, bind } = await screens[name]()
    if (mine !== turn) return
    page.innerHTML = warning + html
    bind?.(page)
  } catch (error) {
    if (mine !== turn || !error.message) return
    page.innerHTML = `${warning}<div class="head"><h1>${VIEWS[name]}</h1></div><div class="card empty"><h2>This page could not load</h2><p>${esc(error.message)}</p><button class="primary" id="again">Try again</button></div>`
    document.getElementById('again').onclick = render
  }
}

const head = (title, sub, actions = '') => `<div class="head"><div><h1>${esc(title)}</h1>${sub ? `<p>${esc(sub)}</p>` : ''}</div><div class="row">${actions}</div></div>`
const video = (v, sub) => `<div class="vid">${v.thumb ? `<img src="${esc(v.thumb)}" alt="" loading="lazy">` : '<div class="ph"></div>'}<div><b>${esc(v.title)}</b><small>${sub}</small></div></div>`

const METRICS = {
  views: { label: 'Views', total: 'views', daily: r => r.views, show: num },
  watch: { label: 'Watch time', total: 'watch_minutes', daily: r => r.estimatedMinutesWatched, show: minutes },
  percent: { label: 'Average viewed', total: 'avg_view_percent', daily: r => r.averageViewPercentage, show: v => `${Math.round(v * 10) / 10}%`, points: true },
  subs: { label: 'Subscribers gained', total: 'subscribers_gained', daily: r => r.subscribersGained, show: num },
  likes: { label: 'Likes', total: 'likes', daily: r => r.likes, show: num }
}

function change(m, now, before) {
  if (!before) return '<small>no earlier data</small>'
  const diff = m.points ? now - before : (now - before) / Math.abs(before) * 100
  const text = `${diff > 0 ? '▲' : diff < 0 ? '▼' : ''} ${Math.abs(diff).toFixed(Math.abs(diff) < 10 ? 1 : 0)}${m.points ? ' pts' : '%'}`
  return `<small class="${diff > 0 ? 'up' : diff < 0 ? 'down' : ''}">${text}</small>`
}

function lineChart(host, points, show) {
  const draw = () => {
    const W = host.clientWidth
    if (!W) return
    const H = 240, L = 48, R = 10, T = 12, B = 26
    const hi = Math.max(0, ...points.map(p => p.y))
    const lo = Math.min(0, ...points.map(p => p.y))
    const rough = (hi - lo || 1) / 4
    const mag = 10 ** Math.floor(Math.log10(rough))
    const step = [1, 2, 5, 10].map(k => k * mag).find(k => k >= rough)
    const top = Math.ceil((hi || 1) / step) * step
    const low = Math.floor(lo / step) * step
    const x = i => L + (points.length < 2 ? .5 : i / (points.length - 1)) * (W - L - R)
    const y = v => T + (top - v) / (top - low) * (H - T - B)
    const ticks = []
    for (let v = low; v <= top + step / 2; v += step) ticks.push(v)
    const every = Math.max(1, Math.ceil(points.length / (W / 90)))
    const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join('')
    host.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily values">
      ${ticks.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${nf.format(v)}</text>`).join('')}
      ${points.map((p, i) => i % every ? '' : `<text x="${x(i)}" y="${H - 6}" text-anchor="${i ? 'middle' : 'start'}">${dayName(p.x)}</text>`).join('')}
      <path d="${path}L${x(points.length - 1)},${y(0)}L${x(0)},${y(0)}Z" fill="var(--wash)"/><path d="${path}" fill="none" stroke="var(--series)" stroke-width="2" stroke-linejoin="round"/>
      <g class="hot" visibility="hidden"><line y1="${T}" y2="${H - B}" stroke="var(--muted-line)"/><circle r="5" fill="var(--series)" stroke="var(--card)" stroke-width="2"/></g></svg>`
    const svg = host.firstChild
    const hot = svg.querySelector('.hot')
    svg.onpointermove = e => {
      const box = svg.getBoundingClientRect()
      const i = Math.max(0, Math.min(points.length - 1, Math.round((e.clientX - box.left - L) / (W - L - R) * (points.length - 1))))
      hot.setAttribute('visibility', 'visible')
      hot.firstChild.setAttribute('x1', x(i))
      hot.firstChild.setAttribute('x2', x(i))
      hot.lastChild.setAttribute('cx', x(i))
      hot.lastChild.setAttribute('cy', y(points[i].y))
      tip.innerHTML = `${esc(dayName(points[i].x))}<br><b>${esc(show(points[i].y))}</b>`
      tip.hidden = false
      tip.style.left = `${Math.min(innerWidth - 130, box.left + x(i) + 12)}px`
      tip.style.top = `${box.top + y(points[i].y) - 20}px`
    }
    svg.onpointerleave = () => { tip.hidden = true; hot.setAttribute('visibility', 'hidden') }
  }
  new ResizeObserver(draw).observe(host)
}

const TRAFFIC = {
  SHORTS: 'Shorts feed', YT_SEARCH: 'YouTube search', RELATED_VIDEO: 'Suggested videos', SUBSCRIBER: 'Home and subscriptions', YT_CHANNEL: 'Channel pages',
  EXT_URL: 'Other websites', NO_LINK_OTHER: 'Direct or unknown', PLAYLIST: 'Playlists', YT_OTHER_PAGE: 'Other YouTube pages', NOTIFICATION: 'Notifications',
  END_SCREEN: 'End screens', YT_PLAYLIST_PAGE: 'Playlist pages', NO_LINK_EMBEDDED: 'Embedded players', HASHTAGS: 'Hashtags', SOUND_PAGE: 'Sound pages', ADVERTISING: 'Ads'
}
const region = new Intl.DisplayNames(['en'], { type: 'region' })
const country = code => { try { return code === 'ZZ' ? 'Unknown' : region.of(code) } catch { return code } }

function bars(list) {
  const total = list.reduce((n, r) => n + r.value, 0)
  if (!total) return '<p class="muted">No data for this period yet.</p>'
  const top = Math.max(...list.map(r => r.value))
  return `<div class="bars">${list.slice(0, 7).map(r => `<div><div class="line"><span>${esc(r.name)}</span><span>${num(r.value)} · ${Math.round(r.value / total * 100)}%</span></div><i style="width:${r.value / top * 100}%"></i></div>`).join('')}</div>`
}

const TAGS = { draft: 'Draft', queued: 'Waiting', waiting: 'Waiting', sending: 'Sending', uploading: 'Uploading', scheduled: 'Scheduled', published: 'Published', locked: 'Kept private', failed: 'Failed' }
const SHOWN = { SHORTS: 'Shorts', VIDEO_ON_DEMAND: 'Long videos', LIVE_STREAM: 'Live', STORY: 'Stories' }

const screens = {
  async overview() {
    const p = { days: S.days }
    const soft = promise => promise.catch(() => null)
    const [a, top, traffic, places, kinds] = await Promise.all([
      q('/analytics', p), soft(q('/top', { ...p, limit: 8 })), soft(q('/breakdown', { ...p, by: 'traffic_source' })),
      soft(q('/breakdown', { ...p, by: 'country' })), soft(q('/breakdown', { ...p, by: 'content_type' }))
    ])
    const m = METRICS[S.metric]
    const unavailable = '<p class="muted">YouTube did not return this report. Try again later.</p>'
    const html = head(a.channel.title, `${a.channel.subscribers == null ? '' : `${num(a.channel.subscribers)} subscribers, `}${num(a.channel.lifetime_views)} lifetime views. ${a.last_day_with_data ? `Data up to ${dayName(a.last_day_with_data)}.` : ''}`,
      `<div class="seg" role="group" aria-label="Period">${[7, 28, 90, 365].map(d => `<button data-days="${d}" aria-pressed="${d === S.days}">${d === 365 ? '1 year' : `${d} days`}</button>`).join('')}</div>`) + `
      <section class="card"><div class="kpis">${Object.entries(METRICS).map(([k, v]) => `<button data-metric="${k}" aria-pressed="${k === S.metric}"><span>${v.label}</span><strong>${v.show(a.totals[v.total])}</strong>${change(v, a.totals[v.total], a.previous_totals[v.total])}</button>`).join('')}</div>
      ${a.daily.length ? `<div id="chart"></div><p class="muted" style="margin-top:10px">Figures come from YouTube Analytics. The change against the previous ${S.days} days is calculated by Relay.</p><details><summary>Show daily values</summary><div class="scroll"><table><thead><tr><th>Day</th>${Object.values(METRICS).map(v => `<th class="num">${v.label}</th>`).join('')}</tr></thead><tbody>${[...a.daily].reverse().map(r => `<tr><td>${dayName(r.day)}</td>${Object.values(METRICS).map(v => `<td class="num">${v.show(v.daily(r))}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>` : '<div class="empty"><h2>No data for this period yet</h2><p>YouTube publishes analytics two to three days late.</p></div>'}</section>
      <section class="card"><div class="card-head"><h2>Top videos</h2></div>${top?.videos.length ? `<div class="scroll"><table><thead><tr><th>Video</th><th class="num">Views</th><th class="num">Watch time</th><th class="num">Average viewed</th><th class="num">Likes</th><th class="num">Subscribers</th></tr></thead><tbody>
      ${top.videos.map(v => `<tr><td>${video(v, `${v.published_at ? dayName(v.published_at) : ''}${v.seconds ? ` · ${clock(v.seconds)}` : ''}`)}</td><td class="num">${num(v.views)}</td><td class="num">${minutes(v.estimatedMinutesWatched)}</td><td class="num">${Math.round(v.averageViewPercentage)}%</td><td class="num">${num(v.likes)}</td><td class="num">+${num(v.subscribersGained)}</td></tr>`).join('')}</tbody></table></div>` : top ? '<p class="muted">No views in this period yet.</p>' : unavailable}</section>
      <div class="two"><section class="card"><div class="card-head"><h2>Where viewers come from</h2></div>${traffic ? bars(traffic.rows.map(r => ({ name: TRAFFIC[r.insightTrafficSourceType] || r.insightTrafficSourceType, value: r.views }))) : unavailable}</section>
      <section class="card"><div class="card-head"><h2>Countries</h2></div>${places ? bars(places.rows.map(r => ({ name: country(r.country), value: r.views }))) : unavailable}</section>
      <section class="card"><div class="card-head"><h2>Format</h2></div>${kinds ? bars(kinds.rows.map(r => ({ name: SHOWN[String(r.creatorContentType).replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()] || r.creatorContentType, value: r.views }))) : unavailable}</section></div>`
    return { html, bind(page) {
      if (a.daily.length) lineChart(page.querySelector('#chart'), a.daily.map(r => ({ x: r.day, y: m.daily(r) })), m.show)
      page.querySelectorAll('[data-days]').forEach(b => { b.onclick = () => { S.days = +b.dataset.days; render() } })
      page.querySelectorAll('[data-metric]').forEach(b => { b.onclick = () => { S.metric = b.dataset.metric; render() } })
    } }
  },

  async planner() {
    const zone = current().timezone
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date())
    S.month ||= today.slice(0, 7)
    const [y, mo] = S.month.split('-').map(Number)
    const first = new Date(Date.UTC(y, mo - 1, 1))
    const begin = new Date(first.getTime() - ((first.getUTCDay() + 6) % 7) * 86400000)
    const weeks = Math.ceil(((first.getUTCDay() + 6) % 7 + new Date(Date.UTC(y, mo, 0)).getUTCDate()) / 7)
    const days = Array.from({ length: weeks * 7 }, (_, i) => new Date(begin.getTime() + i * 86400000).toISOString().slice(0, 10))
    const end = new Date(begin.getTime() + weeks * 7 * 86400000).toISOString().slice(0, 10)
    const [posts] = await Promise.all([q('/posts', { from: `${days[0]}T00:00`, to: `${end}T00:00` })])
    S.posts = posts
    const by = Object.groupBy(posts, p => p.publish_at_local.slice(0, 10))
    const chip = p => `<button class="chip ${p.status}" data-post="${p.id}" title="${esc(p.title)}"><b>${p.publish_at_local.slice(11)} ${TAGS[p.status]}</b><span>${esc(p.title)}</span>${p.tiktok ? `<span>TikTok: ${TAGS[p.tiktok.status]}</span>` : ''}</button>`
    const shift = n => { const d = new Date(Date.UTC(y, mo - 1 + n, 1)); S.month = d.toISOString().slice(0, 7); render() }
    const html = head(first.toLocaleDateString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }), `Times in ${zone}`,
      `<button class="plain" id="prev" aria-label="Previous month">←</button><button class="plain" id="now">Today</button><button class="plain" id="next" aria-label="Next month">→</button><button class="primary" id="new">Schedule a video</button>`) + `
      <div class="cal">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => `<div class="dow">${d}</div>`).join('')}
      ${days.map(d => `<div class="cell ${d.startsWith(S.month) ? '' : 'out'} ${d === today ? 'today' : ''}"><button class="add" data-day="${d}" aria-label="Schedule on ${dayName(d)}"><span>${+d.slice(8)}</span></button>${(by[d] || []).map(chip).join('')}</div>`).join('')}</div>
      <div class="agenda card">${posts.length ? posts.map(p => `<div class="item"><div><b>${esc(p.title)}</b><br><span class="muted">${dayName(p.publish_at_local)}, ${p.publish_at_local.slice(11)}${p.tiktok ? ` · TikTok: ${TAGS[p.tiktok.status]}` : ''}</span></div><span class="tag ${p.status}">${TAGS[p.status]}</span><button class="plain" data-post="${p.id}">Open</button></div>`).join('') : '<p class="muted">Nothing planned this month.</p>'}</div>`
    return { html, bind(page) {
      page.querySelector('#prev').onclick = () => shift(-1)
      page.querySelector('#next').onclick = () => shift(1)
      page.querySelector('#now').onclick = () => { S.month = today.slice(0, 7); render() }
      page.querySelector('#new').onclick = () => compose()
      page.querySelectorAll('[data-day]').forEach(b => { b.onclick = () => compose({ publish_at_local: `${b.dataset.day}T18:00` }) })
      page.querySelectorAll('[data-post]').forEach(b => { b.onclick = () => compose(S.posts.find(p => p.id === b.dataset.post)) })
    } }
  },

  async videos() {
    const list = await q('/videos', { limit: 100 })
    const html = head('Videos', 'Your latest uploads, with lifetime numbers') + `<section class="card">${list.length ? `<div class="scroll"><table><thead><tr><th>Video</th><th>Visibility</th><th class="num">Views</th><th class="num">Likes</th><th class="num">Comments</th><th></th></tr></thead><tbody>
      ${list.map(v => `<tr><td>${video(v, `${dayName(v.published_at)} · ${clock(v.seconds)}`)}</td><td><span class="tag ${v.privacy === 'public' ? 'published' : v.publish_at ? 'scheduled' : ''}">${v.publish_at ? 'Scheduled' : esc(v.privacy[0].toUpperCase() + v.privacy.slice(1))}</span></td><td class="num">${num(v.views)}</td><td class="num">${num(v.likes)}</td><td class="num">${num(v.comments)}</td><td class="num">${v.privacy === 'private' && !v.publish_at ? `<button class="plain" data-use="${esc(v.id)}">Schedule</button>` : `<a class="plain" href="${esc(v.url)}" target="_blank" rel="noopener">Watch</a>`}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty"><h2>No videos on this channel yet</h2><p>Schedule one from the planner.</p></div>'}</section>`
    return { html, bind(page) {
      page.querySelectorAll('[data-use]').forEach(b => { b.onclick = () => { const v = list.find(x => x.id === b.dataset.use); compose({ youtube_video_id: v.id, title: v.title }) } })
    } }
  },

  async tiktok() {
    const [t, a] = await Promise.all([api('/tiktok'), api('/tiktok/analytics')])
    const owner = S.state.role === 'owner'
    const stats = new Map(a.videos.map(v => [v.id, v.stats]))
    const names = { views: 'Views', likes: 'Likes', comments: 'Comments', shares: 'Shares' }
    const actions = r => r.status === 'published' ? (r.url ? `<a class="plain" href="${esc(r.url)}" target="_blank" rel="noopener">Watch</a>` : '') : !owner ? ''
      : r.status === 'failed' ? `<button class="plain" data-retry="${esc(r.id)}">Try again</button> <button class="plain danger" data-cancel="${esc(r.id)}">Remove</button>` : `<button class="plain danger" data-cancel="${esc(r.id)}">Cancel</button>`
    const cells = r => {
      const s = stats.get(r.id)
      return [...Object.keys(names).map(k => s ? num(s[k]) : '–'), s?.avg_watch_seconds ? `${Math.round(s.avg_watch_seconds)} s` : '–'].map(v => `<td class="num">${v}</td>`).join('')
    }
    const html = head('TikTok', t.ready ? `${t.account}, through Buffer.${a.updated_at ? ` Statistics from ${new Date(a.updated_at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}.` : ''}` : '') + `
      ${t.ready ? '' : `<section class="card"><h2>${t.configured ? 'TikTok needs your attention' : 'Connect TikTok'}</h2>${t.configured ? `<p class="note" style="margin-top:12px">${esc(t.problem)}</p>` : ''}
      <ol class="steps"><li>Create a free account on buffer.com and connect your TikTok account there.</li><li>In Buffer, open Settings, then API, and create a key.</li><li>Add it to the variables of Relay as BUFFER_API_KEY, then deploy.</li></ol></section>`}
      ${t.ready && a.problem ? `<p class="note" style="margin-bottom:16px">${esc(a.problem)}</p>` : ''}
      ${a.totals.videos ? `<section class="card">${a.totals.videos_with_stats ? `<div class="kpis">${Object.entries(names).map(([k, v]) => `<button data-tiktok="${k}" aria-pressed="${k === S.tiktok}"><span>${v}</span><strong>${num(a.totals[k])}</strong></button>`).join('')}<div><span>Average watched</span><strong>${a.totals.avg_watch_seconds ? `${a.totals.avg_watch_seconds} s` : '–'}</strong></div></div>
      ${a.daily.length > 1 ? `<div id="chart"></div>` : '<p class="muted">The daily chart starts after the second update.</p>'}
      <p class="muted" style="margin-top:10px">Totals for videos published through Relay. The chart shows what was gained between two daily updates, calculated by Relay.</p>` : '<div class="empty"><h2>First statistics within a day</h2><p>Buffer updates TikTok statistics once a day.</p></div>'}</section>` : ''}
      <section class="card">${t.posts.length ? `<div class="scroll"><table><thead><tr><th>Caption</th><th>When</th><th>Status</th>${Object.values(names).map(v => `<th class="num">${v}</th>`).join('')}<th class="num">Average watched</th><th></th></tr></thead><tbody>
      ${t.posts.map(r => `<tr><td style="min-width:240px">${esc(r.caption.split('\n')[0].slice(0, 90))}${r.message ? `<br><span class="muted">${esc(r.message)}</span>` : ''}</td><td style="white-space:nowrap">${dayName(r.publish_at_local)}, ${r.publish_at_local.slice(11)}</td><td><span class="tag ${{ waiting: 'queued', sending: 'uploading' }[r.status] || r.status}">${TAGS[r.status]}</span></td>${cells(r)}<td class="num">${actions(r)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty"><h2>No TikTok posts yet</h2><p>Tick "Also publish on TikTok" when you schedule a video.</p></div>'}</section>`
    return { html, bind(page) {
      const chart = page.querySelector('#chart')
      if (chart) lineChart(chart, a.daily.map(r => ({ x: r.day, y: r[S.tiktok] })), num)
      page.querySelectorAll('[data-tiktok]').forEach(b => { b.onclick = () => { S.tiktok = b.dataset.tiktok; render() } })
      page.querySelectorAll('[data-retry]').forEach(b => { b.onclick = attempt(async () => { b.disabled = true; await api(`/tiktok/${b.dataset.retry}/retry`, { method: 'POST', body: {} }).finally(() => { b.disabled = false }); render() }) })
      page.querySelectorAll('[data-cancel]').forEach(b => { b.onclick = attempt(async () => { if (!confirm('Remove this TikTok post? YouTube is not changed.')) return; toast((await api(`/tiktok/${b.dataset.cancel}`, { method: 'DELETE' })).note); render() }) })
    } }
  },

  async competitors() {
    const list = await q('/competitors')
    const html = head('Competitors', 'Public figures as reported by YouTube') + `
      <section class="card"><form class="row" id="add"><input name="handle" aria-label="Competitor handle or link" placeholder="@handle or channel link" required style="flex:1;min-width:200px"><button class="primary">Track channel</button></form></section>
      <section class="card"><div class="scroll"><table><thead><tr><th>Channel</th><th class="num">Subscribers</th><th class="num">Videos in 30 days</th><th>Most viewed recent video</th><th></th></tr></thead><tbody>
      ${list.map(c => c.missing ? `<tr><td>${esc(c.title)}</td><td colspan="3" class="muted">No longer available on YouTube</td><td class="num"><button class="plain danger" data-drop="${esc(c.id)}">Remove</button></td></tr>` : `<tr><td><b>${esc(c.title)}</b><br><span class="muted">${c.own ? 'Your channel' : esc(c.handle)}</span></td><td class="num">${num(c.subscribers)}</td><td class="num">${c.uploads_last_30_days}${c.uploads_capped ? '+' : ''}</td><td>${c.top_recent[0] ? `<a href="${esc(c.top_recent[0].url)}" target="_blank" rel="noopener">${esc(c.top_recent[0].title)}</a><br><span class="muted">${num(c.top_recent[0].views)} views</span>` : ''}</td><td class="num">${c.own ? '' : `<button class="plain danger" data-drop="${esc(c.id)}">Remove</button>`}</td></tr>`).join('')}</tbody></table></div></section>`
    return { html, bind(page) {
      page.querySelector('#add').onsubmit = attempt(async e => {
        e.preventDefault()
        const added = await api('/competitors', { method: 'POST', body: { channel_id: S.channel, handle: e.target.handle.value } })
        toast(`Now tracking ${added.title}`)
        render()
      })
      page.querySelectorAll('[data-drop]').forEach(b => { b.onclick = attempt(async () => { await api(`/competitors/${b.dataset.drop}?channel_id=${S.channel}`, { method: 'DELETE' }); render() }) })
    } }
  },

  async settings() {
    S.state = await api('/state')
    const s = S.state
    const html = head('Connections', '') + `
      <section class="card"><div class="card-head"><h2>YouTube channels</h2>${s.google_ready && s.role === 'owner' ? '<a class="primary" href="/connect/google">Connect a channel</a>' : ''}</div>
      ${s.google_ready ? '' : `<p class="note">Google keys are missing. Follow part 2 of the setup guide, using this redirect address:</p><div class="copy" style="margin-top:10px"><code>${esc(s.redirect_uri)}</code><button class="plain" data-copy="${esc(s.redirect_uri)}">Copy</button></div>`}
      ${s.channels.map(c => `<div class="item" data-channel="${esc(c.id)}"><div><b>${esc(c.title)}</b><br><span class="muted">${esc(c.handle)}${c.needs_reconnect ? ' · needs reconnecting' : ''}</span></div>
        <label>Timezone<input name="timezone" value="${esc(c.timezone)}" size="18"></label><label class="check"><input type="checkbox" name="kids" ${c.made_for_kids ? 'checked' : ''}><span>Made for kids by default</span></label><button class="plain danger" data-remove>Disconnect</button></div>`).join('') || (s.google_ready ? '<p class="muted">No channel connected yet. Repeat the step once per channel and pick the channel on the Google page.</p>' : '')}</section>
      <section class="card"><h2>Claude</h2><ol class="steps"><li>In Claude, open the connector settings and add a custom connector.</li><li>Paste this address, then choose Connect and enter your Relay password.</li></ol>
      <div class="copy" style="margin-top:12px"><code>${esc(s.mcp_url)}</code><button class="plain" data-copy="${esc(s.mcp_url)}">Copy</button></div>
      ${s.mcp_url.startsWith('https:') ? '' : '<p class="note" style="margin-top:12px">Claude on web and mobile needs a public https address. Set BASE_URL as described in part 1 of the setup guide.</p>'}
      ${s.apps.map(a => `<div class="item"><div><b>${esc(a.name)}</b><br><span class="muted">Connected ${new Date(a.connected_at).toLocaleDateString('en', { dateStyle: 'medium' })}</span></div><button class="plain danger" data-app="${esc(a.id)}">Revoke access</button></div>`).join('')}</section>`
    return { html, bind(page) {
      page.querySelectorAll('[data-copy]').forEach(b => { b.onclick = attempt(async () => { await navigator.clipboard.writeText(b.dataset.copy); toast('Copied') }) })
      page.querySelectorAll('[data-app]').forEach(b => { b.onclick = attempt(async () => { await api(`/apps/${b.dataset.app}`, { method: 'DELETE' }); render() }) })
      page.querySelectorAll('[data-channel]').forEach(row => {
        const id = row.dataset.channel
        const store = attempt(async () => { await api(`/channels/${id}`, { method: 'PATCH', body: { timezone: row.querySelector('[name=timezone]').value, made_for_kids: row.querySelector('[name=kids]').checked } }); await start(); toast('Saved') })
        row.querySelectorAll('input').forEach(i => { i.onchange = store })
        row.querySelector('[data-remove]').onclick = attempt(async () => {
          if (!confirm('Disconnect this channel? Its Google access is revoked and its planner is erased here. Videos already on YouTube are not touched.')) return
          await api(`/channels/${id}`, { method: 'DELETE' })
          S.channel = null
          await start()
        })
      })
    } }
  }
}

function sendFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', '/api/files')
    xhr.setRequestHeader('x-relay', '1')
    xhr.responseType = 'json'
    xhr.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total)
    xhr.onload = () => xhr.status < 300 ? resolve(xhr.response.file_id) : reject(new Error(xhr.response?.error || `The file was refused (${xhr.status})`))
    xhr.onerror = () => reject(new Error('The file could not be sent'))
    xhr.send(file)
  })
}

function compose(p = {}) {
  const old = !!p.id
  const live = ['scheduled', 'published', 'locked'].includes(p.status)
  const done = ['published', 'locked'].includes(p.status)
  const kids = p.made_for_kids ?? current().made_for_kids
  const box = document.createElement('dialog')
  box.innerHTML = `<form><div class="card-head" style="margin:0"><h2>${old ? 'Edit post' : 'Schedule a video'}</h2>${old ? `<span class="tag ${p.status}">${TAGS[p.status]}</span>` : ''}</div>
    ${p.message ? `<p class="note">${esc(p.message)}</p>` : ''}${p.video_url ? `<a href="${esc(p.video_url)}" target="_blank" rel="noopener">Open on YouTube</a>` : ''}
    ${old ? '' : p.youtube_video_id ? '<p class="muted">Uses the private video already on your channel.</p>' : `<label>Video link <small>Direct link, or a Google Drive file shared with anyone who has the link</small><input name="video_url" type="url" placeholder="https://"></label><label>Or a file from this device<input name="file" type="file" accept="video/*"></label>`}
    <label>Title<input name="title" maxlength="100" required value="${esc(p.title)}"></label>
    <label>Description<textarea name="description">${esc(p.description)}</textarea></label>
    <label>Tags <small>Separated by commas</small><input name="tags" value="${esc((p.tags || []).join(', '))}"></label>
    ${done ? '' : `<div class="pair"><label>Publish at <small>${esc(current().timezone)}. Empty means now.</small><input name="publish_at" type="datetime-local" value="${esc(p.publish_at_local)}"></label>
    <label>Visibility <small>Once published</small><select name="visibility">${['public', 'unlisted', 'private'].map(v => `<option value="${v}" ${v === (p.visibility || 'public') ? 'selected' : ''}>${v[0].toUpperCase() + v.slice(1)}</option>`).join('')}</select></label></div>
    ${live ? '' : `<label>Thumbnail link <small>Optional JPG or PNG, 2 MB at most</small><input name="thumbnail_url" type="url" value="${esc(p.thumbnail_url)}"></label>`}
    <label class="check"><input type="checkbox" name="made_for_kids" ${kids ? 'checked' : ''}><span>Made for kids</span></label>
    <label class="check"><input type="checkbox" name="ai_generated" ${p.ai_generated ? 'checked' : ''}><span>Contains realistic AI-generated or altered content</span></label>`}
    ${p.tiktok ? `<p class="muted">TikTok: ${TAGS[p.tiktok.status]}${p.tiktok.message ? `. ${esc(p.tiktok.message)}` : ''}${p.tiktok.url ? ` <a href="${esc(p.tiktok.url)}" target="_blank" rel="noopener">Open on TikTok</a>` : ''}</p>` : ''}
    ${!old && !p.youtube_video_id && S.state.tiktok ? `<label class="check"><input type="checkbox" name="tiktok"><span>Also publish on TikTok, publicly and at the same time</span></label>
    <label data-caption hidden>TikTok caption <small>Empty uses the title and description</small><textarea name="tiktok_caption" maxlength="2200"></textarea></label>` : ''}
    ${done ? '' : `<p class="muted">This sends the video to YouTube on <b>${esc(current().title)}</b> with the visibility chosen above. By scheduling it you agree to the <a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener">YouTube Terms of Service</a>.</p>`}
    <progress hidden max="1"></progress><p class="error" role="alert" hidden></p>
    <div class="row"><button class="primary" value="go">${live ? 'Save changes' : p.status === 'failed' ? 'Try again' : 'Schedule'}</button>${live ? '' : '<button class="plain" value="draft">Save as draft</button>'}<button type="button" class="plain" data-close>Close</button>${old ? `<button type="button" class="plain danger" data-delete style="margin-left:auto">${p.status === 'scheduled' ? 'Cancel publishing' : 'Remove'}</button>` : ''}</div></form>`
  document.body.append(box)
  box.onclose = () => box.remove()
  box.querySelector('[data-close]').onclick = () => box.close()
  const form = box.querySelector('form')
  const buttons = [...form.querySelectorAll('button')]
  const guard = async fn => {
    const err = form.querySelector('.error')
    err.hidden = true
    buttons.forEach(b => { b.disabled = true })
    try {
      await fn()
    } catch (error) {
      err.textContent = error.message
      err.hidden = false
      buttons.forEach(b => { b.disabled = false })
    }
  }
  if (form.elements.tiktok) form.elements.tiktok.onchange = e => { form.querySelector('[data-caption]').hidden = !e.target.checked }
  const remove = box.querySelector('[data-delete]')
  if (remove) remove.onclick = () => confirm('Remove this post from the planner?') && guard(async () => {
    const { note } = await api(`/posts/${p.id}`, { method: 'DELETE' })
    box.close()
    toast(note)
    render()
  })
  form.onsubmit = e => {
    e.preventDefault()
    const draft = e.submitter?.value === 'draft'
    guard(async () => {
      const f = form.elements
      const body = { title: f.title.value, description: f.description.value, tags: f.tags.value.split(',').map(t => t.trim()).filter(Boolean) }
      if (!done) {
        if (f.publish_at.value && f.publish_at.value !== (old ? p.publish_at_local : '')) body.publish_at = f.publish_at.value
        if (!old || f.visibility.value !== p.visibility) body.visibility = f.visibility.value
        body.made_for_kids = f.made_for_kids.checked
        body.ai_generated = f.ai_generated.checked
        if (f.thumbnail_url && (f.thumbnail_url.value || p.thumbnail_url)) body.thumbnail_url = f.thumbnail_url.value
        if (!live) body.draft = draft
      }
      if (old) await api(`/posts/${p.id}`, { method: 'PATCH', body })
      else {
        body.channel_id = S.channel
        if (f.tiktok?.checked) { body.tiktok = true; body.tiktok_caption = f.tiktok_caption.value }
        if (p.youtube_video_id) body.youtube_video_id = p.youtube_video_id
        else if (f.file.files[0]) {
          const bar = form.querySelector('progress')
          bar.hidden = false
          body.file_id = await sendFile(f.file.files[0], v => { bar.value = v })
        } else if (f.video_url.value) body.video_url = f.video_url.value
        else throw new Error('Add a video link or choose a file')
        await api('/posts', { method: 'POST', body })
      }
      box.close()
      toast(draft ? 'Draft saved' : live ? 'Changes saved' : 'Scheduled')
      location.hash = 'planner'
      render()
    })
  }
  box.showModal()
}

addEventListener('hashchange', render)
const flash = new URLSearchParams(location.search)
start().then(() => {
  if (flash.get('error')) toast(flash.get('error'), true)
  if (flash.get('connected')) toast(`${flash.get('connected')} is connected`)
  if (flash.size) history.replaceState(null, '', location.pathname + location.hash)
}).catch(error => error.message && toast(error.message, true))
