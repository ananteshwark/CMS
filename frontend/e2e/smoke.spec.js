// Browser smoke: log in and author a draft. Dev/CI only (see README.md).
import { expect, test } from '@playwright/test'
import { login } from './helpers.js'

test('login and reach the dashboard', async ({ page }) => {
  await login(page)
  await expect(page.locator('nav').first()).toBeVisible()
})

test('author a new draft opens the workspace', async ({ page }) => {
  await login(page)
  await page.goto('/authoring/new')
  await page.getByRole('button', { name: /start blank draft/i }).click()
  // Lands in the workspace with the two-pane editor.
  await expect(page.getByText(/Data fields/i).first()).toBeVisible({ timeout: 15_000 })
})
