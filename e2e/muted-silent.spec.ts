import { test, expect } from '@playwright/test'
import { startRelay, relayContext, type Relay } from './support/relay'
import { fakeVoiceArgs } from './support/fakeVoice'

// A quiet room while muted asks nothing (muted-talking.spec.ts has the talking).
test.use({ launchOptions: { ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}), args: fakeVoiceArgs('silent') } })

let relay: Relay
test.beforeAll(async () => { relay = await startRelay() })
test.afterAll(async () => { await relay.close() })

test('silence while muted does not ask to unmute', async ({ browser }) => {
  const c = await relayContext(browser, relay, { permissions: ['camera', 'microphone'] })
  const p = await c.newPage()
  await p.goto('/en/apps/calls')
  await p.getByTestId('call-name').fill('Host')
  await p.getByTestId('call-start').click()
  await expect(p.getByTestId('calls-live')).toBeVisible({ timeout: 20_000 })
  const x = p.getByTestId('call-share-close')
  if (await x.count()) await x.click({ timeout: 3000 }).catch(() => {})
  const mic = p.getByTestId('call-mic')
  if ((await mic.getAttribute('aria-pressed')) === 'true') await mic.click()
  await expect(mic).toHaveAttribute('aria-pressed', 'false')
  // Listening has started: the microphone is open on the page while muted.
  await expect.poll(() => p.evaluate(() => (window as never as { __mutedListening?: boolean }).__mutedListening), { timeout: 5_000 }).toBe(true)
  await p.waitForTimeout(4000)
  await expect(p.getByTestId('call-muted-talking')).toHaveCount(0)
  await c.close()
})
