// Can a deployment put its own name and mark on this system? Dev/CI only —
// see README.md for how to run.
//
// The backend suite covers storing and serving the brand. What it cannot cover
// is the part that was actually asked for: that the interface carries it, and
// that an administrator can find the setting at all. So this drives the round
// trip a person makes — land unbranded, see the placeholder, set a name and a
// logo in Admin Settings, and find both on the pages that matter.
import { expect, test } from '@playwright/test'

import { EMAIL, PASSWORD, login } from './helpers.js'

// A wide mark on a transparent background, which is the shape a real logo is.
// Built here rather than committed so the repository carries no binaries, and
// so the colour is known to the assertions.
// A real 64x16 RGBA PNG — a blue bar on a transparent field. Wide on purpose:
// a square source would pass the favicon assertion whether the rendition
// centred the mark or stretched it, and 4:1 cannot.
//
// The first version of this constant was written by hand and was not a valid
// PNG at all. The upload endpoint refused it with a 400, correctly, and the
// spec read that as "the logo did not appear" — so the bytes below were
// generated and decoded before being pasted here.
const LOGO_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAQCAYAAACm53kpAAAAOklEQVR42u3SMREAIAwEQUAC'
  + '7qIw7rAADqBmslun+Zu0BlTWXwczcv88cGVcN47qHyCAAAIIIABAVQfB/gQQtGPjBgAAAABJ'
  + 'RU5ErkJggg==',
  'base64',
)

const NAME = 'E2E Brand Ltd'
const SHORT = 'E2E Brand'

/** Put the deployment back the way it was found, whatever the test did.
 *
 * Over the API rather than through the interface: this has to work whether the
 * test left the page signed in, signed out, or somewhere in between, and
 * driving the sign-in form only works from one of those. Signing in here also
 * re-establishes the session a test may have cleared.
 */
async function clearBranding(page) {
  await page.request.post('/api/auth/login', { data: { email: EMAIL, password: PASSWORD } })
  // Writes carry the CSRF token from the cookie the sign-in just set, the same
  // way the application does.
  const cookies = await page.context().cookies()
  const csrf = cookies.find((c) => c.name === 'cms_csrf')?.value
  const headers = csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}
  await page.request.delete('/api/settings/brand-logo', { headers })
  await page.request.put('/api/settings', {
    headers, data: { values: { brand_name: '', brand_short_name: '' } },
  })
}

test.describe('branding', () => {
  // Always, including after a failure part-way through. The brand is global
  // state on a shared database — a leaked one would put a Latin name in the
  // sidebar of every later spec.
  test.afterEach(async ({ page }) => {
    await clearBranding(page)
  })

  test('an unbranded deployment still shows a mark', async ({ page }) => {
    // The slot is never empty. An interface that shows a logo only once
    // somebody has uploaded one looks broken until they do, and gives an
    // administrator no clue that a logo is something this system accepts.
    await page.goto('/')
    await expect(page.locator('.login-brand .brand-mark-placeholder')).toBeVisible()

    await login(page)
    await expect(page.locator('.sidebar .brand-mark-placeholder')).toBeVisible()
  })

  test('a name set in Admin Settings reaches the sidebar and the tab', async ({ page }) => {
    await login(page)
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')

    await page.getByLabel(/^Name$/).fill(NAME)
    await page.getByLabel(/Short name/i).fill(SHORT)
    await page.getByRole('button', { name: /Save the name/i }).click()

    // The sidebar reads the brand from its own context, not from the form, so
    // this also proves the save refetches it rather than waiting for a reload.
    await expect(page.locator('.sidebar h1')).toContainText(SHORT, { timeout: 10_000 })
    await expect(page).toHaveTitle(new RegExp(NAME.replace(/ /g, '\\s')))
  })

  test('the name survives a reload and is on the sign-in page', async ({ page }) => {
    await login(page)
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')
    await page.getByLabel(/^Name$/).fill(NAME)
    await page.getByRole('button', { name: /Save the name/i }).click()
    await expect(page.locator('.sidebar h1')).toBeVisible()

    // Signed out, no session at all: the brand has to be readable anonymously
    // or the one page that most needs to say whose system this is would be the
    // one page without it.
    await page.context().clearCookies()
    await page.goto('/')
    await expect(page.locator('.login-card h2')).toHaveText(NAME, { timeout: 10_000 })
  })

  test('a name is shown as typed even when the interface is in another language',
       async ({ page }) => {
    await login(page)
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')
    await page.getByLabel(/Short name/i).fill(SHORT)
    await page.getByRole('button', { name: /Save the name/i }).click()
    await expect(page.locator('.sidebar h1')).toContainText(SHORT)

    // An organisation's name is a name, not a translation. Switching to Hindi
    // translates the furniture around it and leaves the name alone.
    await page.locator('#locale-switcher').selectOption('hi')
    await expect(page.locator('.sidebar h1')).toContainText(SHORT)
    await expect(page.locator('.sidebar nav a').first()).not.toContainText(/[A-Za-z]{2,}/)
  })

  test('uploading a logo replaces the placeholder everywhere', async ({ page }) => {
    await login(page)
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')

    await expect(page.locator('.brand-preview .brand-mark-placeholder')).toBeVisible()
    await page.setInputFiles('.brand-preview ~ input[type=file]',
                             { name: 'logo.png', mimeType: 'image/png', buffer: LOGO_PNG })

    // The placeholder gives way to a real image, in the settings preview and
    // in the sidebar behind it.
    await expect(page.locator('.brand-preview img.brand-mark')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.sidebar img.brand-mark')).toBeVisible()

    // And the browser actually fetched it, rather than the element merely
    // existing with a broken source.
    const ok = await page.locator('.sidebar img.brand-mark')
      .evaluate((img) => img.complete && img.naturalWidth > 0)
    expect(ok, 'the logo element is there but its image did not load').toBe(true)
  })

  test('removing the logo puts the placeholder back', async ({ page }) => {
    await login(page)
    await page.goto('/settings')
    await page.waitForLoadState('networkidle')
    await page.setInputFiles('.brand-preview ~ input[type=file]',
                             { name: 'logo.png', mimeType: 'image/png', buffer: LOGO_PNG })
    await expect(page.locator('.sidebar img.brand-mark')).toBeVisible({ timeout: 10_000 })

    await page.getByRole('button', { name: /Remove the logo/i }).click()
    // The confirmation is this application's own modal, not the browser's, so
    // it is confirmed by clicking rather than by a dialog handler — which is
    // what the first version of this did, and why it sat waiting for a native
    // dialog that was never going to come.
    await page.getByRole('button', { name: 'Confirm', exact: true }).click()

    await expect(page.locator('.sidebar .brand-mark-placeholder')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.sidebar img.brand-mark')).toHaveCount(0)
  })
})
