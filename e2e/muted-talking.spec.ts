import { test, expect, type Page } from '@playwright/test'
import { startRelay, relayContext, type Relay } from './support/relay'
import { fakeVoiceArgs } from './support/fakeVoice'

// Talking while muted is noticed on the device and offered an unmute. The fake
// microphone plays a voice-like sound on a loop (muted-silent.spec.ts has the
// quiet room). Nothing of it goes to the call: the stream is only measured.
test.use({ launchOptions: { ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}), args: fakeVoiceArgs('talking') } })

let relay: Relay
test.beforeAll(async () => { relay = await startRelay() })
test.afterAll(async () => { await relay.close() })

async function inCallMuted(p: Page) {
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  const x = p.getByTestId('call-share-close')
  if (await x.count()) await x.click({ timeout: 3000 }).catch(() => {})
  const mic = p.getByTestId('call-mic')
  if ((await mic.getAttribute('aria-pressed')) === 'true') await mic.click()
  await expect(mic).toHaveAttribute('aria-pressed', 'false')
}

test('talking while muted asks to unmute, and the button unmutes', async ({ browser }) => {
  const c = await relayContext(browser, relay, { permissions: ['camera', 'microphone'] })
  const p = await c.newPage()
  await inCallMuted(p)
  const ask = p.getByTestId('call-muted-talking')
  await expect(ask).toContainText('You’re muted. Unmute?', { timeout: 10_000 })
  await p.getByTestId('call-muted-talking-unmute').click()
  await expect(p.getByTestId('call-mic')).toHaveAttribute('aria-pressed', 'true')
  await expect(ask).toHaveCount(0)
  // Unmuted, talking is just talking.
  await p.waitForTimeout(3000)
  await expect(ask).toHaveCount(0)
  await c.close()
})

test('✕ quiets the question until the microphone is next turned on', async ({ browser }) => {
  const c = await relayContext(browser, relay, { permissions: ['camera', 'microphone'] })
  const p = await c.newPage()
  await inCallMuted(p)
  const ask = p.getByTestId('call-muted-talking')
  await expect(ask).toBeVisible({ timeout: 10_000 })
  await p.getByTestId('call-muted-talking-dismiss').click()
  await expect(ask).toHaveCount(0)
  await p.waitForTimeout(4000)
  await expect(ask).toHaveCount(0)
  // On and off again: asked again.
  const mic = p.getByTestId('call-mic')
  await mic.click(); await expect(mic).toHaveAttribute('aria-pressed', 'true')
  await mic.click(); await expect(mic).toHaveAttribute('aria-pressed', 'false')
  await expect(ask).toBeVisible({ timeout: 10_000 })
  await c.close()
})

test('in Arabic the question is Arabic', async ({ browser }) => {
  const c = await relayContext(browser, relay, { permissions: ['camera', 'microphone'] })
  const p = await c.newPage()
  await p.goto('/ar/apps/calls')
  await p.getByTestId('call-name').fill('سارة')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  const x = p.getByTestId('call-share-close')
  if (await x.count()) await x.click({ timeout: 3000 }).catch(() => {})
  const mic = p.getByTestId('call-mic')
  if ((await mic.getAttribute('aria-pressed')) === 'true') await mic.click()
  await expect(p.getByTestId('call-muted-talking')).toContainText('الميكروفون مكتوم', { timeout: 10_000 })
  await c.close()
})
