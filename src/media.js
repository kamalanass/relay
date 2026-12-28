import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import dns from 'node:dns/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { config } from './config.js'
import { uid } from './db.js'
import { fail } from './errors.js'

const blocked = new net.BlockList()
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(ip, bits, 'ipv4')
for (const [ip, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(ip, bits, 'ipv6')

export const isPrivate = (address, family) => blocked.check(address, family === 6 ? 'ipv6' : 'ipv4')

async function assertPublic(url) {
  if (config.allowPrivateSources) return
  if (url.protocol !== 'https:') throw fail(400, 'Media links must use https')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const addresses = await dns.lookup(host, { all: true }).catch(() => { throw fail(400, `Cannot reach ${host}`) })
  for (const { address, family } of addresses) {
    if (isPrivate(address, family)) throw fail(400, 'This link points to a private network')
  }
}

export function directLink(link) {
  const url = new URL(link)
  if (url.hostname === 'drive.google.com' || url.hostname === 'docs.google.com') {
    const id = url.pathname.match(/\/d\/([\w-]+)/)?.[1] || url.searchParams.get('id')
    if (!id) throw fail(400, 'Could not read the file id in this Google Drive link')
    return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`
  }
  if (url.hostname === 'www.dropbox.com') url.searchParams.set('dl', '1')
  return url.toString()
}

async function open(link) {
  let url = new URL(directLink(link))
  for (let hop = 0; hop < 6; hop++) {
    await assertPublic(url)
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60 * 60000) })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel()
      url = new URL(res.headers.get('location'), url)
      continue
    }
    if (!res.ok) throw fail(400, `The media link answered ${res.status}`)
    if ((res.headers.get('content-type') || '').startsWith('text/html')) {
      await res.body?.cancel()
      throw fail(400, 'The link opens a web page, not a file. On Google Drive, share it with "Anyone with the link".')
    }
    return res
  }
  throw fail(400, 'Too many redirects on the media link')
}

export function cap(limit) {
  let seen = 0
  return new Transform({
    transform(chunk, _, done) {
      seen += chunk.length
      done(seen > limit ? fail(413, 'File is larger than the configured limit') : null, chunk)
    }
  })
}

export async function save(stream, name = uid()) {
  const file = path.join(config.mediaDir, name)
  try {
    await pipeline(stream, cap(config.maxBytes), fs.createWriteStream(file, { mode: 0o600 }))
  } catch (error) {
    await fs.promises.rm(file, { force: true })
    throw error
  }
  const { size } = await fs.promises.stat(file)
  if (!size) {
    await fs.promises.rm(file, { force: true })
    throw fail(400, 'The file is empty')
  }
  return name
}

export async function download(link) {
  const res = await open(link)
  return save(Readable.fromWeb(res.body))
}

export async function image(link) {
  const res = await open(link)
  const type = (res.headers.get('content-type') || '').split(';')[0]
  if (!['image/jpeg', 'image/png'].includes(type)) throw fail(400, 'Thumbnails must be JPG or PNG')
  const chunks = []
  for await (const chunk of Readable.fromWeb(res.body).pipe(cap(2 * 1024 * 1024))) chunks.push(chunk)
  return { bytes: Buffer.concat(chunks), type }
}

export const mediaPath = name => {
  if (!/^[a-f0-9]{16}$/.test(name)) throw fail(400, 'Unknown uploaded file')
  return path.join(config.mediaDir, name)
}
export const discard = name => fs.promises.rm(mediaPath(name), { force: true })
