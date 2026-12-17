export function getCurrentRound(rounds, today = new Date()) {
  const d = new Date(today)
  d.setHours(0, 0, 0, 0)
  const active = rounds.find(r => {
    const p = new Date(r.payoutDate + 'T12:00:00')
    p.setHours(0, 0, 0, 0)
    return p >= d
  })
  return active || rounds[rounds.length - 1]
}

export function clampRound(n, rounds) {
  if (!rounds || rounds.length === 0) return null
  return rounds.some(r => r.round === n) ? n : getCurrentRound(rounds).round
}

export function getPaidCount(payments) {
  return Object.values(payments).filter(Boolean).length
}

export function dateLocale(lang) {
  return lang === 'es' ? 'es-US' : 'en-US'
}

export function formatDate(iso, locale = 'en-US') {
  return new Date(iso + 'T12:00:00').toLocaleDateString(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })
}

// A timestamp (not a date-only string) as a calendar day in the cycle's time zone.
export function formatZonedDate(iso, locale = 'en-US', timeZone = DEFAULT_TIME_ZONE) {
  const date = new Date(iso)
  if (!iso || Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(locale, {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

export function getDayName(iso, locale = 'en-US') {
  return new Date(iso + 'T12:00:00').toLocaleDateString(locale, { weekday: 'long' })
}

export const DEFAULT_TIME_ZONE = 'America/Los_Angeles'

// When collection closes on a round's collect date, in the cycle's time zone.
// The same cutoff lives in SQL (public.collect_cutoff(), migration 021) and in
// supabase/functions/_shared/reminders.js; a test keeps the JS copies equal.
export const COLLECT_CUTOFF = { hour: 18, minute: 0, short: '6 PM', long: '6:00 PM' }

// Wall-clock time on a calendar date in an IANA zone, as a UTC instant.
// Two passes so a DST gap or overlap does not leave the offset one hour off.
export function zonedWallTime(isoDate, hour, minute, second, timeZone = DEFAULT_TIME_ZONE) {
  const [year, month, day] = isoDate.split('-').map(Number)
  const wantedAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  const offsetAt = (utcMs) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(utcMs))
    const value = (type) => Number(parts.find(part => part.type === type)?.value)
    let hourPart = value('hour')
    if (hourPart === 24) hourPart = 0
    const zonedAsUtc = Date.UTC(value('year'), value('month') - 1, value('day'), hourPart, value('minute'), value('second'))
    return zonedAsUtc - utcMs
  }
  let instant = wantedAsUtc - offsetAt(wantedAsUtc)
  const corrected = wantedAsUtc - offsetAt(instant)
  if (corrected !== instant) instant = wantedAsUtc - offsetAt(corrected)
  return new Date(instant)
}

export function deadlineOnDate(isoDate, timeZone = DEFAULT_TIME_ZONE) {
  return zonedWallTime(isoDate, COLLECT_CUTOFF.hour, COLLECT_CUTOFF.minute, 0, timeZone)
}

export function formatCollectionCountdown(time) {
  if (time.done) return `Closed at ${COLLECT_CUTOFF.long}`
  const clock = `${time.hours}h ${time.minutes}m`
  const span = time.days > 0 ? `${time.days}d ${clock}` : clock
  return `Closes in ${span} · ${COLLECT_CUTOFF.long}`
}

export function getCountdownTo(deadline, now = new Date()) {
  const end = deadline instanceof Date ? deadline : new Date(deadline)
  const diff = end.getTime() - now.getTime()
  if (diff <= 0) return { days: 0, hours: 0, minutes: 0, done: true }
  return {
    days:    Math.floor(diff / 86400000),
    hours:   Math.floor((diff % 86400000) / 3600000),
    minutes: Math.floor((diff % 3600000) / 60000),
    done: false,
  }
}

export function getTandaSpan(rounds) {
  if (!rounds || rounds.length === 0) return null
  const start = rounds[0].collectDate
  const end = rounds[rounds.length - 1].payoutDate
  return { start, end, year: new Date(end + 'T12:00:00').getFullYear() }
}

export function formatSpanLabel(span, locale = 'en-US') {
  if (!span) return ''
  const fmt = iso =>
    new Date(iso + 'T12:00:00').toLocaleDateString(locale, { month: 'short', day: 'numeric' })
  return `${fmt(span.start)} – ${fmt(span.end)}, ${span.year}`
}

export function isTandaComplete(rounds, now = new Date()) {
  const span = getTandaSpan(rounds)
  if (!span) return false
  return now > new Date(span.end + 'T23:59:59')
}

// Past rounds, newest first. A finished tanda (archived, or past its last payout day)
// includes the final round — History used to drop it because that round was still "current".
export function historyRounds(rounds, { status, today = new Date() } = {}) {
  if (!rounds?.length) return []
  const ordered = [...rounds].sort((a, b) => a.round - b.round)
  if (status === 'archived' || isTandaComplete(ordered, today)) return ordered.reverse()
  const current = getCurrentRound(ordered, today)
  return ordered.filter(r => r.round < current.round).reverse()
}

export function isPayoutWindow(round, now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const open = deadlineOnDate(round.collectDate, timeZone)
  const close = zonedWallTime(round.payoutDate, 23, 59, 59, timeZone)
  return now >= open && now <= close
}

export function formatRelativeTime(thenMs, nowMs, lang = 'en') {
  if (!thenMs) return ''
  const mins = Math.floor((nowMs - thenMs) / 60000)
  if (mins < 1) return lang === 'es' ? 'Actualizado justo ahora' : 'Updated just now'
  return lang === 'es' ? `Actualizado hace ${mins} min` : `Updated ${mins} min ago`
}

export function resolveMySlot(saved, participants) {
  const n = Number(saved)
  if (!saved || !Number.isInteger(n)) return null
  return participants.some(p => p.slot === n) ? n : null
}

// Calendar-day math on 'YYYY-MM-DD' strings, done in UTC so DST never shifts the date.
export function addDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// N9: who pays in a round comes from that round's payment rows, not the whole roster.
export function inRound(round, participants) {
  if (!round) return []
  return participants.filter(p => Object.prototype.hasOwnProperty.call(round.payments || {}, p.slot))
}

// Unpaid rows from rounds before the current one, oldest first. The current round's
// unpaid members are "still owe", not owed. Mirrors `owed` in get_member_board (022).
export function owedPayments(rounds, participants, currentRound, contribution) {
  if (currentRound == null) return []
  const amount = Number(contribution) || 0
  return [...rounds]
    .filter(r => r.round < currentRound)
    .sort((a, b) => a.round - b.round)
    .flatMap(r => inRound(r, participants)
      .filter(p => p.slot !== r.recipientSlot && r.payments[p.slot] !== true)
      .map(p => ({ round: r.round, collectDate: r.collectDate, slot: p.slot, name: p.name, phone: p.phone, amount })))
}

// Mirrors migration 009. rounds: [{ round, collectDate, payoutDate }] ('YYYY-MM-DD').
// Returns an error message, or null when payout ≥ collect and collect dates rise with round.
export function validateSchedule(rounds) {
  const ordered = [...rounds].sort((a, b) => a.round - b.round)
  for (const [i, r] of ordered.entries()) {
    if (r.payoutDate < r.collectDate) return `Round ${r.round} pays out before it collects`
    const prev = ordered[i - 1]
    if (prev && r.collectDate <= prev.collectDate) return `Round ${r.round} collects on or before round ${prev.round}`
    if (prev && r.payoutDate <= prev.payoutDate) return `Round ${r.round} pays out on or before round ${prev.round}`
  }
  return null
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone.includes('/')) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

// Round N collects on start + (N-1) × interval and pays out the next day.
export function buildRounds(startDate, intervalDays, count) {
  return Array.from({ length: count }, (_, i) => {
    const collectDate = addDays(startDate, i * intervalDays)
    return { roundNumber: i + 1, collectDate, payoutDate: addDays(collectDate, 1) }
  })
}

// US dates people are usually busy or away on. Used to flag a collect or payout day.
export function holidayName(isoDate) {
  if (!isoDate) return null
  const [y, m, d] = isoDate.split('-').map(Number)
  const fixed = {
    '1-1': "New Year's Day", '7-4': 'Fourth of July', '12-24': 'Christmas Eve',
    '12-25': 'Christmas', '12-31': "New Year's Eve",
  }
  if (fixed[`${m}-${d}`]) return fixed[`${m}-${d}`]
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  const nth = Math.ceil(d / 7)
  if (m === 11 && weekday === 4 && nth === 4) return 'Thanksgiving'
  if (m === 11 && weekday === 5 && d >= 23 && d <= 29) return 'Day after Thanksgiving'
  if (m === 5 && weekday === 0 && nth === 2) return "Mother's Day"
  if (m === 5 && weekday === 1 && d + 7 > 31) return 'Memorial Day'
  if (m === 9 && weekday === 1 && nth === 1) return 'Labor Day'
  return null
}
