// A prayer-times calendar FEED: an .ics address a calendar app subscribes to
// (Google "From URL", Apple "New Calendar Subscription", Outlook "Subscribe
// from web") and re-reads on its own schedule.
//
// STATELESS. Everything the feed needs is in its address — rounded
// coordinates, the zone, the language, which prayers, how long an event is —
// so nothing is stored, there is no account, and there is nothing per person
// to report or delete. Each read recomputes a rolling window (a week back,
// sixty days ahead) with the same method the rest of the site uses (Umm
// al-Qura, through `adhan`). Every event's UID is fixed by its date, prayer
// and place, so a re-read updates events rather than adding copies.
//
// Times are written in UTC (`…Z`): the calendar shows them on the reader's own
// clock, and no VTIMEZONE block is needed. The DAYS are the location's days,
// worked out in its zone, because "Fajr on the 3rd" means the 3rd where the
// prayer is.
//
// No HTTP in this file, so the function (prayerCalendar.js) and the e2e run
// the same code.
import * as adhan from 'adhan'

export const FEED_PRAYERS = ['fajr', 'sunrise', 'duha', 'dhuhr', 'asr', 'maghrib', 'isha']
export const DEFAULT_PRAYERS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha']
export const DAYS_BACK = 7
export const DAYS_AHEAD = 60
const DUHA_AFTER_SUNRISE_MIN = 20 // as in the Prayer Times tool and the alerts
const LENGTHS = [5, 10, 15, 20, 30, 45, 60]

const NAMES = {
  en: { fajr: 'Fajr', sunrise: 'Sunrise', duha: 'Ḍuḥā', dhuhr: 'Dhuhr', asr: 'Asr', maghrib: 'Maghrib', isha: 'Isha' },
  ar: { fajr: 'الفجر', sunrise: 'الشروق', duha: 'الضحى', dhuhr: 'الظهر', asr: 'العصر', maghrib: 'المغرب', isha: 'العشاء' },
}
const CAL = {
  en: (place) => (place ? `Prayer times · ${place}` : 'Prayer times'),
  ar: (place) => (place ? `مواقيت الصلاة · ${place}` : 'مواقيت الصلاة'),
}
const NOTE = {
  en: 'Umm al-Qura method. From built-in-saudi.com',
  ar: 'طريقة أم القرى. من built-in-saudi.com',
}

export class FeedError extends Error {}

/** Four decimals at most (about 10 m). The PAGE decides how precise to be: a
 *  city from its own public list is sent exactly, so the feed agrees with the
 *  page to the minute (two decimals moved Makkah's sunrise by one), while
 *  "my location" is sent at two decimals, about a kilometre — too coarse to be
 *  somebody's door, at the price of a time now and then a minute off. */
export const roundCoord = (n) => Math.round(Number(n) * 10000) / 10000

function validZone(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return false
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true } catch { return false }
}

/** The feed's options from its query string (an object of strings). Throws
 *  FeedError on anything it cannot use, rather than guessing a place. */
export function parseFeedQuery(q) {
  const lat = roundCoord(q.lat), lng = roundCoord(q.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || q.lat === '' || q.lng === '' || q.lat == null || q.lng == null
    || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new FeedError('lat and lng')
  const tz = String(q.tz || '')
  if (!validZone(tz)) throw new FeedError('tz')
  const lang = q.lang === 'ar' ? 'ar' : 'en'
  const asked = String(q.p || '').split(',').map((x) => x.trim()).filter((x) => FEED_PRAYERS.includes(x))
  const prayers = asked.length ? FEED_PRAYERS.filter((x) => asked.includes(x)) : DEFAULT_PRAYERS
  const d = Math.round(Number(q.d))
  const minutes = LENGTHS.includes(d) ? d : 15
  const place = String(q.name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60)
  return { lat, lng, tz, lang, prayers, minutes, place }
}

/** The calendar date `t` falls on in `tz`, as [y, m (1-12), d]. */
function localDate(tz, t) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(t)).map((x) => [x.type, x.value]))
  return [+p.year, +p.month, +p.day]
}

const pad = (n) => String(n).padStart(2, '0')
const stamp = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
const escapeText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')

/** RFC 5545 folding: lines of at most 75 OCTETS, continued with CRLF + space,
 *  never splitting a multi-byte character (the Arabic names are two bytes a
 *  letter, so counting characters would overrun). */
export function fold(line) {
  const out = []
  let cur = '', bytes = 0
  for (const ch of line) {
    const n = Buffer.byteLength(ch)
    const limit = out.length ? 74 : 75 // a continuation line spends one octet on its space
    if (bytes + n > limit) { out.push(cur); cur = ''; bytes = 0 }
    cur += ch; bytes += n
  }
  out.push(cur)
  return out.join('\r\n ')
}

/** The feed itself, as the text of an .ics file. */
export function prayerFeed(opts, now = Date.now()) {
  const { lat, lng, tz, lang, prayers, minutes, place } = opts
  const params = adhan.CalculationMethod.UmmAlQura()
  const coords = new adhan.Coordinates(lat, lng)
  const names = NAMES[lang]
  const where = `${lat.toFixed(4)}_${lng.toFixed(4)}`
  const dtstamp = stamp(new Date(now))
  const [y, m, d] = localDate(tz, now)
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Built in Saudi//Prayer times//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(CAL[lang](place))}`,
    `X-WR-TIMEZONE:${tz}`,
    `X-WR-CALDESC:${escapeText(NOTE[lang])}`,
    // Asked for, not obeyed: Google ignores both and refreshes when it likes.
    'REFRESH-INTERVAL;VALUE=DURATION:PT12H',
    'X-PUBLISHED-TTL:PT12H',
  ]
  for (let i = -DAYS_BACK; i <= DAYS_AHEAD; i++) {
    // Noon on the location's date, built with the LOCAL constructor: adhan reads
    // the date back with local getters, so this is the location's day whatever
    // zone the server itself runs in.
    const day = new Date(y, m - 1, d + i, 12)
    const pt = new adhan.PrayerTimes(coords, day, params)
    const ymd = `${day.getFullYear()}${pad(day.getMonth() + 1)}${pad(day.getDate())}`
    for (const key of prayers) {
      const at = key === 'duha' ? new Date(pt.sunrise.getTime() + DUHA_AFTER_SUNRISE_MIN * 60000) : pt[key]
      lines.push(
        'BEGIN:VEVENT',
        `UID:${ymd}-${key}-${where}@built-in-saudi.com`,
        `DTSTAMP:${dtstamp}`,
        `DTSTART:${stamp(at)}`,
        `DTEND:${stamp(new Date(at.getTime() + minutes * 60000))}`,
        `SUMMARY:${escapeText(names[key])}`,
        // A prayer does not make you "busy" to somebody booking your time.
        'TRANSP:TRANSPARENT',
        'END:VEVENT',
      )
    }
  }
  lines.push('END:VCALENDAR')
  return lines.map(fold).join('\r\n') + '\r\n'
}
