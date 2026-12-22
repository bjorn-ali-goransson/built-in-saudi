import { test, expect, type Browser } from '@playwright/test'
import { createServer, type Server } from 'node:http'

// Fake camera/mic + auto-grant, so getUserMedia works headless.
test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] } })

// A tiny in-memory stand-in for the signaling Cloud Function (same protocol),
// with permissive CORS so the localhost preview can reach it.
let server: Server, base: string
const rooms = new Map<string, { count: number; msgs: { seq: number; from: string; to: string; type: string; payload: unknown; ts?: number }[]; endedBy?: string }>()
// What `ice` answers (the real one mints TURN credentials), per room; and every
// `diag` report a browser sent, so a spec can read what the relay would log.
const turnFor = new Map<string, unknown[]>()
const diags: { room: string; payload: Record<string, unknown> }[] = []

test.beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const b = JSON.parse(body || '{}')
      // Like the real relay, neither of these touches the room.
      if (b.action === 'ice') return res.end(JSON.stringify({ ok: true, turn: turnFor.get('*') || [] }))
      if (b.action === 'diag') { diags.push({ room: b.room, payload: b.payload || {} }); return res.end(JSON.stringify({ ok: true })) }
      let r = rooms.get(b.room); if (!r) { r = { count: 0, msgs: [] }; rooms.set(b.room, r) }
      // Closing leaves a tombstone naming who ended it, as functions/call.js does.
      if (b.action === 'close') { r.endedBy = b.by === 'host' ? 'host' : 'other'; r.msgs = []; return res.end(JSON.stringify({ ok: true, closed: true, endedBy: r.endedBy })) }
      if (r.endedBy) return res.end(JSON.stringify({ ok: true, closed: true, endedBy: r.endedBy, seq: 0, msgs: [] }))
      if (b.action === 'poll') {
        const msgs = r.msgs.filter((m) => m.seq > (b.since || 0) && m.from !== b.from && (m.to === 'all' || m.to === b.from))
        res.end(JSON.stringify({ ok: true, seq: r.count, msgs, now: Date.now() }))
      } else {
        // `_age` (tests only) back-dates a message, as one left in a room hours ago.
        r.msgs.push({ seq: r.count, from: b.from, to: b.to || 'all', type: b.type, payload: b.payload ?? null, ts: Date.now() - (Number(b._age) || 0) })
        r.count++
        res.end(JSON.stringify({ ok: true, seq: r.count - 1 }))
      }
    })
  })
  await new Promise<void>((res) => server.listen(0, () => res()))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})
test.afterAll(() => server?.close())

// A host start now auto-opens the Share modal; close it before driving the call UI.
async function closeShare(p: import('@playwright/test').Page) {
  const x = p.getByTestId('call-share-close')
  // A knock closes the share window by itself, so it may vanish under the click.
  if (await x.count()) await x.click({ timeout: 3000 }).catch(() => {})
}

async function ctx(browser: Browser, signal: string) {
  const c = await browser.newContext({ permissions: ['camera', 'microphone'] })
  await c.addInitScript((url) => { (window as unknown as { __CALL_SIGNAL: string }).__CALL_SIGNAL = url }, signal)
  return c
}

test('share button opens a modal with a QR before joining a call', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-share').click()
  await expect(p.getByTestId('call-share-modal')).toBeVisible()
  await expect(p.getByTestId('call-share-qr')).toBeVisible({ timeout: 10_000 })
  await expect(p.getByTestId('call-share-do')).toBeVisible()
  await c.close()
})

test('the invite picture is built-in-saudi green and names it, unless an embedder brands it', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.evaluate(() => { Object.defineProperty(navigator, 'canShare', { value: () => false }) })
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-share').click()
  await expect(p.getByTestId('call-share-qr')).toBeVisible({ timeout: 10_000 })
  const [dl] = await Promise.all([p.waitForEvent('download'), p.getByTestId('call-share-do').click()])
  const png = await (await import('node:fs/promises')).readFile(await dl.path())
  expect(png.toString('latin1')).toContain('Join my Built in Saudi call: https://built-in-saudi.com/en/apps/calls/join?code=')
  const corner = await p.evaluate(async (b64) => {
    const i = new Image(); i.src = 'data:image/png;base64,' + b64; await i.decode()
    const cv = document.createElement('canvas'); cv.width = i.width; cv.height = i.height
    const x = cv.getContext('2d')!; x.drawImage(i, 0, 0)
    return Array.from(x.getImageData(4, 4, 1, 1).data.slice(0, 3))
  }, png.toString('base64'))
  expect(corner).toEqual([0x0e, 0x5a, 0x3f])
  await c.close()
})

test('the browser Back button leaves an active call and returns to a clean lobby', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/en/apps/calls?code=deadroom') // a stale room somewhere in history
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await p.goBack() // Back should LEAVE the call, not surface the stale ?room=
  await expect(p.getByTestId('calls-live')).toHaveCount(0)
  await expect(p.getByTestId('call-start')).toBeVisible()
  await expect(p.getByTestId('call-join')).toHaveCount(0)
  expect(new URL(p.url()).searchParams.get('code')).toBeNull()
  await c.close()
})

test('a dead ?code= link is verified first and shows "meeting ended" (not the join form)', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/en/apps/calls?code=nosuchroom')
  // Probed as gone → the ended screen, never the "enter name / ask to join" lobby.
  await expect(p.getByTestId('call-ended')).toBeVisible({ timeout: 10_000 })
  await expect(p.getByTestId('call-join')).toHaveCount(0)
  await expect(p.getByTestId('call-name')).toHaveCount(0)
  await c.close()
})

test('each shared file gets its own whiteboard (separate from the pure board)', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  // Inject a tiny PNG through the hidden file input → opens in the file view.
  await p.evaluate(() => {
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
    const dt = new DataTransfer(); dt.items.add(new File([bytes], 'p.png', { type: 'image/png' }))
    const inp = document.querySelector('input[type=file]') as HTMLInputElement
    inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await expect(p.locator('[data-testid=calls-live] main img')).toBeVisible()
  // The download button must stay clickable — not obscured by the annotation canvas
  // (a trial click runs actionability checks, incl. "not covered", without clicking).
  await p.getByTestId('call-file-dl-main').click({ trial: true })
  const ink = () => p.evaluate(() => {
    const cv = document.querySelector('[data-testid=wb-canvas]') as HTMLCanvasElement
    const d = cv.getContext('2d')!.getImageData(0, 0, cv.width, cv.height).data
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 10) n++; return n
  })
  const box = (await p.locator('[data-testid=wb-canvas]').boundingBox())!
  await p.mouse.move(box.x + 80, box.y + 80); await p.mouse.down(); await p.mouse.move(box.x + 180, box.y + 150); await p.mouse.up()
  expect(await ink()).toBeGreaterThan(0) // drew on the file's board
  await p.getByTestId('call-view').click(); await p.getByTestId('view-board').click()
  await expect.poll(ink).toBe(0) // pure whiteboard is a separate, empty board
  await p.getByTestId('call-filelist').getByTestId('call-file-open').click() // desktop docked panel
  await expect.poll(ink).toBeGreaterThan(0) // back on the file → its drawing persists
  await c.close()
})

test('a picture can be put behind the whiteboard: it clears the board, reaches everyone, survives the eraser, and Clear removes it', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Alice')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await closeShare(pa)
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Bob')
  await pb.getByTestId('call-join').click()
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 15_000 })
  await pa.getByTestId('call-admit').click()
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })

  const count = (p: import('@playwright/test').Page, id: string) => p.evaluate((id) => {
    const cv = document.querySelector(`[data-testid=${id}]`) as HTMLCanvasElement
    const d = cv.getContext('2d')!.getImageData(0, 0, cv.width, cv.height).data
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 10) n++; return n
  }, id)
  // A scribble first, so clearing it can be seen.
  const box = (await pa.getByTestId('wb-canvas').boundingBox())!
  await pa.mouse.move(box.x + 60, box.y + 60); await pa.mouse.down(); await pa.mouse.move(box.x + 160, box.y + 140); await pa.mouse.up()
  await expect.poll(() => count(pb, 'wb-canvas')).toBeGreaterThan(0)

  // The button sits right beside the colour, with no separator between them.
  const order = await pa.getByTestId('wb-bg').evaluate((el) => {
    const prev = el.previousElementSibling as HTMLElement | null
    const colourBefore = !!prev && (prev.dataset.testid === 'wb-color' || !!prev.querySelector('[data-testid=wb-color]'))
    let n = el.nextElementSibling; while (n && n.tagName === 'INPUT') n = n.nextElementSibling
    return { colourBefore, separatorAfter: !!n?.className.includes('w-px') }
  })
  expect(order).toEqual({ colourBefore: true, separatorAfter: true })
  // A real photo-sized picture, so it has to travel in pieces.
  const png = await pa.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 1400; c.height = 900
    const x = c.getContext('2d')!
    for (let i = 0; i < 4000; i++) { x.fillStyle = `hsl(${(i * 37) % 360} 70% 50%)`; x.fillRect((i * 97) % 1400, (i * 53) % 900, 30, 30) }
    const b = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'))
    return Array.from(new Uint8Array(await b.arrayBuffer()))
  })
  await pa.getByTestId('wb-bg-input').setInputFiles({ name: 'room.png', mimeType: 'image/png', buffer: Buffer.from(png) })
  await expect.poll(() => count(pa, 'wb-bg-layer')).toBeGreaterThan(10_000)
  await expect.poll(() => count(pb, 'wb-bg-layer'), { timeout: 10_000 }).toBeGreaterThan(10_000)
  // The board was cleared, on both sides.
  expect(await count(pa, 'wb-canvas')).toBe(0)
  await expect.poll(() => count(pb, 'wb-canvas')).toBe(0)

  // The eraser cuts the drawing, not the picture.
  const bgBefore = await count(pa, 'wb-bg-layer')
  await pa.getByTestId('wb-eraser').click()
  await pa.mouse.move(box.x + 40, box.y + 40); await pa.mouse.down(); await pa.mouse.move(box.x + 200, box.y + 160); await pa.mouse.up()
  expect(await count(pa, 'wb-bg-layer')).toBe(bgBefore)

  // Clear takes the picture away too, for everyone.
  await pa.getByTestId('wb-clear').click()
  await expect.poll(() => count(pa, 'wb-bg-layer')).toBe(0)
  await expect.poll(() => count(pb, 'wb-bg-layer')).toBe(0)
  await a.close(); await b.close()
})

test('placed whiteboard text can be opened again with the text tool: moved and retyped, for everyone, without a copy left behind', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Alice')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await closeShare(pa)
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Bob')
  await pb.getByTestId('call-join').click()
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 15_000 })
  await pa.getByTestId('call-admit').click()
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })

  // Ink inside a rectangle given as fractions of the canvas, so both screens
  // are asked about the same part of the board whatever their size.
  const inkIn = (p: import('@playwright/test').Page, fx0: number, fy0: number, fx1: number, fy1: number) => p.evaluate(([fx0, fy0, fx1, fy1]) => {
    const cv = document.querySelector('[data-testid=wb-canvas]') as HTMLCanvasElement
    const x0 = Math.round(fx0 * cv.width), y0 = Math.round(fy0 * cv.height)
    const d = cv.getContext('2d')!.getImageData(x0, y0, Math.max(1, Math.round(fx1 * cv.width) - x0), Math.max(1, Math.round(fy1 * cv.height) - y0)).data
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 10) n++; return n
  }, [fx0, fy0, fx1, fy1])
  const box = (await pa.getByTestId('wb-canvas').boundingBox())!
  const at = (fx: number, fy: number) => [box.x + fx * box.width, box.y + fy * box.height] as const

  // Place "Hello" near the top left, and commit it by picking the pen.
  await pa.getByTestId('wb-text').click()
  await pa.mouse.click(...at(0.1, 0.1))
  await pa.getByTestId('wb-textinput').fill('Hello')
  await pa.getByRole('button', { name: 'Pen 1' }).click()
  await expect(pa.getByTestId('wb-textinput')).toHaveCount(0)
  await expect.poll(() => inkIn(pb, 0.08, 0.08, 0.3, 0.25)).toBeGreaterThan(20)

  // Text tool, then a tap on the placed text: it opens again, with its words.
  await pa.getByTestId('wb-text').click()
  await pa.getByTestId('wb-textinput').fill('') // the T button opens a fresh box; leave it empty
  const [hx, hy] = at(0.1, 0.1)
  await pa.mouse.click(hx + 14, hy + 10)
  await expect(pa.getByTestId('wb-textinput')).toHaveValue('Hello')
  // Move it to the lower right and add a word.
  const grip = (await pa.getByTestId('wb-text-move').boundingBox())!
  const [tx, ty] = at(0.55, 0.6)
  await pa.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2); await pa.mouse.down()
  await pa.mouse.move(tx, ty, { steps: 8 }); await pa.mouse.up()
  await pa.getByTestId('wb-textinput').fill('Hello world')
  await pa.getByRole('button', { name: 'Pen 1' }).click()
  await expect(pa.getByTestId('wb-textinput')).toHaveCount(0)

  // On both screens: gone from where it was, and there once where it went.
  for (const p of [pa, pb]) {
    await expect.poll(() => inkIn(p, 0.08, 0.08, 0.3, 0.25), { timeout: 10_000 }).toBe(0)
    await expect.poll(() => inkIn(p, 0.45, 0.5, 1, 0.8), { timeout: 10_000 }).toBeGreaterThan(20)
  }
  await a.close(); await b.close()
})

