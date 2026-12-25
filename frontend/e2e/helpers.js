// Shared steps for the browser specs. Dev/CI only (see README.md).
import { expect } from '@playwright/test'

export const EMAIL = process.env.E2E_EMAIL || 'admin@example.com'
export const PASSWORD = process.env.E2E_PASSWORD || 'adminpass123'

// Addressed by label, which is also the assertion that matters: if getByLabel
// stops finding these, a screen reader has stopped announcing them too. The
// specs used to reach for the input types because the labels were tied to
// nothing; `accessibility.spec.js` now guards the association.
export async function login(page) {
  await page.goto('/')
  await page.getByLabel(/email/i).fill(EMAIL)
  await page.getByLabel(/password/i).fill(PASSWORD)
  await page.getByRole('button', { name: /sign in/i }).click()
  // The app shell only renders once authenticated.
  await expect(page.locator('nav').first()).toBeVisible({ timeout: 15_000 })
}

// Wait for a specific API call the page makes, so assertions run against
// loaded data rather than a spinner.
export function waitForApi(page, pathFragment) {
  return page.waitForResponse(
    (r) => r.url().includes(pathFragment) && r.status() < 400,
    { timeout: 15_000 },
  )
}
