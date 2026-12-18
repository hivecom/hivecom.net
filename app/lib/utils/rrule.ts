import type { WallTime } from '@/lib/utils/timezone'
import type { Tables } from '@/types/database.overrides'
import { daysInMonth, fromWallTime, resolveTimeZone, toWallTime } from '@/lib/utils/timezone'

// ─── Types ────────────────────────────────────────────────────────────────────

type EventRow = Tables<'events'>

/** The fields expansion reads, so unsaved form state can be expanded too. */
type ExpandableEvent = Pick<EventRow, 'date' | 'recurrence_rule'> & {
  excluded_dates?: readonly string[] | null
  timezone?: string | null
}

interface ParsedRRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
  interval: number
  byDay: string[] // e.g. ['MO', 'TU']
  byMonthDay: number | null
  until: Date | null
}

// ─── Day name maps ────────────────────────────────────────────────────────────

const DAY_CODE_TO_INDEX: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
}

const DAY_CODE_TO_NAME: Record<string, string> = {
  MO: 'Monday',
  TU: 'Tuesday',
  WE: 'Wednesday',
  TH: 'Thursday',
  FR: 'Friday',
  SA: 'Saturday',
  SU: 'Sunday',
}

// ─── Parser ───────────────────────────────────────────────────────────────────