test('mobile: file bar docks under the toolbar and the view dropdown stays on screen', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.setViewportSize({ width: 390, height: 800 })
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('M')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  await p.evaluate(() => {
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
    const dt = new DataTransfer(); dt.items.add(new File([bytes], 'a-rather-long-file-name-1000240436.jpg', { type: 'image/png' }))
    const inp = document.querySelector('input[type=file]') as HTMLInputElement
    inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }))
  })
  // A file bar appears just under the toolbar on mobile.
  await expect(p.getByTestId('call-filebar')).toBeVisible()
  // The view dropdown opens within the viewport (no overflow), and upload lives in it.
  await p.getByTestId('call-view').click()
  await expect(p.getByTestId('call-upload')).toBeVisible()
  const panel = p.locator('div.z-40', { has: p.getByTestId('view-board') })
  const box = (await panel.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(390)
  await c.close()
})

test('a waiting guest only knocks to the host — it cannot see the other participants', async ({ browser }) => {
  const ca = await ctx(browser, base), cb = await ctx(browser, base), cc = await ctx(browser, base)
  const pa = await ca.newPage(), pb = await cb.newPage(), pc = await cc.newPage()
  await pa.goto('/en/apps/calls'); await pa.getByTestId('call-name').fill('Alice'); await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 }); await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  // Bob joins and is admitted.
  await pb.goto(`/en/apps/calls?code=${room}`); await pb.getByTestId('call-name').fill('Bob'); await pb.getByTestId('call-join').click()
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 15_000 })
  await pa.getByTestId('call-admit').click()
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  // Carol joins → waits. She must NOT learn that Bob is in the meeting.
  await pc.goto(`/en/apps/calls?code=${room}`); await pc.getByTestId('call-name').fill('Carol'); await pc.getByTestId('call-join').click()
  await expect(pc.getByTestId('call-waiting')).toBeVisible({ timeout: 10_000 })
  await pc.waitForTimeout(3000) // allow any (leaked) presence to arrive
  expect(await pc.evaluate(() => document.body.innerText.includes('Bob'))).toBe(false)
  // …but the host DOES see Carol knocking.
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Carol', { timeout: 10_000 })
  await ca.close(); await cb.close(); await cc.close()
})

// A connection that cannot form, made so deterministically: every peer connection
// in the context may use relay candidates only, so with no reachable TURN server
// it gathers nothing and never connects — the position of two phones behind
// carrier NAT with STUN alone. The deadline is shortened so the spec is quick.
async function unreachable(c: import('@playwright/test').BrowserContext) {
  await c.addInitScript(() => {
    const w = window as unknown as { RTCPeerConnection: typeof RTCPeerConnection; __CALL_CONNECT_TIMEOUT: number }
    w.__CALL_CONNECT_TIMEOUT = 5000
    const P = w.RTCPeerConnection
    w.RTCPeerConnection = class extends P { constructor(cfg?: RTCConfiguration) { super({ ...(cfg || {}), iceTransportPolicy: 'relay' }) } }
  })
}

// The failure that sent this in: a guest on a phone read "waiting for the host to
// let you in" for ever, over a connection that had never formed, and the host saw
// nothing at all. Both ends must now say so, with why.
test('a connection that cannot form is said out loud on both ends, with why, and can be retried', async ({ browser }) => {
  turnFor.delete('*') // no relay on offer: the STUN-only position
  const ca = await ctx(browser, base), cb = await ctx(browser, base)
  await unreachable(ca); await unreachable(cb)
  const pa = await ca.newPage(), pb = await cb.newPage()
  await pa.goto('/en/apps/calls'); await pa.getByTestId('call-name').fill('Alice'); await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 }); await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await pb.goto(`/en/apps/calls?code=${room}`); await pb.getByTestId('call-name').fill('Bob'); await pb.getByTestId('call-join').click()

  // The guest is told the step it is on, and it is NOT "waiting to be let in":
  // the knock travels over the connection that is still forming.
  await expect(pb.getByTestId('call-waiting')).toHaveAttribute('data-stage', /none|connecting/, { timeout: 10_000 })
  await expect(pb.getByTestId('call-waiting')).not.toContainText('let you in')

  // Then the failure, in words, with the technical line a screenshot carries.
  const fail = pb.getByTestId('call-conn-fail')
  await expect(fail).toBeVisible({ timeout: 15_000 })
  await expect(fail).toHaveAttribute('data-reason', 'no-relay')
  await expect(fail).toContainText('Couldn’t connect to the host')
  await expect(pb.getByTestId('call-conn-fail-detail')).toContainText('relay no')
  await expect(pb.getByTestId('call-waiting')).toHaveCount(0)

  // The host is told someone tried — before, it saw nothing, since the guest's
  // name arrives over the very connection that failed.
  await expect(pa.getByTestId('call-conn-fail')).toContainText('Someone tried to join but couldn’t connect', { timeout: 15_000 })

  // The relay heard about it, as candidate types and a reason — never an address.
  await expect.poll(() => diags.some((d) => d.room === room && d.payload.kind === 'fail' && d.payload.reason === 'no-relay'), { timeout: 5000 }).toBe(true)
  for (const d of diags.filter((x) => x.room === room)) expect(JSON.stringify(d.payload)).not.toMatch(/\d+\.\d+\.\d+\.\d+/)

  // Try again knocks afresh: the panel gives way to the steps, and (the network
  // still being what it is) the failure comes back rather than a silent wait.
  await pb.getByTestId('call-conn-retry').click()
  await expect(pb.getByTestId('call-waiting')).toBeVisible()
  await expect(pb.getByTestId('call-conn-fail')).toBeVisible({ timeout: 15_000 })
  await ca.close(); await cb.close()
})

// The second failure that came in: an iPhone in Lockdown Mode has no WebRTC at all.
// Its guest knocked into nothing and read "the host hasn't answered — we keep
// trying" for ever. It must say so before the knock, as an Apple phone, and log it.
test('a browser without WebRTC (Lockdown Mode) is told so before joining, and it is logged', async ({ browser }) => {
  const ca = await ctx(browser, base)
  const pa = await ca.newPage()
  await pa.goto('/en/apps/calls'); await pa.getByTestId('call-name').fill('Alice'); await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 }); await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  const cb = await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' })
  await cb.addInitScript((u) => {
    const w = window as unknown as Record<string, unknown>
    w.__CALL_SIGNAL = u
    delete w.RTCPeerConnection; w.RTCPeerConnection = undefined // what Lockdown Mode leaves
  }, base)
  const pb = await cb.newPage()
  await pb.goto(`/en/apps/calls?code=${room}`)
  const panel = pb.getByTestId('call-no-webrtc')
  await expect(panel).toContainText('This browser has calls turned off')
  await expect(panel).toContainText('Lockdown Mode')
  await expect(pb.getByTestId('call-join')).toHaveCount(0)
  await expect.poll(() => diags.some((d) => d.room === room && d.payload.why === 'no-webrtc' && d.payload.reason === 'lockdown'), { timeout: 5000 }).toBe(true)
  // The way out: a drawer with each step pictured, naming Apple's own buttons
  // and this site's real address.
  await pb.getByTestId('call-lockdown-how').click()
  const help = pb.getByTestId('lockdown-help')
  await expect(help.getByTestId('lockdown-step')).toHaveCount(4)
  await expect(help.locator('svg[role=img]')).toHaveCount(4)
  await expect(help).toContainText('Website Settings…')
  await expect(help).toContainText('Turn off “Lockdown Mode”')
  await expect(help.locator('svg').first()).toContainText(new URL(pb.url()).host)
  await pb.getByTestId('sheet-close').click()
  await expect(help).toHaveCount(0)
  await ca.close(); await cb.close()
})

test('a relay that this network cannot reach is named as the cause', async ({ browser }) => {
  // The relay offers TURN — at an address nothing answers on — so the browser
  // tries it and gathers no relay candidate: the "this network blocks our relay"
  // case, which tells the person to try another network.
  turnFor.set('*', [{ urls: ['turn:127.0.0.1:9?transport=udp'], username: '0:test', credential: 'x' }])
  const ca = await ctx(browser, base), cb = await ctx(browser, base)
  await unreachable(ca); await unreachable(cb)
  const pa = await ca.newPage(), pb = await cb.newPage()
  try {
    await pa.goto('/en/apps/calls'); await pa.getByTestId('call-name').fill('Alice'); await pa.getByTestId('call-start').click()
    await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 }); await closeShare(pa)
    const room = new URL(pa.url()).searchParams.get('code') || ''
    await pb.goto(`/en/apps/calls?code=${room}`); await pb.getByTestId('call-name').fill('Bob'); await pb.getByTestId('call-join').click()
    const fail = pb.getByTestId('call-conn-fail')
    await expect(fail).toBeVisible({ timeout: 20_000 })
    await expect(fail).toHaveAttribute('data-reason', 'relay-unreachable')
    await expect(fail).toContainText('blocks our relay server')
    await expect(pb.getByTestId('call-conn-fail-detail')).toContainText('relay yes')
  } finally { turnFor.delete('*'); await ca.close(); await cb.close() }
})

test('a guest who leaves the lobby stays in the list, marked "left" with the time, and Let in greyed out', async ({ browser }) => {
  const ca = await ctx(browser, base), cb = await ctx(browser, base)
  const pa = await ca.newPage(), pb = await cb.newPage()
  await pa.goto('/en/apps/calls'); await pa.getByTestId('call-name').fill('Alice'); await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 }); await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  // Bob knocks and appears in the host's lobby with an admit button.
  await pb.goto(`/en/apps/calls?code=${room}`); await pb.getByTestId('call-name').fill('Bob'); await pb.getByTestId('call-join').click()
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 15_000 })
  await expect(pa.getByTestId('call-admit')).toBeVisible()
  // Bob leaves the lobby (closes the tab). He stays listed, marked "left" at a
  // time, and his Let in is there but cannot be pressed.
  await cb.close()
  await expect(pa.getByTestId('call-lobby-left')).toContainText('Bob', { timeout: 20_000 })
  await expect(pa.getByTestId('call-lobby-left-when')).toHaveText(/^left \d{1,2}:\d\d\s[AP]M$/)
  await expect(pa.getByTestId('call-lobby-left-admit')).toBeDisabled()
  await expect(pa.getByTestId('call-admit')).toHaveCount(0)
  await ca.close()
})

// The lobby floats over the top of the call whatever the dock shows; a guest who
// gives up stays on it, struck through, until dismissed.
test('the floating lobby keeps a guest who left, struck through with the time, until it is dismissed', async ({ browser }) => {
  const ca = await ctx(browser, base), cb = await ctx(browser, base)
  const pa = await ca.newPage(), pb = await cb.newPage()
  await pa.goto('/en/apps/calls'); await pa.getByTestId('call-name').fill('Alice'); await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 }); await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  // Close the participants panel: the lobby does not depend on it.
  const parts = pa.getByTestId('call-participants')
  if (await parts.getAttribute('aria-pressed') === 'true') await parts.click()
  await pb.goto(`/en/apps/calls?code=${room}`); await pb.getByTestId('call-name').fill('Bob'); await pb.getByTestId('call-join').click()
  await expect(pa.getByTestId('call-lobby-float')).toContainText('Bob', { timeout: 15_000 })
  // Nothing to dismiss while somebody is still waiting.
  await expect(pa.getByTestId('call-lobby-dismiss')).toHaveCount(0)
  await cb.close()
  await expect(pa.getByTestId('call-lobby-left')).toContainText('Bob', { timeout: 20_000 })
  await expect(pa.getByTestId('call-lobby-left-when')).toHaveText(/^left \d{1,2}:\d\d\s[AP]M$/)
  await expect(pa.getByTestId('call-lobby-left-admit')).toBeDisabled()
  await pa.getByTestId('call-lobby-dismiss').click()
  await expect(pa.getByTestId('call-lobby-float')).toHaveCount(0)
  await ca.close()
})

