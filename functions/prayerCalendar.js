// The prayer-times calendar feed (prayerCalendarCore.js) over HTTP: one public
// GET, `prayer-calendar`, that calendar apps poll. Stateless — the options are
// the query string, nothing is stored — so there is no Firestore here and
// nothing for `my-data` to cover. The rounded coordinates do appear in this
// function's request logs, as any URL does; the Privacy page says so.
import { http } from '@google-cloud/functions-framework'
import { parseFeedQuery, prayerFeed, FeedError } from './prayerCalendarCore.js'

http('prayerCalendar', (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).set('Allow', 'GET, HEAD').send('GET only')
  let opts
  try { opts = parseFeedQuery(req.query || {}) } catch (e) {
    if (e instanceof FeedError) return res.status(400).type('text/plain').send(`bad ${e.message}`)
    throw e
  }
  res.set('Content-Type', 'text/calendar; charset=utf-8')
  res.set('Content-Disposition', 'inline; filename="prayer-times.ics"')
  // Times only change by the day; a cache spares recomputing for every poll.
  res.set('Cache-Control', 'public, max-age=21600')
  // Opened in a browser tab (the "copy link" case), it must not be scripted.
  res.set('X-Content-Type-Options', 'nosniff')
  if (req.method === 'HEAD') return res.status(200).end()
  res.status(200).send(prayerFeed(opts))
})