function parseRRule(rule: string): ParsedRRule | null {
  const parts: Record<string, string> = {}
  for (const part of rule.split(';')) {
    const [key, value] = part.split('=')
    if (key != null && key !== '' && value != null && value !== '')
      parts[key.trim().toUpperCase()] = value.trim().toUpperCase()
  }

  const freq = parts.FREQ
  if (freq == null || freq === '' || !['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq))
    return null

  const intervalRaw = parts.INTERVAL
  const interval = intervalRaw != null && intervalRaw !== '' ? Math.max(1, Number.parseInt(intervalRaw, 10)) : 1

  const byDayRaw = parts.BYDAY
  const byDay = byDayRaw != null && byDayRaw !== '' ? byDayRaw.split(',').map(d => d.trim()) : []

  const byMonthDayRaw = parts.BYMONTHDAY
  const byMonthDay = byMonthDayRaw != null && byMonthDayRaw !== '' ? Number.parseInt(byMonthDayRaw, 10) : null

  // UNTIL can be a UTC datetime (20250615T120000Z) or date-only (20250615).
  const untilRaw = parts.UNTIL
  let until: Date | null = null
  if (untilRaw != null && untilRaw !== '') {
    const normalised = untilRaw.includes('T')
      ? untilRaw.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/, '$1-$2-$3T$4:$5:$6$7')
      : untilRaw.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
    const parsed = new Date(normalised)
    until = Number.isNaN(parsed.getTime()) ? null : parsed
  }

  return {
    freq: freq as ParsedRRule['freq'],
    interval,
    byDay,
    byMonthDay,
    until,
  }
}

// ─── Excluded dates ───────────────────────────────────────────────────────────

// Dates removed before series had a time zone were stepped in the remover's
// local time, so they can sit an hour or two off the occurrence they meant. Six
// hours absorbs that and stays well under the one day minimum gap. The
// excluded_dates RSVP cleanup trigger must use the same value.
const EXCLUSION_TOLERANCE_MS = 6 * 60 * 60 * 1000

export function isOccurrenceExcluded(date: Date | string, excludedDates: readonly string[] | null | undefined): boolean {
  if (excludedDates == null || excludedDates.length === 0)
    return false

  const time = new Date(date).getTime()
  return excludedDates.some(excluded => Math.abs(new Date(excluded).getTime() - time) < EXCLUSION_TOLERANCE_MS)
}

// ─── Expand ───────────────────────────────────────────────────────────────────

const MAX_OCCURRENCES = 500
const MAX_PERIODS = 2000
const DAY_MS = 24 * 60 * 60 * 1000

// The longest a period can run, so skipping ahead never passes the window.
// Daily and weekly periods can run an hour longer across DST, which the skip's
// one period of slack covers.
const LONGEST_PERIOD_MS: Record<ParsedRRule['freq'], number> = {
  DAILY: DAY_MS,
  WEEKLY: 7 * DAY_MS,
  MONTHLY: 31 * DAY_MS,
  YEARLY: 366 * DAY_MS,
}

/**
 * Start times of the occurrences in period `k`, in order. A period is one step
 * of FREQ times INTERVAL from the origin. Weeks start on Monday, the RRULE
 * default, which Google uses too.
 */
function periodTimes(rule: ParsedRRule, origin: WallTime, timeZone: string, k: number): number[] {
  // Every occurrence keeps the origin's wall-clock time in the series' zone.
  const at = (year: number, month: number, day: number) =>
    fromWallTime({ ...origin, year, month, day }, timeZone)

  switch (rule.freq) {
    case 'DAILY':
      return [at(origin.year, origin.month, origin.day + k * rule.interval)]

    case 'WEEKLY': {
      if (rule.byDay.length === 0)
        return [at(origin.year, origin.month, origin.day + 7 * k * rule.interval)]

      const monday = origin.day - ((origin.weekday + 6) % 7) + 7 * k * rule.interval
      const offsets = rule.byDay
        .map(code => DAY_CODE_TO_INDEX[code])
        .filter((index): index is number => index != null)
        .map(index => (index + 6) % 7)
        .sort((a, b) => a - b)

      return offsets.map(offset => at(origin.year, origin.month, monday + offset))
    }

    case 'MONTHLY': {
      const monthIndex = origin.month + k * rule.interval
      const year = origin.year + Math.floor(monthIndex / 12)
      const month = ((monthIndex % 12) + 12) % 12
      const day = rule.byMonthDay ?? origin.day

      // A month too short for the day has no occurrence, e.g. the 31st in April.
      if (day < 1 || day > daysInMonth(year, month))
        return []

      return [at(year, month, day)]
    }

    case 'YEARLY': {
      const year = origin.year + k * rule.interval

      // February 29 only happens in leap years.
      if (origin.day > daysInMonth(year, origin.month))
        return []

      return [at(year, origin.month, origin.day)]
    }
  }
}

/**
 * Occurrences within [windowStart, windowEnd], each a spread of the original
 * with `date` overridden. A non-recurring event comes back as [event].
 *
 * A series repeats on the wall clock of its own time zone, so every viewer gets
 * the same instants and the time holds across DST where the organizer lives.
 */
export function expandRecurringEvent<T extends ExpandableEvent>(
  event: T,
  windowStart: Date | string,
  windowEnd: Date | string,
): T[] {
  if (event.recurrence_rule == null || event.recurrence_rule === '')
    return [event]

  const parsed = parseRRule(event.recurrence_rule)
  if (!parsed)
    return [event]

  const originTime = new Date(event.date).getTime()
  const startTime = new Date(windowStart).getTime()
  const windowEndTime = new Date(windowEnd).getTime()
  const endTime = parsed.until != null ? Math.min(windowEndTime, parsed.until.getTime()) : windowEndTime

  if (originTime > windowEndTime)
    return []

  const timeZone = resolveTimeZone(event.timezone)
  const origin = toWallTime(originTime, timeZone)

  // Skip the periods that end before the window instead of walking up from
  // the origin, which ran out of steps on long-running daily series.
  const periodMs = LONGEST_PERIOD_MS[parsed.freq] * parsed.interval
  const firstPeriod = Math.max(0, Math.floor((startTime - originTime) / periodMs) - 1)

  const results: T[] = []

  for (let k = firstPeriod; k < firstPeriod + MAX_PERIODS; k++) {
    const times = periodTimes(parsed, origin, timeZone, k)

    if (times.length > 0 && times[0]! > endTime)
      break

    for (const time of times) {
      if (time < originTime || time < startTime || time > endTime)
        continue

      if (isOccurrenceExcluded(new Date(time), event.excluded_dates))
        continue

      results.push({ ...event, date: new Date(time).toISOString() })

      if (results.length >= MAX_OCCURRENCES)
        return results
    }
  }

  return results
}

// ─── Fork ─────────────────────────────────────────────────────────────────────

const FORK_HORIZON_MS = 5 * 365 * 24 * 60 * 60 * 1000

/**
 * Where an edit splits a series that has already run. The current series ends
 * at `until`, its last past occurrence, and the edited one begins at `start`.
 * Null when there is nothing to split: the series hasn't had an occurrence
 * yet, or the edited one has none left. Those edits save in place.
 */
export function planSeriesFork(
  current: ExpandableEvent,
  edited: ExpandableEvent,
  now: Date = new Date(),
): { until: Date, start: Date } | null {
  if (current.recurrence_rule == null || current.recurrence_rule === '')
    return null

  const lastPast = expandRecurringEvent(current, current.date, now).at(-1)
  if (lastPast == null)
    return null

  const until = new Date(lastPast.date)
  const editedStart = new Date(edited.date)

  // A start moved into the future is the organizer's own choice and stays.
  if (editedStart > now)
    return { until, start: editedStart }

  // A start left in the past would replay every occurrence the old series
  // already had, so it rolls forward to the edited rule's first one after now.
  const upcoming = expandRecurringEvent(edited, now, new Date(now.getTime() + FORK_HORIZON_MS))[0]

  // An UNTIL in the past leaves the edited rule nothing to roll forward to. A
  // fork from here would insert the whole history again as a second series.
  // The half a fork leaves behind is capped this way, so editing it lands here.
  if (upcoming == null)
    return null

  return { until, start: new Date(upcoming.date) }
}

// ─── Humanize ─────────────────────────────────────────────────────────────────

/** Null once the series has ended or when it isn't recurring. */
export function nextOccurrenceDate(event: EventRow, after: Date = new Date()): Date | null {
  if (event.recurrence_rule == null || event.recurrence_rule === '')
    return null

  const occurrences = expandRecurringEvent(
    event,
    after,
    new Date(after.getTime() + 5 * 365 * 24 * 60 * 60 * 1000),
  )
  return occurrences.length > 0 ? new Date(occurrences[0]!.date) : null
}

/**
 * Looks back by `duration_minutes` so an occurrence already in progress is
 * returned instead of skipped for the next one.
 */
export function currentOrNextOccurrenceDate(event: EventRow, now: Date = new Date()): Date | null {
  const lookbackMs = (event.duration_minutes ?? 0) * 60 * 1000
  return nextOccurrenceDate(event, new Date(now.getTime() - lookbackMs))
}

/** True for a recurring series parent that isn't capped with a past UNTIL. */
export function isSeriesActive(event: EventRow, now: Date = new Date()): boolean {
  if (event.recurrence_rule == null || event.recurrence_rule === '' || event.recurrence_parent_id != null)
    return false

  const parsed = parseRRule(event.recurrence_rule)
  if (!parsed)
    return false
  if (parsed.until != null && parsed.until < now)
    return false

  return true
}

export function humanizeRrule(rule: string): string {
  const parsed = parseRRule(rule)
  if (!parsed)
    return 'Repeats'

  const { freq, interval, byDay } = parsed

  if (freq === 'DAILY') {
    if (interval === 1)
      return 'Repeats daily'

    return `Repeats every ${interval} days`
  }

  if (freq === 'WEEKLY') {
    if (byDay.length > 0) {
      const dayNames = byDay
        .map(code => DAY_CODE_TO_NAME[code])
        .filter((name): name is string => name != null && name !== '')
      if (dayNames.length > 0) {
        const dayLabel = dayNames.join(', ')
        if (interval === 1)
          return `Repeats every ${dayLabel}`

        return `Repeats every ${interval} weeks on ${dayLabel}`
      }
    }
    if (interval === 1)
      return 'Repeats weekly'

    return `Repeats every ${interval} weeks`
  }

  if (freq === 'MONTHLY') {
    if (interval === 1)
      return 'Repeats monthly'

    return `Repeats every ${interval} months`
  }

  if (freq === 'YEARLY') {
    if (interval === 1)
      return 'Repeats yearly'

    return `Repeats every ${interval} years`
  }

  return 'Repeats'
}