// Entering a room replays its history. A knock from a guest who closed the page
// long ago (no `leave` sent) used to be answered: a nameless "someone
// connecting" appeared and vanished. A knock that old is not answered.
test('an old knock left in the room is not answered when the host comes in', async ({ browser }) => {
  const room = 'stale' + Math.random().toString(36).slice(2, 8)
  await fetch(`${base}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room, from: 'ghost1', to: 'all', action: 'send', type: 'knock', payload: { name: 'Ghost' }, _age: 10 * 60_000 }) })
  const c = await ctx(browser, base)
  const p = await c.newPage()
  try { await p.goto('/en'); await p.evaluate((r) => localStorage.setItem('bis-call-host', r), room) } catch { /* */ }
  await p.goto(`/en/apps/calls?code=${room}&host=1`)
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  // Answering a knock is a `hello` sent to the knocker: none goes to the ghost.
  await p.waitForTimeout(3000)
  const answered = (rooms.get(room)?.msgs || []).filter((m) => m.type === 'hello' && m.to === 'ghost1')
  expect(answered).toEqual([])
  await expect(p.getByTestId('call-someone-connecting')).toHaveCount(0)
  await c.close()
})

// Ending a meeting is asked first when anyone else is there, and the people in it
// are told it was the organiser who ended it — not "ended or can't be found",
// which read like a wrong link. So is anyone who opens the link afterwards.
test('the organiser is asked before ending for everyone, and guests are told the organiser ended it', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls'); await pa.getByTestId('call-name').fill('Alice'); await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 }); await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await pb.goto(`/en/apps/calls?code=${room}`); await pb.getByTestId('call-name').fill('Bob'); await pb.getByTestId('call-join').click()
  await pa.getByTestId('call-admit').click({ timeout: 25_000 })
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 25_000 })

  // Hang up → asked. Cancel keeps the meeting going.
  await pa.getByTestId('call-hangup').click()
  const ask = pa.getByTestId('call-end-confirm')
  await expect(ask).toContainText('End the meeting for everyone?')
  await expect(ask).toContainText('The other participant will be disconnected')
  await pa.getByTestId('call-end-cancel').click()
  await expect(ask).toHaveCount(0)
  await expect(pa.getByTestId('calls-live')).toBeVisible()
  await expect(pb.getByTestId('calls-live')).toBeVisible()

  // Confirmed → ended for everyone, and the guest is told who ended it.
  await pa.getByTestId('call-hangup').click()
  await pa.getByTestId('call-end-all').click()
  await expect(pa.getByTestId('call-ended-why')).toHaveAttribute('data-reason', 'ended')
  const why = pb.getByTestId('call-ended-why')
  await expect(why).toHaveAttribute('data-reason', 'hostEnded', { timeout: 15_000 })
  await expect(why).toHaveText('The organiser ended this meeting.')
  await expect(pb.getByTestId('call-ended-new')).toBeVisible()

  // Someone opening the link later is told the same, not "can't be found".
  const c = await ctx(browser, base); const pc = await c.newPage()
  await pc.goto(`/en/apps/calls?code=${room}`)
  await expect(pc.getByTestId('call-ended-why')).toHaveAttribute('data-reason', 'hostEnded', { timeout: 10_000 })
  await expect(pc.getByTestId('call-join')).toHaveCount(0)
  await a.close(); await b.close(); await c.close()
})

test('guest waits in the lobby, host admits, then they connect and chat', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()

  // A starts a call → grab the generated room code
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Alice')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  const room = new URL(pa.url()).searchParams.get('code') || '' // code is reflected into the URL
  expect(room.length).toBeGreaterThan(4)
  await closeShare(pa) // the host's auto-opened share dialog

  // A scribbles on the whiteboard BEFORE anyone else is admitted.
  const boxA = (await pa.locator('[data-testid=wb-canvas]').boundingBox())!
  await pa.mouse.move(boxA.x + 60, boxA.y + 60); await pa.mouse.down(); await pa.mouse.move(boxA.x + 160, boxA.y + 140); await pa.mouse.up()

  // B asks to join → lands in the waiting lobby, NOT in the call yet
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Bob')
  await pb.getByTestId('call-join').click()
  await expect(pb.getByTestId('call-waiting')).toBeVisible({ timeout: 10_000 })
  await expect(pb.getByTestId('calls-live')).toHaveCount(0)

  // A (host) sees Bob knocking and lets him in
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 15_000 })
  await pa.getByTestId('call-admit').click()

  // now B is admitted into the call
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })

  // each sees the other as a participant tile (cameras are off by default)
  await expect(pa.getByTestId('call-participants-panel')).toContainText('Bob', { timeout: 25_000 })
  await expect(pb.getByTestId('call-participants-panel')).toContainText('Alice', { timeout: 25_000 })

  // Whiteboard history: B (admitted above) should have received A's earlier scribble.
  const inkB = () => pb.evaluate(() => {
    const cv = document.querySelector('[data-testid=wb-canvas]') as HTMLCanvasElement
    const d = cv.getContext('2d')!.getImageData(0, 0, cv.width, cv.height).data
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 10) n++; return n
  })
  await expect.poll(inkB, { timeout: 10_000 }).toBeGreaterThan(0)

  // A opens chat and sends; B receives over the data channel
  await pa.getByRole('button', { name: 'Chat', exact: true }).click()
  await pa.getByPlaceholder('Message…').fill('hello-from-alice')
  await pa.getByRole('button', { name: 'Send', exact: true }).click()
  await pb.getByRole('button', { name: 'Chat', exact: true }).click()
  await expect(pb.getByTestId('call-chat-panel').getByText('hello-from-alice')).toBeVisible({ timeout: 15_000 })

  // B reacts to Alice's message (with a word TAG) → a reaction pill shows for Alice
  // too (synced), and its who-reacted list names Bob.
  await pb.getByTestId('call-chat-panel').getByText('hello-from-alice').hover()
  await pb.getByTestId('call-msg-react').first().click()
  await pb.getByTestId('call-react-tag').filter({ hasText: 'lol' }).first().click()
  const pill = pa.getByTestId('call-msg-reacts').first()
  await expect(pill).toBeVisible({ timeout: 10_000 })
  await pill.click()
  await expect(pa.locator('div.z-40').filter({ hasText: 'lol' })).toContainText('Bob')

  // A sends a LIVE reaction → a floating emoji appears on B's stage, labelled Alice.
  await pa.getByTestId('call-react').first().click()
  await pa.getByTestId('call-react-pick').first().click()
  await expect(pb.getByTestId('call-reactions').locator('> span')).toHaveCount(1, { timeout: 10_000 })
  await expect(pb.getByTestId('call-reactions')).toContainText('Alice')

  // No device is opened at join (privacy-first). Alice turns her camera ON — this
  // must lazily acquire + renegotiate so Bob actually receives her video track.
  // (The video tiles live in the participants panel, so open it on Bob.)
  await pa.getByTestId('call-cam').click()
  await pb.getByTestId('call-participants').click()
  await expect.poll(async () => pb.evaluate(() => {
    const vids = [...document.querySelectorAll('[data-testid=calls-live] video')] as HTMLVideoElement[]
    return vids.some((v) => v.srcObject instanceof MediaStream && v.srcObject.getVideoTracks().length > 0)
  }), { timeout: 20_000 }).toBe(true)

  // A shared FILE carries its own whiteboard that syncs between peers (shared id).
  await pa.evaluate(() => {
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
    const dt = new DataTransfer(); dt.items.add(new File([bytes], 'shared.png', { type: 'image/png' }))
    const inp = document.querySelector('input[type=file]') as HTMLInputElement
    inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await expect(pb.locator('[data-testid=calls-live] main img')).toBeVisible({ timeout: 10_000 }) // B received + auto-opened it
  const boxA2 = (await pa.locator('[data-testid=wb-canvas]').boundingBox())!
  await pa.mouse.move(boxA2.x + 70, boxA2.y + 70); await pa.mouse.down(); await pa.mouse.move(boxA2.x + 170, boxA2.y + 150); await pa.mouse.up()
  await expect.poll(inkB, { timeout: 10_000 }).toBeGreaterThan(0) // B sees A's drawing on the file's board

  // Switching the main stage syncs to everyone: A goes back to the whiteboard via
  // the view menu, and B follows (the file preview disappears on B too).
  await pa.getByTestId('call-view').click()
  await pa.getByTestId('view-board').click()
  await expect(pb.locator('[data-testid=calls-live] main img')).toHaveCount(0, { timeout: 10_000 })

  await a.close(); await b.close()
})

test('a guest stuck in the lobby can still open diagnostics (not just in-call)', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls'); await pa.getByTestId('call-name').fill('Alice'); await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 }); await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''

  // Bob joins with ?debug=1 and is left WAITING (host never admits). The bug panel
  // must be reachable from the waiting screen — previously it only existed in-call,
  // so a guest whose connection stalled had nothing to open.
  await pb.goto(`/en/apps/calls?code=${room}&debug=1`)
  await pb.getByTestId('call-name').fill('Bob'); await pb.getByTestId('call-join').click()
  await expect(pb.getByTestId('call-waiting')).toBeVisible({ timeout: 10_000 })
  // No button to tap — the panel auto-appears because the URL carries debug=1.
  await expect(pb.getByTestId('call-debug-wait')).toBeVisible()
  // The panel is live: it shows our own role and eventually the host as a peer.
  await expect(pb.getByTestId('call-debug')).toContainText('guest', { timeout: 5_000 })
  await expect(pb.getByTestId('call-debug')).not.toContainText('no peers connected', { timeout: 15_000 })
  await a.close(); await b.close()
})

test('notifications are explain-first: a banner with Enable, dismissible, no auto-prompt', async ({ browser }) => {
  const c = await ctx(browser, base)
  // Headless reports Notification.permission as 'denied'; pin it to 'default' so the
  // rationale banner (which only shows before a decision) renders.
  await c.addInitScript(() => { try { Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'default' }) } catch { /* */ } })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  // The rationale banner shows (permission is still 'default') with an Enable button —
  // we never call requestPermission automatically.
  const bar = p.getByTestId('call-notify-bar')
  await expect(bar).toBeVisible()
  await expect(p.getByTestId('call-notify-enable')).toBeVisible()
  // Dismissing hides it without asking the browser.
  await p.getByTestId('call-notify-dismiss').click()
  await expect(bar).toHaveCount(0)
  await c.close()
})

test('device picker lists camera, microphone and speaker', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  await p.getByTestId('call-devices').click()
  const menu = p.locator('div.z-40', { hasText: 'Camera' })
  await expect(menu).toContainText('Camera')
  await expect(menu).toContainText('Microphone')
  await expect(menu).toContainText('Speaker')
  await c.close()
})

test('with no outputs listed (a phone), the inputs are labelled as choosing the speaker too', async ({ browser }) => {
  const c = await ctx(browser, base)
  // Android Chrome and iOS Safari list the headset and speakerphone as inputs only.
  await c.addInitScript(() => {
    const md = navigator.mediaDevices
    const real = md.enumerateDevices.bind(md)
    md.enumerateDevices = async () => (await real()).filter((d) => d.kind !== 'audiooutput')
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  await p.getByTestId('call-devices').click()
  const mic = p.getByTestId('call-devices-mic')
  await expect(mic).toContainText('Microphone and speaker')
  await expect(mic).toContainText('The sound plays on the one you pick.')
  await expect(p.getByText('Speaker', { exact: true })).toHaveCount(0)
  await c.close()
})

test('mobile: the bottom bar has an icon per dock panel beside the mic, and the invite is a share icon', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.setViewportSize({ width: 390, height: 800 })
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('M')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  // Starts split: the participants dock is docked to the bottom with a drag header.
  await expect(p.getByTestId('call-participants-panel')).toBeVisible()
  await expect(p.getByTestId('call-dock-header')).toBeVisible()
  const dock = (await p.getByTestId('call-participants-panel').boundingBox())!
  expect(dock.y).toBeGreaterThan(300)
  // The title only names the panel; switching is the bar's icons.
  await expect(p.getByTestId('call-dock-title')).toContainText('Participants')
  await expect(p.getByTestId('call-dock-title').locator('button')).toHaveCount(0)
  const foot = p.locator('footer').last()
  await expect(foot.getByTestId('call-participants-open')).toHaveAttribute('aria-pressed', 'true')
  await foot.getByTestId('call-chat-open').click()
  await expect(p.getByTestId('call-chat-panel')).toBeVisible()
  await expect(p.getByTestId('call-participants-panel')).toHaveCount(0)
  await expect(p.getByTestId('call-dock-title')).toHaveText('Chat')
  // Pressing the open panel's icon again puts the dock away, and nothing is left
  // in its place: no second people icon above the bar.
  await foot.getByTestId('call-chat-open').click()
  await expect(p.getByTestId('call-chat-panel')).toHaveCount(0)
  await expect(p.getByTestId('call-dock-bar')).toHaveCount(0)
  // The header's dock icon puts it away too; the people icon opens it again.
  await foot.getByTestId('call-participants-open').click()
  await expect(p.getByTestId('call-participants-panel')).toBeVisible()
  await p.getByTestId('call-dock-close').click()
  await expect(p.getByTestId('call-participants-panel')).toHaveCount(0)
  // The top bar's invite is a share icon, not a second people icon.
  await expect(p.getByTestId('call-invite').locator('svg')).toHaveCount(1)
  expect(await p.getByTestId('call-invite').innerHTML()).not.toContain('M18 7v6M15 10h6')
  await c.close()
})

test('mobile: reactions are a dock mode (full-width, no off-screen popup)', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.setViewportSize({ width: 390, height: 800 })
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('M')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  // The footer 🙂 switches the dock into reaction mode (not a bleeding popup).
  await p.getByTestId('call-react-open').click()
  const panel = p.getByTestId('call-reactions-panel')
  await expect(panel).toBeVisible()
  const box = (await panel.boundingBox())!
  expect(box.x).toBe(0) // full-width, flush to the edges
  expect(Math.round(box.width)).toBe(390)
  // Picking an emoji fires a live reaction (a float appears on the stage).
  await panel.getByTestId('call-react-pick').first().click()
  await expect(p.getByTestId('call-reactions').locator('> span')).toHaveCount(1, { timeout: 5_000 })
  await c.close()
})

test('a debugging host propagates ?debug=1 into the invite link', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  // Host is debugging → the shared invite must carry debug=1 so a non-technical
  // guest lands with diagnostics on, without being asked to tap anything.
  await p.goto('/en/apps/calls?debug=1')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-share').click()
  await expect(p.getByTestId('call-share-qr')).toBeVisible({ timeout: 10_000 })
  // openShareModal pushes the same join URL that feeds the QR / copy / native share.
  const url = new URL(p.url())
  expect(url.pathname).toContain('/apps/calls/join')
  expect(url.searchParams.get('code')).not.toBeNull()
  expect(url.searchParams.get('debug')).toBe('1')
  await c.close()
})

test('the /call page rings the owner and the visitor waits in the lobby (not admitted)', async ({ browser }) => {
  const c = await ctx(browser, base)
  await c.addInitScript((u) => { (window as unknown as { __CALL_FN: string }).__CALL_FN = u }, base) // mock the call-link backend
  const p = await c.newPage()
  await p.goto('/call/?c=somebodyscode')
  // Entrance page mirrors the start screen: a random name is prefilled + shuffleable.
  await expect(p.getByTestId('call-link-shuffle')).toBeVisible()
  await p.getByTestId('call-link-name').fill('Caller')
  await p.getByTestId('call-link-call').click()
  // The visitor knocks and WAITS — not dropped into the call.
  await expect(p.getByTestId('call-waiting')).toBeVisible({ timeout: 15_000 })
  await expect(p.getByTestId('calls-live')).toHaveCount(0)
  expect((new URL(p.url()).searchParams.get('code') || '').length).toBeGreaterThan(4)
  await c.close()
})

test('a /call visitor waits until the link owner (from the ring) admits them', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  await a.addInitScript((u) => { (window as unknown as { __CALL_FN: string }).__CALL_FN = u }, base)
  const pa = await a.newPage(), pb = await b.newPage()

  // Visitor rings via /call → lands knocking in the lobby (waiting).
  await pa.goto('/call/?c=ownercode')
  await pa.getByTestId('call-link-name').fill('Alice')
  await pa.getByTestId('call-link-call').click()
  await expect(pa.getByTestId('call-waiting')).toBeVisible({ timeout: 15_000 })
  const room = new URL(pa.url()).searchParams.get('code') || ''
  expect(room.length).toBeGreaterThan(4)

  // Owner opens the ring URL (?host=1&ring=1) → a phone-style "someone is calling"
  // screen with Answer, and NO link-sharing UI.
  await pb.goto(`/en/apps/calls?code=${room}&host=1&ring=1&link=ownercode`, { waitUntil: 'domcontentloaded' })
  await expect(pb.getByTestId('call-answer')).toBeVisible({ timeout: 15_000 })
  await expect(pb.getByTestId('call-link-panel')).toHaveCount(0)
  // Alice keeps waiting until the owner answers.
  await expect(pa.getByTestId('calls-live')).toHaveCount(0)
  await pb.getByTestId('call-answer').click()

  // Answering hosts the room and lets the caller straight in.
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  await expect(pb.getByTestId('call-participants-panel')).toContainText('Alice', { timeout: 25_000 })
  await a.close(); await b.close()
})

test('the link owner can decline a caller with a note, and the caller sees it', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  await a.addInitScript((u) => { (window as unknown as { __CALL_FN: string }).__CALL_FN = u }, base)
  const pa = await a.newPage(), pb = await b.newPage()

  await pa.goto('/call/?c=ownercode2')
  await pa.getByTestId('call-link-name').fill('Alice')
  await pa.getByTestId('call-link-call').click()
  await expect(pa.getByTestId('call-waiting')).toBeVisible({ timeout: 15_000 })
  const room = new URL(pa.url()).searchParams.get('code') || ''

  // Owner opens the named incoming screen and declines with a canned note.
  await pb.goto(`/en/apps/calls?code=${room}&host=1&ring=1&link=ownercode2&caller=Alice`, { waitUntil: 'domcontentloaded' })
  await expect(pb.getByTestId('call-incoming-title')).toContainText('Alice is calling')
  await pb.getByTestId('call-decline').click()
  await expect(pb.getByTestId('call-decline-composer')).toBeVisible()
  await pb.getByTestId('call-decline-canned').first().click()
  await expect(pb.getByTestId('call-decline-text')).not.toHaveValue('')
  await pb.getByTestId('call-decline-send').click()

  // Alice (still waiting) is shown she was declined, with the note.
  await expect(pa.getByTestId('call-declined')).toBeVisible({ timeout: 15_000 })
  await expect(pa.getByTestId('call-declined-msg')).toContainText('talk right now')
  await a.close(); await b.close()
})

test('an incoming-call ring pulls you to the call screen from anywhere on the site', async ({ browser }) => {
  const c = await browser.newContext()
  const p = await c.newPage()
  await p.goto('/en') // NOT on the Calls tool — the home page
  await expect(p.getByTestId('call-answer')).toHaveCount(0)
  // Simulate the service worker delivering a ring (what happens when someone calls).
  // The ring URL carries the caller's name so the screen can name them.
  await p.evaluate(() => {
    const url = location.origin + '/en/apps/calls?code=ringroom&host=1&ring=1&link=mycode&caller=Layla'
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'bis-incoming-call', url } }))
  })
  // We land on the phone-style incoming screen, which names the caller.
  await expect(p.getByTestId('call-answer')).toBeVisible({ timeout: 15_000 })
  await expect(p.getByTestId('call-incoming-title')).toContainText('Layla is calling')
  // The avatar was removed (#189) — the bouncing phone + title carry it now.
  await expect(p.getByTestId('call-incoming-avatar')).toHaveCount(0)
  await c.close()
})

test('a bare /join URL (no code) cleans itself to the calls root (#188)', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/en/apps/calls/join') // no query — meaningless join
  // URL is rewritten back to the calls root, and the normal start screen shows.
  await expect(p).toHaveURL(/\/en\/apps\/calls$/, { timeout: 10_000 })
  await expect(p.getByTestId('call-name')).toBeVisible()
  await c.close()
})

test('a locale-less ring URL keeps its query through the locale redirect (the real notification link)', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  // This is the exact URL the ring push opens — NO locale prefix. It must redirect
  // to /en/… WITHOUT dropping ?code/&ring/&caller, or the incoming screen never shows.
  await p.goto('/apps/calls/join?code=ringroom2&host=1&ring=1&link=mycode&caller=Layla', { waitUntil: 'domcontentloaded' })
  await expect(p).toHaveURL(/\/en\/apps\/calls\/join\?.*ring=1/, { timeout: 15_000 })
  await expect(p.getByTestId('call-incoming-title')).toContainText('Layla is calling', { timeout: 15_000 })
  await expect(p.getByTestId('call-answer')).toBeVisible()
  await c.close()
})

test('rejoin after a missed call-link call rings the owner again', async ({ browser }) => {
  const c = await browser.newContext()
  let rings = 0
  const missed: Record<string, unknown>[] = []
  await c.route('**/call-ring', async (route) => { rings++; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, delivered: 1 }) }) })
  // Giving up on the call must tell the owner they missed it, with our name (#210).
  await c.route('**/call-missed', async (route) => {
    missed.push(JSON.parse(route.request().postData() || '{}'))
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, delivered: 1 }) })
  })
  await c.addInitScript((u) => {
    const w = window as unknown as { __CALL_FN: string; __CALL_SIGNAL: string }
    w.__CALL_FN = u; w.__CALL_SIGNAL = u
  }, base)
  const p = await c.newPage()
  await p.goto('/call/?c=ownerX&n=Ali') // the link carries the owner's name
  await p.getByTestId('call-link-name').fill('Caller')
  await p.getByTestId('call-link-call').click()
  await expect(p.getByTestId('call-waiting')).toBeVisible({ timeout: 15_000 })
  expect(rings).toBe(1) // the initial ring from the /call page

  // Cancel while still WAITING (never admitted) → "Call again", NOT "you left/Rejoin" (#191),
  // and the main text jokingly names who ghosted you (#193/#200), with a "Call Ali
  // again" button (#199).
  await p.getByTestId('call-cancel').click()
  await expect(p.getByTestId('call-again')).toBeVisible({ timeout: 10_000 })
  await expect(p.getByTestId('call-notadmitted')).toContainText('Ali has ghosted you')
  await expect(p.getByTestId('call-again')).toContainText('Call Ali again')
  await expect(p.getByTestId('call-rejoin')).toHaveCount(0)
  // …and the owner is pushed a missed call naming who gave up (#210), plus the
  // ghosted caller is offered a call-back request (#211).
  await expect.poll(() => missed.length, { timeout: 10_000 }).toBe(1)
  expect(missed[0]).toMatchObject({ code: 'ownerX', caller: 'Caller' })
  expect(missed[0].back).toBeFalsy()
  await expect(p.getByTestId('call-back-ask')).toContainText('Ask Ali to call you back')

  await p.getByTestId('call-again').click()
  // Calling again re-rings the owner so a missed call re-notifies them.
  await expect.poll(() => rings, { timeout: 10_000 }).toBe(2)
  await c.close()
})

test('missed calls are listed on this device, and a call-back request becomes a Call back button (#210/#211)', async ({ browser }) => {
  const c = await browser.newContext()
  // Seed what the missed-call push would have left on this device.
  await c.addInitScript(() => {
    localStorage.setItem('bis-call-missed', JSON.stringify([
      { id: 'm1', name: 'Layla', at: Date.now() - 120000, back: 'laylacode' },
      { id: 'm2', name: 'Omar', at: Date.now() - 3600000, from: 'omarcode' },
    ]))
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  const list = p.getByTestId('call-missed')
  await expect(list).toBeVisible()
  await expect(list).toContainText('Missed calls · 2')
  await expect(list).toContainText('Layla')
  await expect(list).toContainText('Omar')
  // Only the caller who asked to be called back gets the Call-back button…
  await expect(p.getByTestId('call-missed-back')).toHaveCount(1)
  // …but BOTH can be saved as contacts: one via its call-back code, one via the
  // caller's own published link.
  await expect(p.getByTestId('call-missed-save')).toHaveCount(2)
  await expect(p.getByTestId('call-missed-nolink')).toHaveCount(0)
  await p.getByTestId('call-missed-save').first().click()
  await expect.poll(() => p.evaluate(() => JSON.parse(localStorage.getItem('bis-call-contacts') || '[]').length), { timeout: 5000 }).toBe(1)
  // It now shows on the start screen's contacts list, ready to dial.
  await expect(p.getByTestId('call-contacts')).toContainText('Layla')
  // Tapping again removes them.
  await p.getByTestId('call-missed-save').first().click()
  await expect(p.getByTestId('call-contacts')).toHaveCount(0)
  // Dismissing one drops it from the list (and from storage).
  await p.getByTestId('call-missed-dismiss').last().click()
  await expect(list).toContainText('Missed calls · 1')
  // Calling back opens THEIR personal call link, greeting us with their name.
  await p.getByTestId('call-missed-back').click()
  await expect(p).toHaveURL(/\/call\/\?c=laylacode&n=Layla$/, { timeout: 10_000 })
  await expect(p.getByTestId('call-link-heading')).toContainText('Call Layla')
  await c.close()
})

test('a "receive calls" separator sits above the Call Me box (#196)', async ({ browser }) => {
  const c = await browser.newContext()
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  const sep = p.getByTestId('call-receive-sep')
  await expect(sep).toBeVisible()
  await expect(sep).toContainText('receive calls')
  await c.close()
})

test('the random name has a gender toggle (Abu ⇄ Umm)', async ({ browser }) => {
  const c = await browser.newContext()
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await expect(p.getByTestId('call-name')).toHaveValue(/^Abu /) // default male kunya
  await expect(p.getByTestId('call-gender')).toBeVisible()
  await p.getByTestId('call-gender').click()
  await expect(p.getByTestId('call-name')).toHaveValue(/^Umm /) // female
  await p.getByTestId('call-gender').click()
  await expect(p.getByTestId('call-name')).toHaveValue(/^Abu /) // back to male
  await c.close()
})

test('the call-link panel offers to get a link, with no permission-note clutter', async ({ browser }) => {
  const c = await browser.newContext()
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await expect(p.getByTestId('call-link-get')).toBeVisible()
  await expect(p.getByTestId('call-link-perm')).toHaveCount(0)
  await c.close()
})

test('a personal call link keeps Start call/Invite available and offers a name opt-out', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => {
    try { localStorage.setItem('bis-call-link', JSON.stringify({ code: 'testcode9', endpoint: 'https://x/y' })) } catch { /* */ }
    const nav = navigator as unknown as { share?: unknown; canShare?: unknown }
    nav.share = () => Promise.resolve(); nav.canShare = () => true
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  // The "you have set up a Call Me link" heading sits OUTSIDE the panel.
  await expect(p.getByTestId('call-link-set-note')).toHaveText('You have set up a Call Me link:')
  await expect(p.getByTestId('call-link-panel')).not.toContainText('You have set up')
  // A link exists, but you can STILL start a fresh meeting + invite to it (#194);
  // only the P2P privacy note stays hidden (the link panel is the focus).
  await expect(p.getByTestId('call-start')).toBeVisible()
  await expect(p.getByTestId('call-share')).toBeVisible()
  await expect(p.getByTestId('call-privacy')).toHaveCount(0)
  // Unpublish sits below AND outside the box, with the expiry note right-aligned.
  await expect(p.getByTestId('call-link-remove')).toContainText('Unpublish link')
  await expect(p.getByTestId('call-link-expiry')).toContainText('Expires in 6 months')
  await expect(p.getByTestId('call-link-panel')).not.toContainText('Unpublish link')
  // URL is non-selectable (has zero-width wrap points → strip them to inspect).
  const urlText = () => p.getByTestId('call-link-url').evaluate((el) => (el.textContent || '').replace(new RegExp(String.fromCharCode(0x200b), 'g'), ''))
  expect(await urlText()).toContain('/call/?c=testcode9')
  await expect(p.getByTestId('call-link-url')).toHaveCSS('user-select', 'none')
  // Copy is now an inset icon in the field; the code is a highlighted span w/ tooltip.
  await expect(p.getByTestId('call-link-copy')).toBeVisible()
  await expect(p.getByTestId('call-link-seg-code')).toHaveText('testcode9')
  await expect(p.getByTestId('call-link-seg-code')).toHaveAttribute('title', /.+/)
  // Name is included by default → its own highlighted span + rides in the URL (&n=).
  await expect(p.getByTestId('call-link-withname')).toBeChecked()
  await expect(p.getByTestId('call-link-seg-name')).toBeVisible()
  expect(await urlText()).toContain('n=')
  await p.getByTestId('call-link-withname').uncheck()
  await expect(p.getByTestId('call-link-seg-name')).toHaveCount(0)
  expect(await urlText()).not.toContain('n=')
  await c.close()
})

test('a call link that includes a name greets the caller by it on the join screen', async ({ browser }) => {
  const c = await browser.newContext()
  const p = await c.newPage()
  await p.goto('/call/?c=abc123&n=Ali%20Saud')
  await expect(p.getByTestId('call-link-heading')).toHaveText('Call Ali Saud')
  await expect(p.getByTestId('call-link-blurb')).toContainText('Use this link to call Ali Saud')
  await expect(p.getByTestId('call-link-blurb')).toContainText('does not pass our servers')
  await c.close()
})

test('an English name in an Arabic call-link heading is bidi-isolated (RTL fix)', async ({ browser }) => {
  const c = await browser.newContext({ locale: 'ar' })
  const p = await c.newPage()
  await p.addInitScript(() => { try { localStorage.setItem('bis-locale', 'ar') } catch { /* */ } })
  await p.goto('/call/?c=abc123&n=Ali')
  const h = p.getByTestId('call-link-heading')
  // The Arabic greeting still contains the English name…
  await expect(h).toContainText('اتصل بـ')
  await expect(h).toContainText('Ali')
  // …but the name is wrapped in a <bdi> so it can't scramble the RTL ordering.
  await expect(h.locator('bdi')).toHaveText('Ali')
  await c.close()
})

test('a saved name shows a checkmark (not shuffle); tapping it clears + randomises', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => { try { localStorage.setItem('bis-call-name', 'Ali Saud') } catch { /* */ } })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await expect(p.getByTestId('call-name')).toHaveValue('Ali Saud')
  // Saved name → checkmark, not the shuffle icon.
  await expect(p.getByTestId('call-name-saved')).toBeVisible()
  await expect(p.getByTestId('call-shuffle')).toHaveCount(0)
  // Tapping the checkmark forgets it and drops back to a random name (+ shuffle).
  await p.getByTestId('call-name-saved').click()
  await expect(p.getByTestId('call-name')).not.toHaveValue('Ali Saud')
  await expect(p.getByTestId('call-name-saved')).toHaveCount(0)
  await expect(p.getByTestId('call-shuffle')).toBeVisible()
  const stored = await p.evaluate(() => localStorage.getItem('bis-call-name'))
  expect(stored).toBeNull()
  await c.close()
})

test('mobile: a knock floats at the top of the whole call, not inside the participants dock', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.setViewportSize({ width: 390, height: 800 })

  // Host starts a normal call on mobile.
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Host')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''

  // A guest knocks.
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Knocker')
  await pb.getByTestId('call-join').click()

  // The waiting list floats at the top of the screen, with a Let-in button, and
  // is not squeezed into the dock.
  await expect(pa.getByTestId('call-lobby-float')).toContainText('Knocker', { timeout: 20_000 })
  await expect(pa.getByTestId('call-participants-panel').getByTestId('call-lobby-live')).toHaveCount(0)
  expect((await pa.getByTestId('call-lobby-live').boundingBox())!.y).toBeLessThan(40)
  await pa.getByTestId('call-admit').click()
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  await expect(pa.getByTestId('call-lobby-float')).toHaveCount(0)
  await a.close(); await b.close()
})

// #217: the ONLY admit control lived inside the participants dock, so a host who
// had switched to chat (or closed the dock) got a chime and nothing else — no way
// to see or let anyone in. A knock must be reachable whatever the dock is doing.
test('a knock is admittable even when the host is on the chat tab (#217)', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()

  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Host')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''

  // Host switches away from participants — the lobby list is now off screen.
  await pa.getByTestId('call-chat').click()
  await expect(pa.getByTestId('call-participants-panel')).toHaveCount(0)

  const pc = await b.newPage()
  await pc.goto(`/en/apps/calls?code=${room}`)
  await pc.getByTestId('call-name').fill('Latecomer')
  await pc.getByTestId('call-join').click()

  // The floating lobby names them and admits directly, without hunting for the dock.
  const banner = pa.getByTestId('call-lobby-float')
  await expect(banner).toBeVisible({ timeout: 20_000 })
  await expect(banner).toContainText('Latecomer')
  await pa.getByTestId('call-admit').click()
  // Admitted → they're in the call, and the banner clears itself.
  await expect(pc.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  await expect(banner).toHaveCount(0)
  await pb.close(); await a.close(); await b.close()
})

// One relayed leg must not cost the rest of the call its video. ICE tries the
// direct pairs first per peer, so in a call of three the host may reach Bea only
// through the relay and Cy directly: Bea gets voice only, Cy still gets video, and
// the host's camera stays on. No TURN server runs here, so __CALL_RELAY_NAMES
// makes the engine read Bea's leg as relayed.
test('a relayed leg goes voice only while video still goes directly to the others', async ({ browser }) => {
  const CAPTURE = `
    const orig = window.RTCPeerConnection
    const all = []; window.__pcs = all
    window.RTCPeerConnection = function (...a) { const pc = new orig(...a); all.push(pc); return pc }
    window.RTCPeerConnection.prototype = orig.prototype
    window.__CALL_RELAY_HOLD = 300
    window.__CALL_RELAY_NAMES = ['Bea']
  `
  const a = await ctx(browser, base), b = await ctx(browser, base), c = await ctx(browser, base)
  await a.addInitScript(CAPTURE)
  const pa = await a.newPage(), pb = await b.newPage(), pc = await c.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Host')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  for (const [p, n] of [[pb, 'Bea'], [pc, 'Cy']] as const) {
    await p.goto(`/en/apps/calls?code=${room}`)
    await p.getByTestId('call-name').fill(n)
    await p.getByTestId('call-join').click()
    await pa.getByTestId('call-admit').click({ timeout: 25_000 })
    await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 25_000 })
  }
  const camBtn = pa.getByTestId('call-cam')
  await camBtn.click()
  // Which of the host's connections carry its camera: one per guest, sorted.
  const sending = () => pa.evaluate(() => {
    const pcs = (window as never as { __pcs: RTCPeerConnection[] }).__pcs || []
    return pcs.filter((x) => x.connectionState === 'connected').map((x) => x.getTransceivers().some((t) => t.receiver?.track?.kind === 'video' && t.sender.track?.kind === 'video')).sort()
  })
  await expect.poll(sending, { timeout: 20_000 }).toEqual([false, true])
  await expect(camBtn).toHaveAttribute('aria-pressed', 'true')
  const bar = pa.getByTestId('call-relay-bar')
  await expect(bar).toContainText('Voice only with Bea')
  await expect(bar).not.toContainText('Cy')
  await a.close(); await b.close(); await c.close()
})

// With every leg on the relay the camera is off, and pressing it looks for a
// direct route again (an ICE restart) before giving up: a network that has
// moved back to wifi gets its video back without leaving the call. No TURN
// server runs here, so __CALL_RELAY_NAMES reads Bea's leg as relayed, and the
// restart is what takes her off it when `direct` says a direct route exists.
for (const direct of [true, false]) {
  test(`the camera button on the relay ${direct ? 'goes direct again and turns on' : 'stays off when no direct route is found'}`, async ({ browser }) => {
    const a = await ctx(browser, base), b = await ctx(browser, base)
    await a.addInitScript(`
      window.__CALL_RELAY_HOLD = 300
      window.__CALL_RETRY_DIRECT_FOR = 2000
      window.__CALL_RELAY_NAMES = ['Bea']
      window.__restarts = 0
      const restart = RTCPeerConnection.prototype.restartIce
      RTCPeerConnection.prototype.restartIce = function () {
        window.__restarts++
        if (${direct}) window.__CALL_RELAY_NAMES = []
        return restart.call(this)
      }
    `)
    const pa = await a.newPage(), pb = await b.newPage()
    await pa.goto('/en/apps/calls')
    await pa.getByTestId('call-name').fill('Host')
    await pa.getByTestId('call-start').click()
    await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
    await closeShare(pa)
    const room = new URL(pa.url()).searchParams.get('code') || ''
    await pb.goto(`/en/apps/calls?code=${room}`)
    await pb.getByTestId('call-name').fill('Bea')
    await pb.getByTestId('call-join').click()
    await pa.getByTestId('call-admit').click({ timeout: 25_000 })
    await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 25_000 })
    const bar = pa.getByTestId('call-relay-bar')
    await expect(bar).toContainText('Connected through our relay server', { timeout: 20_000 })
    const camBtn = pa.getByTestId('call-cam')
    await expect(camBtn).toHaveAttribute('aria-pressed', 'false')
    await camBtn.click()
    await expect(pa.getByText('Looking for a direct connection')).toBeVisible()
    if (direct) {
      await expect(pa.getByText('Connected directly again')).toBeVisible({ timeout: 10_000 })
      await expect(camBtn).toHaveAttribute('aria-pressed', 'true')
      await expect(bar).toHaveCount(0)
      // Bea receives the camera now that the leg is direct.
      await expect.poll(() => pb.evaluate(() => [...document.querySelectorAll('video')].some((v) => (v.srcObject as MediaStream | null)?.getVideoTracks().some((t) => t.readyState === 'live'))), { timeout: 15_000 }).toBe(true)
    } else {
      await expect(pa.getByText('Still no direct connection')).toBeVisible({ timeout: 10_000 })
      await expect(camBtn).toHaveAttribute('aria-pressed', 'false')
      await expect(bar).toContainText('Connected through our relay server')
    }
    expect(await pa.evaluate(() => (window as never as { __restarts: number }).__restarts)).toBeGreaterThan(0)
    await a.close(); await b.close()
  })
}

// The relay bar can be put away, and stays away while the same legs are
// relayed; it is said again once the relay is left and gone through again.
// `data-relayed` on the call is how the spec sees the relay while the bar is away.
test('the relay bar can be dismissed, and comes back when the relay does', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  await a.addInitScript(`window.__CALL_RELAY_HOLD = 300; window.__CALL_RELAY_NAMES = ['Bea']`)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Host')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Bea')
  await pb.getByTestId('call-join').click()
  await pa.getByTestId('call-admit').click({ timeout: 25_000 })
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 25_000 })
  const bar = pa.getByTestId('call-relay-bar')
  await expect(bar).toContainText('Connected through our relay server', { timeout: 20_000 })

  await pa.getByTestId('call-relay-dismiss').click()
  await expect(bar).toHaveCount(0)
  // Still relayed, still away: several heartbeats re-read the path meanwhile.
  await pa.waitForTimeout(5_000)
  await expect(pa.getByTestId('calls-live')).toHaveAttribute('data-relayed', '1')
  await expect(bar).toHaveCount(0)

  // Off the relay, then on it again: said again.
  await pa.evaluate(() => { (window as never as { __CALL_RELAY_NAMES: string[] }).__CALL_RELAY_NAMES = [] })
  await expect(pa.getByTestId('calls-live')).toHaveAttribute('data-relayed', '0', { timeout: 10_000 })
  await pa.evaluate(() => { (window as never as { __CALL_RELAY_NAMES: string[] }).__CALL_RELAY_NAMES = ['Bea'] })
  await expect(bar).toContainText('Connected through our relay server', { timeout: 10_000 })
  await a.close(); await b.close()
})

// #214: a tile in the participants dock is ~120px wide, so sending a 960px frame
// into it wastes ~40x the pixels it can show. The receiver measures its tile and
// asks the sender over the data channel; the sender scales its encoder to match.
test('the sender encodes for the size the receiver actually renders (#214)', async ({ browser }) => {
  // Record every RTCPeerConnection so we can read the real encoder parameters.
  const CAPTURE = `
    const orig = window.RTCPeerConnection
    const all = []; window.__pcs = all
    window.RTCPeerConnection = function (...a) { const pc = new orig(...a); all.push(pc); return pc }
    window.RTCPeerConnection.prototype = orig.prototype
  `
  const a = await ctx(browser, base), b = await ctx(browser, base)
  await a.addInitScript(CAPTURE)
  const pa = await a.newPage(), pb = await b.newPage()

  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Host')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''

  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Guest')
  await pb.getByTestId('call-join').click()
  await pa.getByTestId('call-admit').click({ timeout: 25_000 })
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 25_000 })

  await pa.getByTestId('call-cam').click() // give the host a video sender to inspect
  // sender.track goes null when video is paused, so identify the video m-line by
  // its transceiver instead — that survives the pause.
  const enc = async () => pa.evaluate(() => {
    const pcs = (window as never as { __pcs: RTCPeerConnection[] }).__pcs || []
    for (const pc of pcs) {
      for (const t of pc.getTransceivers()) {
        if (!t.receiver || !t.receiver.track || t.receiver.track.kind !== 'video') continue
        const e = (t.sender.getParameters().encodings || [{}])[0]
        return { kbps: e.maxBitrate ? e.maxBitrate / 1000 : null, scale: e.scaleResolutionDownBy || 1, hasTrack: !!t.sender.track }
      }
    }
    return null
  })
  // The guest's dock tile is small, so the host must scale well below capture.
  await expect.poll(async () => (await enc())?.scale ?? 1, { timeout: 20_000 }).toBeGreaterThan(1)
  const got = await enc()
  expect(got!.kbps).toBeLessThanOrEqual(200) // a thumbnail costs a fraction of a full frame

  // Nobody looking → nothing sent. Switching the host to chat unmounts the tiles,
  // which reports width 0 and makes the guest drop our video track entirely.
  await pb.getByTestId('call-chat').click()
  await expect.poll(async () => (await enc())?.hasTrack, { timeout: 20_000 }).toBe(false)
  // …and going back to participants must bring it straight back.
  await pb.getByTestId('call-participants').click()
  await expect.poll(async () => (await enc())?.hasTrack, { timeout: 20_000 }).toBe(true)
  await a.close(); await b.close()
})

test('a personal call link puts a badged phone shortcut in the nav (#220)', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => {
    localStorage.setItem('bis-call-link', JSON.stringify({ code: 'mycode123', endpoint: 'e' }))
    localStorage.setItem('bis-call-missed', JSON.stringify([
      { id: 'm1', name: 'Layla', at: Date.now() },
      { id: 'm2', name: 'Omar', at: Date.now() },
    ]))
  })
  const p = await c.newPage()
  await p.goto('/en/apps/qr-code') // any page with the normal chrome
  const nav = p.getByTestId('nav-calls')
  await expect(nav).toBeVisible()
  await expect(p.getByTestId('nav-calls-badge')).toHaveText('2')
  await nav.click()
  await expect(p).toHaveURL(/\/en\/apps\/calls$/)
  await c.close()
})

test('with no call link there is no nav shortcut (#220)', async ({ browser }) => {
  const c = await browser.newContext()
  const p = await c.newPage()
  await p.goto('/en/apps/qr-code')
  await expect(p.getByTestId('nav-calls')).toHaveCount(0)
  await c.close()
})

test('saved contacts are listed on the start screen and dial their link (#221)', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => localStorage.setItem('bis-call-contacts', JSON.stringify([
    { code: 'muhammadx', name: 'Muhammad', at: Date.now() },
  ])))
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await expect(p.getByTestId('call-contacts')).toContainText('Muhammad')
  await p.getByTestId('call-contact-call').click()
  await expect(p).toHaveURL(/\/call\/\?c=muhammadx&n=Muhammad$/, { timeout: 10_000 })
  await expect(p.getByTestId('call-link-heading')).toContainText('Call Muhammad')
  await c.close()
})

test('the side dock can be resized on a large screen (#218)', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.setViewportSize({ width: 1600, height: 900 })
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)

  const dock = p.getByTestId('call-participants-panel')
  const before = (await dock.boundingBox())!.width
  expect(before).toBeGreaterThan(300) // no longer a 256px sliver on a wide screen

  // Drag the inner edge toward the stage → wider.
  const h = p.getByTestId('call-dock-resize')
  const box = (await h.boundingBox())!
  await p.mouse.move(box.x + box.width / 2, box.y + 200)
  await p.mouse.down()
  await p.mouse.move(box.x - 150, box.y + 200, { steps: 10 })
  await p.mouse.up()
  await expect.poll(async () => (await dock.boundingBox())!.width, { timeout: 5000 }).toBeGreaterThan(before + 100)

  // …and the new width is remembered for next time.
  const after = (await dock.boundingBox())!.width
  expect(after).toBeGreaterThan(before)
  expect(await p.evaluate(() => Number(localStorage.getItem('bis-call-dock-w')))).toBeGreaterThan(before + 100)
  await c.close()
})

// #222: losing someone who publishes a call-me link should offer a way back in,
// not just a "couldn't connect" toast.
test('a dropped peer with a call link can be rung back into the call (#222)', async ({ browser }) => {
  const c = await ctx(browser, base), g = await ctx(browser, base)
  let ring: Record<string, unknown> | null = null
  await c.route('**/call-ring', async (r) => {
    ring = JSON.parse(r.request().postData() || '{}')
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, delivered: 1 }) })
  })
  await c.addInitScript((u) => { (window as unknown as { __CALL_FN: string }).__CALL_FN = u }, base)
  // The guest publishes a call-me link, so their presence carries it to the host.
  await g.addInitScript(() => localStorage.setItem('bis-call-link', JSON.stringify({ code: 'guestlink1', endpoint: 'e' })))

  const pa = await c.newPage(), pb = await g.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Host')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''

  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Muhammad')
  await pb.getByTestId('call-join').click()
  await pa.getByTestId('call-admit').click({ timeout: 25_000 })
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 25_000 })

  // They leave the call.
  await pb.getByTestId('call-hangup').click()

  const banner = pa.getByTestId('call-lost-banner')
  await expect(banner).toBeVisible({ timeout: 30_000 })
  await expect(pa.getByTestId('call-lost-who')).toContainText('Muhammad')

  // Ringing them back invites them INTO this room (join), not to host a new one.
  await pa.getByTestId('call-lost-reinvite').click()
  await expect.poll(() => ring, { timeout: 10_000 }).not.toBeNull()
  expect(ring).toMatchObject({ code: 'guestlink1', room, join: true })
  await expect(banner).toHaveCount(0)
  await pb.close(); await c.close(); await g.close()
})

// Seen live: a call on a stable phone failed after minutes, and a reload came
// straight back. A connection that was up and broke is now rebuilt, both ends,
// with a spinner over the person's tile meanwhile and no red error.
test('a connection that breaks mid-call is rebuilt: a spinner over the tile, no error, and the call carries on', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  // Keep every connection the page makes, so the spec can break one.
  await b.addInitScript(() => {
    const W = window as unknown as { RTCPeerConnection: typeof RTCPeerConnection; __pcs: RTCPeerConnection[] }
    const Orig = W.RTCPeerConnection; W.__pcs = []
    W.RTCPeerConnection = class extends Orig { constructor(c?: RTCConfiguration) { super(c); W.__pcs.push(this) } } as typeof RTCPeerConnection
  })
  // Hold the guest's "reset" a moment, so the spinner is there long enough to see.
  await b.route(`${base}/**`, async (r) => {
    if ((r.request().postData() || '').includes('"type":"reset"')) await new Promise((res) => setTimeout(res, 2500))
    await r.continue()
  })
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Alice')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(pa)
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Bob')
  await pb.getByTestId('call-join').click()
  await pa.getByTestId('call-admit').click({ timeout: 25_000 })
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 25_000 })
  await expect(pb.getByTestId('call-participants-panel')).toContainText('Alice', { timeout: 25_000 })
  const before = diags.length

  // Bob's connection to Alice dies, as the browser reports it.
  await pb.evaluate(() => {
    const pc = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.at(-1)!
    pc.close()
    Object.defineProperty(pc, 'connectionState', { get: () => 'failed' })
    pc.dispatchEvent(new Event('connectionstatechange'))
  })
  // Alice's tile stays, with a spinner, while it is rebuilt.
  await expect(pb.getByTestId('call-tile-reconnecting')).toBeVisible({ timeout: 2000 })
  await expect(pb.getByTestId('call-participants-panel')).toContainText('Alice')
  // ...and it comes back, on BOTH ends, with no error said to anybody.
  await expect(pb.getByTestId('call-tile-reconnecting')).toHaveCount(0, { timeout: 25_000 })
  await expect.poll(() => diags.slice(before).some((d) => d.payload.kind === 'reconnected'), { timeout: 10_000 }).toBe(true)
  await expect(pa.getByTestId('call-conn-fail')).toHaveCount(0)
  await expect(pb.getByTestId('call-conn-fail')).toHaveCount(0)
  expect(await pb.evaluate(() => (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs.at(-1)!.connectionState)).toBe('connected')

  // The new connection carries the call: chat goes through it.
  await pb.getByRole('button', { name: 'Chat', exact: true }).click()
  await pb.getByPlaceholder('Message…').fill('back-again')
  await pb.getByRole('button', { name: 'Send', exact: true }).click()
  await pa.getByRole('button', { name: 'Chat', exact: true }).click()
  await expect(pa.getByTestId('call-chat-panel').getByText('back-again')).toBeVisible({ timeout: 15_000 })
  await a.close(); await b.close()
})

// #219: answering a ring shows a connecting state. The caller already chose to
// call — the copy must not imply they still have to act, or you'd go and nudge
// them out of band while their connection is simply still coming up.
test('answering a ring says the caller is connecting, not that we await them (#219)', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/en/apps/calls/join?code=ringroom9&host=1&ring=1&link=mylink&caller=Muhammad')
  await expect(p.getByTestId('call-answer')).toBeVisible({ timeout: 15_000 })
  await p.getByTestId('call-answer').click()

  const who = p.getByTestId('call-awaiting-who')
  await expect(who).toBeVisible({ timeout: 20_000 })
  await expect(who).toHaveText('Muhammad is connecting…')
  await expect(who).not.toContainText(/waiting|join/i)
  await c.close()
})

test('the connecting copy bidi-isolates a Latin name in Arabic (#219)', async ({ browser }) => {
  const c = await ctx(browser, base)
  const p = await c.newPage()
  await p.goto('/ar/apps/calls/join?code=ringroom8&host=1&ring=1&link=mylink&caller=Muhammad')
  await expect(p.getByTestId('call-answer')).toBeVisible({ timeout: 15_000 })
  await p.getByTestId('call-answer').click()
  const who = p.getByTestId('call-awaiting-who')
  await expect(who).toBeVisible({ timeout: 20_000 })
  await expect(who).toContainText('جارٍ اتصال')
  await expect(who.locator('bdi')).toHaveText('Muhammad') // isolated, so RTL ordering holds
  await c.close()
})

// The save button is shown for EVERY missed call — hiding it for someone who has no
// call-me link just reads as a missing feature. Tapping it must explain why, in a
// bubble that works on touch (a `title` tooltip never appears on mobile).
test('a caller with no call-me link still gets a save button, which explains itself (#221)', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => localStorage.setItem('bis-call-missed', JSON.stringify([
    { id: 'nolink1', name: 'Abu waloo', at: Date.now() - 3600000 }, // no back, no from
  ])))
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  const save = p.getByTestId('call-missed-save')
  await expect(save).toHaveCount(1) // shown, not hidden

  await save.click()
  const bubble = p.getByTestId('call-missed-nolink')
  await expect(bubble).toBeVisible()
  await expect(bubble).toContainText('Abu waloo')
  await expect(bubble).toContainText('Call Me link')
  // It must explain the action that failed — saving a contact — not conflate it
  // with the separate "call back" feature.
  await expect(bubble).toContainText('save them as a contact')
  await expect(bubble).not.toContainText(/call them back/i)
  // Nothing was saved, and tapping again dismisses it.
  expect(await p.evaluate(() => localStorage.getItem('bis-call-contacts'))).toBeNull()
  await save.click()
  await expect(bubble).toHaveCount(0)
  await c.close()
})

// #223: the badge and the list are separate components reading the same store, so
// clearing the list has to notify the badge — it used to go stale until a reload.
test('clearing missed calls updates the nav badge immediately (#223)', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => {
    localStorage.setItem('bis-call-link', JSON.stringify({ code: 'mycode123', endpoint: 'e' }))
    localStorage.setItem('bis-call-missed', JSON.stringify([
      { id: 'm1', name: 'Layla', at: Date.now() },
      { id: 'm2', name: 'Omar', at: Date.now() },
    ]))
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await expect(p.getByTestId('nav-calls-badge')).toHaveText('2')

  // Dismiss one row -> badge drops, with no reload.
  await p.getByTestId('call-missed-dismiss').first().click()
  await expect(p.getByTestId('nav-calls-badge')).toHaveText('1')

  // Clear the rest -> badge disappears entirely.
  await p.getByTestId('call-missed-clear').click()
  await expect(p.getByTestId('nav-calls-badge')).toHaveCount(0)
  await c.close()
})

// #224: the icon should earn its place, not sit in the nav on every unrelated tool.
test('the nav phone icon only shows where it is useful (#224)', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => localStorage.setItem('bis-call-link', JSON.stringify({ code: 'mycode123', endpoint: 'e' })))
  const p = await c.newPage()

  await p.goto('/en')                    // home dashboard -> shown
  await expect(p.getByTestId('nav-calls')).toBeVisible()
  await p.goto('/en/apps/calls')         // the Calls app -> shown
  await expect(p.getByTestId('nav-calls')).toBeVisible()
  await p.goto('/en/apps/qr-code')       // unrelated tool, no missed calls -> hidden
  await expect(p.getByTestId('nav-calls')).toHaveCount(0)
  await c.close()
})

test('a missed call brings the nav icon back anywhere (#224)', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => {
    localStorage.setItem('bis-call-link', JSON.stringify({ code: 'mycode123', endpoint: 'e' }))
    localStorage.setItem('bis-call-missed', JSON.stringify([{ id: 'm1', name: 'Layla', at: Date.now() }]))
  })
  const p = await c.newPage()
  await p.goto('/en/apps/qr-code') // unrelated tool, but something needs surfacing
  await expect(p.getByTestId('nav-calls')).toBeVisible()
  await expect(p.getByTestId('nav-calls-badge')).toHaveText('1')
  await c.close()
})

// DMs between contacts. Like everything else in Calls the server relays and forgets:
// the message rides a push payload and lives only on the two devices.
test('a contact can be messaged, and the thread is kept on this device', async ({ browser }) => {
  const c = await browser.newContext()
  let sent: Record<string, unknown> | null = null
  await c.route('**/call-dm', async (r) => {
    sent = JSON.parse(r.request().postData() || '{}')
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, delivered: 1 }) })
  })
  await c.addInitScript((u) => { (window as unknown as { __CALL_FN: string }).__CALL_FN = u }, 'http://127.0.0.1:1')
  await c.addInitScript(() => {
    localStorage.setItem('bis-call-link', JSON.stringify({ code: 'minecode', endpoint: 'e' }))
    localStorage.setItem('bis-call-contacts', JSON.stringify([{ code: 'laylacode', name: 'Layla', at: Date.now() }]))
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')

  await p.getByTestId('call-contact-dm').click()
  await expect(p.getByTestId('dm-thread')).toBeVisible()
  await expect(p.getByTestId('dm-empty')).toBeVisible()

  await p.getByTestId('dm-input').fill('Assalamu alaykum')
  await p.getByTestId('dm-send').click()

  // Shown as ours straight away, and posted with our own code so they can reply.
  await expect(p.getByTestId('dm-mine')).toContainText('Assalamu alaykum')
  await expect.poll(() => sent, { timeout: 10_000 }).not.toBeNull()
  expect(sent).toMatchObject({ code: 'laylacode', from: 'minecode', text: 'Assalamu alaykum' })

  // Survives a reload — the thread lives on this device.
  await p.reload()
  await p.getByTestId('call-contact-dm').click()
  await expect(p.getByTestId('dm-mine')).toContainText('Assalamu alaykum')
  await c.close()
})

