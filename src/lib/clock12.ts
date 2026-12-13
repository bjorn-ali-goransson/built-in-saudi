// Times are written on a 12-hour clock with AM/PM (ص/م in Arabic), the way
// they are read in Saudi Arabia and by the people Sawi Kalam's invitations
// reach. en-GB, kept for its day-month order, writes "am"; this makes it "AM".

export interface ClockFormat {
  format(d: Date | number): string
  /** "Tue 15 Jan, 9:30–10:30 AM": the shared parts written once. */
  formatRange(a: Date | number, b: Date | number): string
}

type Part = { type: string; value: string }
const join = (parts: Part[]) => parts.map((p) => (p.type === 'dayPeriod' ? p.value.toUpperCase() : p.value)).join('')

/** An Intl formatter whose time, if it has one, is on a 12-hour clock. */
export function clockFormat(locale: string, options: Intl.DateTimeFormatOptions): ClockFormat {
  const hasTime = options.hour !== undefined
  // The lib target predates formatRangeToParts; every engine this runs in has it.
  const f = new Intl.DateTimeFormat(locale, hasTime ? { ...options, hour: 'numeric', hourCycle: undefined, hour12: true } : options) as Intl.DateTimeFormat & { formatRangeToParts(a: Date | number, b: Date | number): Part[] }
  return {
    format: (d) => join(f.formatToParts(d)),
    formatRange: (a, b) => join(f.formatRangeToParts(a, b)),
  }
}

/** A time of day given in minutes since midnight: "9:30 AM", or "9 AM" for a
 *  whole hour when `short`. */
export function minutesLabel(minutes: number, locale: string, short = false): string {
  const at = Date.UTC(2000, 0, 1) + (minutes % 1440) * 60_000
  return clockFormat(locale, { hour: 'numeric', ...(short && minutes % 60 === 0 ? {} : { minute: '2-digit' }), timeZone: 'UTC' }).format(at)
}
