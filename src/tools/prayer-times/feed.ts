// Addresses for the prayer-times calendar feed (functions/prayerCalendarCore.js).
//
// The feed is a public GET whose query string IS the subscription: nothing is
// stored server-side. Each calendar app wants the address in its own form:
// Google takes a `webcal:` address in `cid`, Apple opens `webcal:` itself,
// Outlook takes the `https:` address in `url`.

const FN = 'https://us-central1-blitz-ksa.cloudfunctions.net/prayer-calendar'

export const FEED_PRAYERS = ['fajr', 'sunrise', 'duha', 'dhuhr', 'asr', 'maghrib', 'isha'] as const
export type FeedPrayer = (typeof FEED_PRAYERS)[number]
export const DEFAULT_FEED_PRAYERS: FeedPrayer[] = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha']
export const FEED_LENGTHS = [5, 10, 15, 20, 30, 45, 60]

export interface FeedOptions { prayers: FeedPrayer[]; minutes: number }

/** A city from the list is public, so it is sent as it is and the feed agrees
 *  with the page to the minute. The user's own position is cut to two decimals
 *  (about a kilometre), since the address ends up in request logs; that can
 *  move a time by a minute, which is the price. */
const coord = (n: number, exact: boolean) => (exact ? String(n) : (Math.round(n * 100) / 100).toFixed(2))

export function feedUrl(loc: { lat: number; lng: number; tz: string; label: string }, opts: FeedOptions, locale: 'en' | 'ar', isCity: boolean): string {
  const q = new URLSearchParams({
    lat: coord(loc.lat, isCity),
    lng: coord(loc.lng, isCity),
    tz: loc.tz,
    lang: locale,
    p: FEED_PRAYERS.filter((x) => opts.prayers.includes(x)).join(','),
    d: String(opts.minutes),
    name: loc.label,
  })
  return `${FN}?${q}`
}

export const webcalUrl = (https: string) => https.replace(/^https:/, 'webcal:')
export const googleUrl = (https: string) => `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcalUrl(https))}`
export const outlookUrl = (https: string, name: string) =>
  `https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(https)}&name=${encodeURIComponent(name)}`

// The chosen prayers and length, remembered in this browser.
const KEY = 'bis-prayer-feed'
export function loadFeedOptions(): FeedOptions {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) || 'null') as Partial<FeedOptions> | null
    const prayers = (o?.prayers || []).filter((x): x is FeedPrayer => (FEED_PRAYERS as readonly string[]).includes(x))
    const minutes = FEED_LENGTHS.includes(Number(o?.minutes)) ? Number(o!.minutes) : 15
    return { prayers: prayers.length ? prayers : DEFAULT_FEED_PRAYERS, minutes }
  } catch { return { prayers: DEFAULT_FEED_PRAYERS, minutes: 15 } }
}
export function saveFeedOptions(o: FeedOptions) {
  try { localStorage.setItem(KEY, JSON.stringify(o)) } catch { /* ignore */ }
}