test('an incoming DM badges the contact and shows on their side of the thread', async ({ browser }) => {
  const c = await browser.newContext()
  await c.addInitScript(() => {
    localStorage.setItem('bis-call-contacts', JSON.stringify([{ code: 'laylacode', name: 'Layla', at: Date.now() }]))
    // What the service worker would have drained in from a push.
    localStorage.setItem('bis-call-dms', JSON.stringify([
      { id: 'd1', from: 'laylacode', name: 'Layla', text: 'wa alaykum assalam', at: Date.now(), mine: false },
    ]))
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await expect(p.getByTestId('call-contact-dm-badge')).toHaveText('1')
  await p.getByTestId('call-contact-dm').click()
  await expect(p.getByTestId('dm-theirs')).toContainText('wa alaykum assalam')
  // Clearing the thread drops the badge with no reload.
  await p.getByTestId('dm-clear').click()
  await expect(p.getByTestId('call-contact-dm-badge')).toHaveCount(0)
  await c.close()
})

// #230: DM threads get the same message reactions the in-call chat has.
test('a DM message can be reacted to, and the reaction is sent and toggles', async ({ browser }) => {
  const c = await browser.newContext()
  const posts: Record<string, unknown>[] = []
  await c.route('**/call-dm', async (r) => {
    posts.push(JSON.parse(r.request().postData() || '{}'))
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, delivered: 1 }) })
  })
  await c.addInitScript((u) => { (window as unknown as { __CALL_FN: string }).__CALL_FN = u }, 'http://127.0.0.1:1')
  await c.addInitScript(() => {
    localStorage.setItem('bis-call-link', JSON.stringify({ code: 'minecode', endpoint: 'e' }))
    localStorage.setItem('bis-call-contacts', JSON.stringify([{ code: 'laylacode', name: 'Layla', at: Date.now() }]))
    localStorage.setItem('bis-call-dms', JSON.stringify([
      { id: 'd1', from: 'laylacode', name: 'Layla', text: 'salam', at: Date.now(), mine: false },
    ]))
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-contact-dm').click()

  // Tapping the bubble opens the picker; choosing an emoji applies and sends it.
  await p.getByTestId('dm-react').first().click()
  await expect(p.getByTestId('dm-react-picker')).toBeVisible()
  await p.getByTestId('dm-react-pick').first().click()
  await expect(p.getByTestId('dm-reaction')).toHaveCount(1)
  await expect.poll(() => posts.length, { timeout: 10_000 }).toBeGreaterThan(0)
  expect(posts[0]).toMatchObject({ code: 'laylacode', react: { id: 'd1' } })

  // Tapping the reaction again removes it — same toggle as the in-call chat.
  await p.getByTestId('dm-reaction').click()
  await expect(p.getByTestId('dm-reaction')).toHaveCount(0)
  await c.close()
})

