// Validation queue -> register. Dev/CI only (see README.md).
//
// The roadmap asked for "upload a PDF -> validate -> contract appears in the
// register". The upload half cannot be driven here: ingestion hands the
// document to an AI extractor, and there is no provider on an offline box or
// in CI, so the file would sit QUEUED forever. This starts from a seeded
// PENDING_VALIDATION contract instead and covers everything after extraction,
// which is the part with UI in it.
import { expect, test } from '@playwright/test'
import { login, waitForApi } from './helpers.js'

const PENDING_VENDOR = 'E2E Pending Ltd'
const WORD_VENDOR = 'E2E Word Ltd'
// Its own row, not the one the spec above validates away.
const PANE_PDF_VENDOR = 'E2E Pdf Pane Ltd'

test.describe('validation queue', () => {
  test.beforeEach(async ({ page }) => {
    await login(page)
  })

  test('a pending contract is listed with its extracted fields', async ({ page }) => {
    await page.goto('/validation')
    await waitForApi(page, '/contracts')
    await expect(page.getByText(PENDING_VENDOR).first()).toBeVisible({ timeout: 15_000 })
  })

  test('validating it moves it out of the queue and into the register', async ({ page }) => {
    await page.goto('/validation')
    await waitForApi(page, '/contracts')

    const row = page.locator('tr', { hasText: PENDING_VENDOR }).first()
    await expect(row).toBeVisible({ timeout: 15_000 })
    await row.locator('input[type=checkbox]').first().check()

    // "Validate complete" skips rows missing a mandatory field, so a silent
    // no-op would look identical to success from the button alone. The
    // assertions below are what distinguish them.
    await page.getByRole('button', { name: 'Validate complete' }).click()

    // Gone from the queue...
    await expect(page.getByText(PENDING_VENDOR)).toHaveCount(0, { timeout: 15_000 })

    // ...and present in the register, which is the half that matters to a user.
    await page.goto('/contracts')
    await waitForApi(page, '/contracts')
    await expect(page.getByText(PENDING_VENDOR).first()).toBeVisible({ timeout: 15_000 })
  })
})

test.describe('the document pane', () => {
  // No browser renders a Word file, so this pane showed nothing at all for one
  // — on the screen whose entire job is reading the document against the
  // extracted fields, under a message pointing at a download link that was not
  // on the page. These assert the fallback, because "it looked fine on a PDF"
  // is how the Word case stayed broken.
  test.beforeEach(async ({ page }) => {
    await login(page)
  })

  test('a PDF is still shown as the document itself', async ({ page }) => {
    await page.goto('/validation')
    await waitForApi(page, '/contracts')
    await page.locator('tr', { hasText: PANE_PDF_VENDOR }).first().getByRole('link').first().click()
    await expect(page.locator('iframe.doc-preview')).toBeVisible({ timeout: 15_000 })
  })

  test('a Word file falls back to the text of the document', async ({ page }) => {
    await page.goto('/validation')
    await waitForApi(page, '/contracts')
    await page.locator('tr', { hasText: WORD_VENDOR }).first().getByRole('link').first().click()
    await waitForApi(page, '/text')

    const region = page.locator('.doc-render')
    await expect(region).toBeVisible({ timeout: 15_000 })
    await expect(region).toContainText('Notice period: 45 days.')
    // The rate card, which is where a contract's commercial substance lives.
    await expect(region).toContainText('450,000')
    // Scrollable text that cannot take focus is text a keyboard user can see
    // the top of and nothing else.
    expect(await region.evaluate((el) => el.tabIndex)).toBe(0)
  })

  test('and offers the original to download, since it cannot be displayed',
    async ({ page }) => {
      await page.goto('/validation')
      await waitForApi(page, '/contracts')
      await page.locator('tr', { hasText: WORD_VENDOR }).first().getByRole('link').first().click()
      await waitForApi(page, '/text')
      // The old message told the reader to use a download link that did not
      // exist anywhere on this screen.
      await expect(page.getByRole('button', { name: /Download original/i }))
        .toBeVisible({ timeout: 15_000 })
    })

  test('the contract page shows a Word file the same way, not an empty frame',
    async ({ page }) => {
      await page.goto('/validation')
      await waitForApi(page, '/contracts')
      const href = await page.locator('tr', { hasText: WORD_VENDOR }).first()
        .getByRole('link').first().getAttribute('href')
      await page.goto(`/contracts/${href.match(/\d+/)[0]}`)
      await page.getByRole('button', { name: 'Original file' }).click()

      const region = page.getByRole('region', { name: 'Text of the contract document' })
      await expect(region).toContainText('450,000', { timeout: 15_000 })
      await expect(page.getByRole('button', { name: /Download original/i })).toBeVisible()
      await expect(page.locator('iframe')).toHaveCount(0)
    })
})
