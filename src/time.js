import { fail } from './errors.js'

export function assertZone(zone) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return zone
  } catch {
    throw fail(400, `Unknown timezone: ${zone}`)
  }
}

export function parts(date, zone) {
  const out = {}
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short'
  })
  for (const p of format.formatToParts(new Date(date))) out[p.type] = p.value
  return out
}

export function toLocal(date, zone) {
  const p = parts(date, zone)
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}

export function parseWhen(input, zone) {
  const text = String(input).trim()
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(text) && text.includes('T')) {
    const date = new Date(text)
    if (Number.isNaN(date.getTime())) throw fail(400, `Invalid date: ${text}`)
    return date.toISOString()
  }
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) throw fail(400, 'Use a date like 2026-12-31T18:30')
  const wanted = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
  let guess = wanted
  for (let i = 0; i < 2; i++) {
    const p = parts(guess, zone)
    guess += wanted - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second)
  }
  return new Date(guess).toISOString()
}

export const day = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