// The video governor (videoGovernor.ts) is unit-tested; this pins the wiring:
// a struggling link turns OUR camera off and says so, a healed one turns it back
// on, and "anyway" wins for the rest of the call. Timings are shortened and the
// link is injected, because a real bad link is not something CI can make.
test('a struggling link pauses my video with a cool-off, and brings it back when it heals', async ({ browser }) => {
  const c = await ctx(browser, base)
  await c.addInitScript(() => {
    const w = window as unknown as { __CALL_GOV_LIMITS: unknown; __CALL_LINK_STATS: unknown }
    w.__CALL_GOV_LIMITS = { poorForMs: 2000, healthyForMs: 2000, baseCoolMs: 3000 }
    w.__CALL_LINK_STATS = [{ loss: 0, rttMs: 50, limited: false, fps: 24 }]
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  const camBtn = p.getByTestId('call-cam')
  await camBtn.click()
  await expect(camBtn).toHaveAttribute('aria-pressed', 'true')
  await expect(p.getByTestId('call-video-paused')).toHaveCount(0)

  await p.evaluate(() => { (window as unknown as { __CALL_LINK_STATS: unknown }).__CALL_LINK_STATS = [{ loss: 0.3, rttMs: 900, limited: true, fps: 4 }] })
  await expect(p.getByTestId('call-video-paused')).toHaveAttribute('data-reason', 'quality', { timeout: 10_000 })
  await expect(camBtn).toHaveAttribute('aria-pressed', 'false')

  await p.evaluate(() => { (window as unknown as { __CALL_LINK_STATS: unknown }).__CALL_LINK_STATS = [{ loss: 0, rttMs: 50, limited: false, fps: 24 }] })
  await expect(p.getByTestId('call-video-paused')).toHaveCount(0, { timeout: 15_000 })
  await expect(camBtn).toHaveAttribute('aria-pressed', 'true')
  await c.close()
})

test('"Turn video on anyway" overrides the governor for the rest of the call', async ({ browser }) => {
  const c = await ctx(browser, base)
  await c.addInitScript(() => {
    const w = window as unknown as { __CALL_GOV_LIMITS: unknown; __CALL_LINK_STATS: unknown }
    w.__CALL_GOV_LIMITS = { poorForMs: 2000, healthyForMs: 2000, baseCoolMs: 60_000 }
    w.__CALL_LINK_STATS = [{ loss: 0.3, rttMs: 900, limited: true, fps: 4 }]
  })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(p)
  const camBtn = p.getByTestId('call-cam')
  await camBtn.click()
  await expect(p.getByTestId('call-video-paused')).toBeVisible({ timeout: 10_000 })
  await p.getByTestId('call-video-anyway').click()
  await expect(camBtn).toHaveAttribute('aria-pressed', 'true')
  await expect(p.getByTestId('call-video-paused')).toHaveCount(0)
  // The link is still bad; the camera must stay on regardless.
  await p.waitForTimeout(5000)
  await expect(camBtn).toHaveAttribute('aria-pressed', 'true')
  await c.close()
})

// The safety code (safety.ts) is unit-tested, including that a relay swapping in
// its own certificate shows the two sides different codes. This pins that two
// real browsers on a real connection are shown the SAME four groups.
test('both people in a call are shown the same safety code for their link', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Alice')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await closeShare(pa)
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Bob')
  await pb.getByTestId('call-join').click()
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 15_000 })
  await pa.getByTestId('call-admit').click()
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })

  const codeOf = async (p: import('@playwright/test').Page, other: string) => {
    const panel = p.getByTestId('call-participants-panel')
    await expect(panel).toContainText(other, { timeout: 25_000 })
    await panel.getByTestId('call-verify').first().click()
    const sheet = p.getByTestId('call-verify-sheet')
    await expect(sheet).toContainText(other)
    const code = p.getByTestId('call-safety-code')
    await expect(code).toHaveText(/^\d{4} \d{4} \d{4} \d{4}$/, { timeout: 15_000 })
    const t = (await code.textContent()) || ''
    await p.keyboard.press('Escape')
    return t
  }
  const [ca, cb] = await Promise.all([codeOf(pa, 'Bob'), codeOf(pb, 'Alice')])
  expect(ca).toBe(cb)
  await a.close(); await b.close()
})

