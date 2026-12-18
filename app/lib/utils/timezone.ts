// ─── Types ────────────────────────────────────────────────────────────────────

/** A clock reading in some time zone. `month` is 0-based, `weekday` 0 is Sunday. */
export interface WallTime {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  millisecond: number
  weekday: number
}

// ─── Zone names ───────────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>()

/** Throws a RangeError for a zone the runtime doesn't know. */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)

  if (formatter == null) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    })
    formatters.set(timeZone, formatter)
  }

  return formatter
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone)
    return true
  }
  catch {
    return false
  }
}

/** UTC for a missing or unknown zone, matching the events.timezone default. */
export function resolveTimeZone(timeZone: string | null | undefined): string {
  return timeZone != null && timeZone !== '' && isValidTimeZone(timeZone) ? timeZone : 'UTC'
}

/** The viewer's own zone, the default for a new series. */
export function localTimeZone(): string {
  return resolveTimeZone(new Intl.DateTimeFormat().resolvedOptions().timeZone)
}

/**
 * Every zone the runtime knows, sorted. Chromium leaves UTC out of
 * supportedValuesOf, and a saved zone can be a legacy alias it doesn't list,
 * so both are added back.
 */
export function timeZoneNames(current?: string | null): string[] {
  const names = new Set(Intl.supportedValuesOf('timeZone'))
  names.add('UTC')

  if (current != null && current !== '')
    names.add(current)

  return [...names].sort()
}

// ─── Wall time ────────────────────────────────────────────────────────────────

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function toWallTime(time: number, timeZone: string): WallTime {
  const parts: Record<string, string> = {}
  for (const part of formatterFor(timeZone).formatToParts(time))
    parts[part.type] = part.value

  return {
    year: Number(parts.year),
    month: Number(parts.month) - 1,
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    millisecond: ((time % 1000) + 1000) % 1000,
    weekday: WEEKDAYS.indexOf(parts.weekday ?? ''),
  }
}

/** Milliseconds the zone's clock is ahead of UTC at `time`. */
function offsetAt(time: number, timeZone: string): number {
  const wall = toWallTime(time, timeZone)
  return Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second, wall.millisecond) - time
}

/**
 * The instant a clock in `timeZone` reads `wall`. Out of range days and months
 * roll over the way Date.UTC rolls them, so day 32 is the next month.
 *
 * A reading that falls in a spring-forward gap lands just after it. One that
 * happens twice in a fall-back hour resolves to one of the two.
 */
export function fromWallTime(wall: Omit<WallTime, 'weekday'>, timeZone: string): number {
  const asUtc = Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second, wall.millisecond)

  // The offset at the first guess is wrong only when a DST change sits between
  // the guess and the answer, and one more pass corrects that.
  const guess = asUtc - offsetAt(asUtc, timeZone)
  return asUtc - offsetAt(guess, timeZone)
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
}
