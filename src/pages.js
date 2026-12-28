import { config } from './config.js'

const escape = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const contact = () => config.contact
  ? `<p>Contact: <a href="mailto:${escape(config.contact)}">${escape(config.contact)}</a></p>`
  : ''
const link = (href, text) => `<a href="${href}" rel="noopener">${text}</a>`
const YT_TERMS = link('https://www.youtube.com/t/terms', 'YouTube Terms of Service')
const GOOGLE_PRIVACY = link('https://policies.google.com/privacy', 'Google Privacy Policy')
const PERMISSIONS = link('https://myaccount.google.com/permissions', 'Google account permissions page')

const layout = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/style.css"></head>
<body><main class="doc"><p class="brand">Relay</p>${body}
<footer><a href="/about">About</a> <a href="/privacy">Privacy policy</a> <a href="/terms">Terms of use</a> <a href="/">Sign in</a></footer></main></body></html>`

export const pages = {
  '/about': () => layout('Relay', `<h1>Relay plans and measures YouTube videos</h1>
<p>Relay is a private tool that its owner runs to manage their own YouTube channels. Access is protected by a password and is not open to the public.</p>
<h2>What it does</h2>
<ul><li>Uploads and schedules videos on the connected channels.</li>
<li>Edits the title, description, tags, audience and visibility of those videos.</li>
<li>Publishes videos on the owner's TikTok account through Buffer, when the owner has set this up.</li>
<li>Shows YouTube Analytics reports for the connected channels.</li>
<li>Shows public statistics of other channels for comparison.</li>
<li>Lets an AI assistant do the same, only after the owner approves it with their password.</li></ul>
<p>Relay uses YouTube API Services. It is not made or endorsed by YouTube or Google.</p>${contact()}`),

  '/privacy': () => layout('Privacy policy - Relay', `<h1>Privacy policy</h1><p class="muted">Last updated: 28 December 2026</p>
<p>Relay is a private tool used by its owner to manage their own YouTube channels. It uses YouTube API Services. Google handles data under the ${GOOGLE_PRIVACY}.</p>
<h2>Data Relay accesses</h2>
<p>When a channel is connected through Google sign-in, Relay can read the channel's profile, videos and YouTube Analytics reports, and can upload and edit its videos. Relay never sees the Google password.</p>
<h2>Data Relay stores</h2>
<ul><li>The channel's name, handle, picture link and settings.</li>
<li>The Google access key of the channel, encrypted.</li>
<li>Planned videos: title, description, tags, dates, status and source link. Uploaded files are deleted once sent to YouTube, and to TikTok if chosen. Files left unused are deleted after about a day.</li>
<li>The name, handle and picture link of the channels added for comparison, refreshed every few hours.</li>
<li>Sign-in sessions and the list of approved apps.</li></ul>
<p>For videos sent to TikTok, Relay stores the daily statistics it receives from Buffer: views, likes, comments, shares and watch time.</p>
<p>YouTube statistics and Analytics reports are not stored. They are kept in memory for up to one hour to avoid repeated requests.</p>
<h2>How data is used and shared</h2>
<p>Data is used only to plan videos and show statistics to the owner. It is not sold and not used for advertising. It goes to YouTube to carry out the owner's requests, to the hosting provider that runs the server, to Buffer for videos the owner also sends to TikTok (the video and its caption, never YouTube data), and to an AI assistant only if the owner has approved that connection.</p>
<p>Relay's use of information received from Google APIs follows the ${link('https://developers.google.com/terms/api-services-user-data-policy', 'Google API Services User Data Policy')}, including the Limited Use requirements.</p>
<h2>Cookies</h2>
<p>Relay uses cookies only for signing in. The browser also remembers the last selected channel. There are no advertising or tracking cookies.</p>
<h2>Deleting data and removing access</h2>
<p>Disconnecting a channel in Relay revokes its Google access and immediately deletes its access key, planned videos and comparison list from Relay.</p>
<p>Access can also be removed at any time on the ${PERMISSIONS}. Relay then deletes the channel's data within 30 days.</p>${contact()}`),

  '/terms': () => layout('Terms of use - Relay', `<h1>Terms of use</h1><p class="muted">Last updated: 28 December 2026</p>
<p>Relay is a private tool. Only its owner, and people the owner authorises, may use it.</p>
<p>Relay uses YouTube API Services. By using Relay, you agree to be bound by the ${YT_TERMS}.</p>
<p>You are responsible for the videos you publish with Relay, including the rights to their content and their audience and AI-content declarations.</p>
<p>Relay is provided as is, without a guarantee that it is always available or free of errors.</p>
<p>See also the <a href="/privacy">privacy policy</a>.</p>${contact()}`)
}