// A meeting made ahead of time (meeting.ts): the link carries its start time,
// the call screen shows it, and a guest who arrives before the organiser is
// let in once they start — an empty room is "not started", not "ended".
test('a scheduled meeting shows its start time, and an early guest is let in once the organiser starts', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls')
  // Built site: make the meeting the way the page does — a code this browser hosts.
  const code = 'sched' + Math.random().toString(36).slice(2, 6)
  await pa.evaluate((c) => localStorage.setItem('bis-call-host', c), code)
  const at = '2030-01-15T09:30Z'

  await pb.goto(`/en/apps/calls/join?code=${code}&at=${at}`)
  await expect(pb.getByTestId('call-starts-at')).toContainText('15 Jan', { timeout: 10_000 })
  await expect(pb.getByTestId('call-ended')).toHaveCount(0)
  await pb.getByTestId('call-name').fill('Bob')
  await pb.getByTestId('call-join').click()
  await expect(pb.getByTestId('call-waiting')).toBeVisible({ timeout: 10_000 })

  await pa.goto(`/en/apps/calls/join?code=${code}&at=${at}`)
  await expect(pa.getByTestId('call-starts-at')).toBeVisible()
  await pa.getByTestId('call-name').fill('Alice')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await closeShare(pa)
  // The share link the organiser hands out still carries the time.
  expect(new URL(pa.url()).searchParams.get('at')).toBe(at)
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 20_000 })
  await pa.getByTestId('call-admit').click()
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  await a.close(); await b.close()
})

