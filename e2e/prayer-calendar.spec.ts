import { test, expect, type Page } from '@playwright/test'
// The deployed feed's own code: the address the page builds is fed to it, so
// the test covers the page and the server agreeing on what a link means.
import { parseFeedQuery, prayerFeed, DAYS_BACK, DAYS_AHEAD } from '../functions/prayerCalendarCore.js'

// "Add to calendar" on Prayer Times: a calendar app subscribes to an address
// on our function and re-reads it. The expected times are the INDEPENDENT ones
// `prayer-times.spec.ts` pins for Makkah on 2026-03-15 (computed with adhan in
// node before that file was written), not values read off the feed — so this
// asserts the feed is right, not merely that it has not changed.
//
//   Makkah, Umm al-Qura: fajr 05:14  sunrise 06:30  dhuhr 12:30  asr 15:54  maghrib 18:30  isha 20:00

test.use({ timezoneId: 'Asia/Riyadh' })
const NOW = '2026-03-15T02:15:00Z'
const FN = 'https://us-central1-blitz-ksa.cloudfunctions.net/prayer-calendar'

async function open(page: Page) {
  await page.addInitScript(() => {
    if (!localStorage.getItem('bis-prayer-loc')) localStorage.setItem('bis-prayer-loc', JSON.stringify({ mode: 'city', cityId: 'makkah' }))
  })
  await page.clock.setFixedTime(new Date(NOW))
  await page.goto('/en/apps/prayer-times')
  await page.getByTestId('pray-calendar').click()
  await expect(page.getByTestId('cal-sheet')).toBeVisible()
}

interface Ev { uid: string; start: Date; end: Date; summary: string }
/** Unfold (CRLF + space) and read the VEVENTs back — a second reader, not the writer. */
function events(ics: string): { cal: Record<string, string>; evs: Ev[] } {
  const lines = ics.replace(/\r\n /g, '').split('\r\n')
  const cal: Record<string, string> = {}
  const evs: Ev[] = []
  let cur: Record<string, string> | null = null
  const at = (v: string) => new Date(v.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'))
  for (const l of lines) {
    if (l === 'BEGIN:VEVENT') { cur = {}; continue }
    if (l === 'END:VEVENT') { evs.push({ uid: cur!.UID, start: at(cur!.DTSTART), end: at(cur!.DTEND), summary: cur!.SUMMARY }); cur = null; continue }
    const i = l.indexOf(':')
    if (i > 0) (cur || cal)[l.slice(0, i)] = l.slice(i + 1)
  }
  return { cal, evs }
}
const riyadh = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d)

test('the link subscribes to this city’s Umm al-Qura times, in every calendar app’s own form', async ({ page }) => {
  await open(page)
  // The five prayers by default; the morning markers are opt-in.
  for (const k of ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha']) await expect(page.getByTestId(`cal-p-${k}`)).toBeChecked()
  for (const k of ['sunrise', 'duha']) await expect(page.getByTestId(`cal-p-${k}`)).not.toBeChecked()
  await page.getByTestId('cal-p-sunrise').check()
  await page.getByTestId('cal-length').selectOption('20')

  const href = await page.getByTestId('cal-url').inputValue()
  const url = new URL(href)
  expect(`${url.origin}${url.pathname}`).toBe(FN)
  // A city from the list is public and sent exactly, so the feed agrees with
  // the page to the minute (rounding it moved sunrise by one).
  expect(url.searchParams.get('lat')).toBe('21.4225')
  expect(url.searchParams.get('lng')).toBe('39.8262')
  expect(url.searchParams.get('tz')).toBe('Asia/Riyadh')
  expect(url.searchParams.get('p')).toBe('fajr,sunrise,dhuhr,asr,maghrib,isha')
  expect(url.searchParams.get('name')).toBe('Makkah')

  // Google takes webcal: in `cid`; Apple opens webcal: itself; Outlook takes https: in `url`.
  const google = new URL((await page.getByTestId('cal-google').getAttribute('href'))!)
  expect(google.origin + google.pathname).toBe('https://calendar.google.com/calendar/r')
  expect(google.searchParams.get('cid')).toBe(href.replace(/^https:/, 'webcal:'))
  expect(await page.getByTestId('cal-apple').getAttribute('href')).toBe(href.replace(/^https:/, 'webcal:'))
  const outlook = new URL((await page.getByTestId('cal-outlook').getAttribute('href'))!)
  expect(outlook.searchParams.get('url')).toBe(href)

  // --- what a calendar app gets from that address --------------------------
  const ics = prayerFeed(parseFeedQuery(Object.fromEntries(url.searchParams)), Date.parse(NOW))
  for (const l of ics.split('\r\n')) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75)
  const { cal, evs } = events(ics)
  expect(cal['X-WR-CALNAME']).toBe('Prayer times · Makkah')
  expect(evs).toHaveLength((DAYS_BACK + DAYS_AHEAD + 1) * 6)
  expect(new Set(evs.map((e) => e.uid)).size).toBe(evs.length)

  const today = Object.fromEntries(evs.filter((e) => e.uid.startsWith('20260315-')).map((e) => [e.summary, riyadh(e.start)]))
  expect(today).toEqual({ Fajr: '05:14', Sunrise: '06:30', Dhuhr: '12:30', Asr: '15:54', Maghrib: '18:30', Isha: '20:00' })
  for (const e of evs) expect(e.end.getTime() - e.start.getTime()).toBe(20 * 60000)

  // Read again tomorrow: the days both windows hold keep their UIDs and times,
  // so a refresh updates the calendar instead of doubling it.
  const later = events(prayerFeed(parseFeedQuery(Object.fromEntries(url.searchParams)), Date.parse(NOW) + 86400000)).evs
  const before = new Map(evs.map((e) => [e.uid, e.start.getTime()]))
  const shared = later.filter((e) => before.has(e.uid))
  expect(shared.length).toBe((DAYS_BACK + DAYS_AHEAD) * 6)
  for (const e of shared) expect(e.start.getTime()).toBe(before.get(e.uid))
})