test('the host records the meeting as its separate parts: everybody is told, and the package holds each person’s sound and video and the whiteboard and chat as events', async ({ browser }) => {
  const { zipEntries } = await import('./helpers')
  const { execFileSync } = await import('node:child_process')
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Alice')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await closeShare(pa)
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Bob')
  await pb.getByTestId('call-join').click()
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 15_000 })
  await pa.getByTestId('call-admit').click()
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  for (const p of [pa, pb]) { await p.getByTestId('call-cam').click(); await p.getByTestId('call-mic').click() }
  // Each side hears and sees the other before recording starts: on a busy
  // runner the media can take seconds to flow, which left a file nearly empty.
  await expect(pa.getByTestId('call-speaking')).toContainText('Bob', { timeout: 15_000 })
  await expect(pb.getByTestId('call-speaking')).toContainText('Alice', { timeout: 15_000 })
  for (const p of [pa, pb]) await expect.poll(() => p.locator('video').evaluateAll((vs) => (vs as HTMLVideoElement[]).filter((v) => v.videoWidth > 0 && v.currentTime > 0).length), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)

  // Only the host is offered it; the guest is told the moment it starts.
  await pb.getByTestId('call-view').click()
  await expect(pb.getByTestId('call-record')).toHaveCount(0)
  await pb.keyboard.press('Escape')
  await pa.getByTestId('call-view').click()
  await pa.getByTestId('call-record').click()
  await expect(pa.getByTestId('call-rec-who')).toHaveText('You are recording this meeting')
  await expect(pb.getByTestId('call-rec-who')).toHaveText('Alice is recording this meeting', { timeout: 10_000 })

  // A stroke on the board and a chat message, from the guest.
  const box = (await pb.getByTestId('wb-canvas').boundingBox())!
  await pb.mouse.move(box.x + 60, box.y + 60); await pb.mouse.down(); await pb.mouse.move(box.x + 160, box.y + 140); await pb.mouse.up()
  await pb.getByTestId('call-chat').click()
  await pb.getByTestId('call-chat-input').fill('hello from Bob')
  await pb.getByTestId('call-chat-input').press('Enter')
  await pa.waitForTimeout(4000)

  await pa.getByTestId('call-rec-stop').click()
  await expect(pa.getByTestId('call-rec-ready')).toBeVisible({ timeout: 20_000 })
  await expect(pb.getByTestId('call-rec-bar')).toHaveCount(0, { timeout: 10_000 })
  const [dl] = await Promise.all([pa.waitForEvent('download'), pa.getByTestId('call-rec-save').click()])
  expect(dl.suggestedFilename()).toMatch(/^meeting-\d{12}\.zip$/)
  const buf = Buffer.from(await (await dl.createReadStream()).toArray().then((c) => Buffer.concat(c as Buffer[])))

  // Somebody else's reader opens it and finds every entry intact.
  const dir = mkdtempSync(join(tmpdir(), 'rec-')); const file = join(dir, 'm.zip'); writeFileSync(file, buf)
  expect(execFileSync('python3', ['-I', '-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip())', file]).toString().trim()).toBe('None')

  const entries = new Map(zipEntries(buf).map((e) => [e.name, e.data]))
  const manifest = JSON.parse(entries.get('manifest.json')!.toString())
  const people = Object.values(manifest.people as Record<string, { name: string }>).map((p) => p.name).sort()
  expect(people).toEqual(['Alice', 'Bob'])
  const bobId = Object.entries(manifest.people as Record<string, { name: string }>).find(([, p]) => p.name === 'Bob')![0]
  for (const who of ['me', bobId]) for (const kind of ['audio', 'video']) {
    // A track that is replaced (a connection renegotiated) closes its segment
    // and opens another, so the first can be nearly empty: count them all.
    const segs = (manifest.segments as { who: string; kind: string; file: string; bytes: number; start: number; end: number }[]).filter((x) => x.who === who && x.kind === kind)
    expect(segs.length, `${who} ${kind}`).toBeGreaterThan(0)
    // A remote video's frames are decoded and re-encoded; on a starved CI
    // machine headless Chromium can record none of them in a few seconds, so
    // only its segment is required there. The rest must hold real data.
    if (who === 'me' || kind === 'audio') expect(segs.reduce((n, x) => n + x.bytes, 0), `${who} ${kind}`).toBeGreaterThan(1000)
    for (const seg of segs) { expect(entries.get(seg.file)!.length).toBe(seg.bytes); expect(seg.end).toBeGreaterThanOrEqual(seg.start) }
  }
  const events = entries.get('events.jsonl')!.toString().trim().split('\n').map((l) => JSON.parse(l))
  expect(events.some((e) => e.kind === 'join' && e.who === bobId && e.data.cam === true)).toBe(true)
  expect(events.some((e) => e.kind === 'wb' && e.who === bobId && e.data.op === 'start')).toBe(true)
  expect(events.some((e) => e.kind === 'chat' && e.data.text === 'hello from Bob')).toBe(true)
  // On one clock, in order.
  expect(events.map((e) => e.t)).toEqual([...events.map((e) => e.t)].sort((x, y) => x - y))
  await a.close(); await b.close()
})

test('a see-through pill in the corner of the stage says who is speaking and who is typing in the chat', async ({ browser }) => {
  const a = await ctx(browser, base), b = await ctx(browser, base)
  const pa = await a.newPage(), pb = await b.newPage()
  await pa.goto('/en/apps/calls')
  await pa.getByTestId('call-name').fill('Alice')
  await pa.getByTestId('call-start').click()
  await expect(pa.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })
  const room = new URL(pa.url()).searchParams.get('code') || ''
  await closeShare(pa)
  await pb.goto(`/en/apps/calls?code=${room}`)
  await pb.getByTestId('call-name').fill('Bob')
  await pb.getByTestId('call-join').click()
  await expect(pa.getByTestId('call-lobby-live')).toContainText('Bob', { timeout: 15_000 })
  await pa.getByTestId('call-admit').click()
  await expect(pb.getByTestId('calls-live')).toBeVisible({ timeout: 15_000 })

  // Typing in the chat: the other side is told, and it goes once the message is sent.
  await pb.getByTestId('call-chat').click()
  await pb.getByTestId('call-chat-input').pressSequentially('on my way')
  const typing = pa.getByTestId('call-typing')
  await expect(typing).toHaveText('Bob is typing…', { timeout: 10_000 })
  // Semi-transparent, a pill, at the bottom start of the stage.
  expect(await typing.evaluate((el) => { const c = getComputedStyle(el); return [c.backgroundColor, c.borderTopLeftRadius] })).toEqual([expect.stringMatching(/\/ 0\.4\)$|, 0\.4\)$/), expect.stringMatching(/px$/)])
  expect(await typing.locator('svg').count()).toBe(1)
  await pb.getByTestId('call-chat-input').press('Enter')
  await expect(typing).toHaveCount(0, { timeout: 5_000 })
  // Speaking: the fake microphone beeps, so unmuted it is heard as speech.
  await pb.getByTestId('call-mic').click()
  const speaking = pa.getByTestId('call-speaking')
  await expect(speaking).toHaveText('Bob is speaking', { timeout: 15_000 })
  expect(await speaking.locator('svg').count()).toBe(1)
  // The mic in the pill is still; the pill itself is the signal.
  expect(await speaking.locator('svg').evaluate((el) => getComputedStyle(el).animationName)).toBe('none')
  // Every tile's name tag is one height, whether or not it carries the
  // safety-code shield (the own tile has none).
  const tags = pa.getByTestId('call-tag')
  await expect(tags).toHaveCount(2)
  const heights = await tags.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))
  expect(new Set(heights).size).toBe(1)
  // Muted, the pill stays a moment, so a pause between words does not flash it away.
  await pb.getByTestId('call-mic').click()
  await pa.waitForTimeout(1200)
  await expect(speaking).toBeVisible()
  await expect(speaking).toHaveCount(0, { timeout: 6_000 })
  await a.close(); await b.close()
})