test('my own location goes in the link only to about a kilometre', async ({ browser }) => {
  const ctx = await browser.newContext({ timezoneId: 'Asia/Riyadh', geolocation: { latitude: 24.713645, longitude: 46.675297 }, permissions: ['geolocation'] })
  const page = await ctx.newPage()
  // No saved city: the tool asks for the position itself.
  await page.route(/nominatim|bigdatacloud|geocod/i, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  await page.goto('/en/apps/prayer-times')
  await expect(page.getByTestId('loc-chip')).not.toContainText('Makkah')
  await page.getByTestId('pray-calendar').click()
  const url = new URL(await page.getByTestId('cal-url').inputValue())
  expect(url.searchParams.get('lat')).toBe('24.71')
  expect(url.searchParams.get('lng')).toBe('46.68')
  expect(url.searchParams.get('tz')).toBe('Asia/Riyadh')
  await ctx.close()
})

test('the choices are remembered, and with none chosen there is nothing to subscribe to', async ({ page }) => {
  await open(page)
  await page.getByTestId('cal-p-duha').check()
  await page.getByTestId('cal-length').selectOption('30')
  await page.reload()
  await page.getByTestId('pray-calendar').click()
  await expect(page.getByTestId('cal-p-duha')).toBeChecked()
  await expect(page.getByTestId('cal-length')).toHaveValue('30')

  for (const k of ['fajr', 'duha', 'dhuhr', 'asr', 'maghrib', 'isha']) await page.getByTestId(`cal-p-${k}`).uncheck()
  for (const id of ['cal-google', 'cal-apple', 'cal-outlook']) await expect(page.getByTestId(id)).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('cal-copy')).toBeDisabled()
})

test('the days are the location’s days, and Arabic names fold on characters, not bytes', () => {
  // 23:30 in London is already tomorrow in Riyadh: a London feed must still
  // start its window from LONDON's date.
  const now = Date.parse('2026-03-15T23:30:00Z')
  const london = events(prayerFeed(parseFeedQuery({ lat: '51.51', lng: '-0.13', tz: 'Europe/London', name: 'London' }), now)).evs
  expect(london[0].uid.startsWith('20260308-fajr-')).toBe(true) // 15 March − DAYS_BACK (7)
  expect(DAYS_BACK).toBe(7)
  // Across the clocks changing (29 March) each day's Fajr is still about 24h
  // after the last in UTC: the sky does not change its clocks, so a day put on
  // the wrong date would show as a gap near 0h or 48h.
  const f = (ymd: string) => london.find((e) => e.uid.startsWith(`${ymd}-fajr`))!.start.getTime()
  for (const [a, b] of [['20260328', '20260329'], ['20260329', '20260330']]) expect(Math.abs(f(b) - f(a) - 86400000)).toBeLessThan(10 * 60000)

  // A long Arabic place name: every line within 75 octets, and unfolded it is whole.
  const place = 'المدينة المنورة، حي قباء، شارع الهجرة'
  const ics = prayerFeed(parseFeedQuery({ lat: '24.47', lng: '39.61', tz: 'Asia/Riyadh', lang: 'ar', p: 'fajr', name: place }), now)
  for (const l of ics.split('\r\n')) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75)
  expect(ics).toContain('\r\n ') // it really was folded
  const { cal, evs } = events(ics)
  expect(cal['X-WR-CALNAME']).toBe(`مواقيت الصلاة · ${place}`)
  expect(evs[0].summary).toBe('الفجر')

  // Nonsense is refused rather than guessed at.
  expect(() => parseFeedQuery({ lat: 'x', lng: '1', tz: 'Asia/Riyadh' })).toThrow()
  expect(() => parseFeedQuery({ lat: '1', lng: '1', tz: 'Mars/Olympus' })).toThrow()
})
