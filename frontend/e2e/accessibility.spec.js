// Accessibility checks against the real rendered pages (R11). Dev/CI only —
// see README.md for how to run.
//
// Static linting catches a label with no control and a click handler on a div.
// It cannot see colour contrast, a duplicate id produced by rendering one
// component twice, an aria-labelledby pointing at an element that is not there,
// or a heading level skipped because two components happened to be stacked. Axe
// sees all of those, and only in a browser.
//
// The two behaviours at the end are not axe's department at all: whether a
// dialog can be closed from the keyboard, and whether the skip link actually
// moves focus. Both were broken, both are the sort of thing an automated
// checker reports as fine.
import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

import { login } from './helpers.js'

// The pages a person spends their day on. Kept short deliberately: a suite that
// sweeps forty routes takes long enough that it stops being run.
const PAGES = [
  ['/', 'Dashboard'],
  ['/contracts', 'Contracts'],
  ['/validation', 'Validation queue'],
  ['/requests', 'Contract requests'],
  ['/obligations', 'Obligations'],
  ['/settings', 'Admin settings'],
]

async function scan(page) {
  return new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
}

function describeViolations(violations) {
  return violations
    .map((v) => `${v.id} (${v.impact}): ${v.help}\n    ${v.nodes
      .slice(0, 3).map((n) => n.target.join(' ')).join('\n    ')}`)
    .join('\n')
}

test.describe('accessibility', () => {
  for (const [path, name] of PAGES) {
    test(`${name} has no serious or critical violations`, async ({ page }) => {
      await login(page)
      await page.goto(path)
      await page.waitForLoadState('networkidle')
      const { violations } = await scan(page)
      // Serious and critical only. Axe's "minor" bucket includes judgement
      // calls a person should make, and failing on those trains people to
      // ignore the suite — which is how a failing check becomes decoration.
      const blocking = violations.filter((v) => ['serious', 'critical'].includes(v.impact))
      expect(blocking, describeViolations(blocking)).toEqual([])
    })
  }

  test('the login page is usable before anybody has signed in', async ({ page }) => {
    // The one page everybody must get through, and the one that had labels
    // tied to nothing — the e2e helpers could not use getByLabel because of it.
    await page.goto('/')
    const { violations } = await scan(page)
    const blocking = violations.filter((v) => ['serious', 'critical'].includes(v.impact))
    expect(blocking, describeViolations(blocking)).toEqual([])
    await expect(page.getByLabel(/email/i)).toBeVisible()
    await expect(page.getByLabel(/password/i)).toBeVisible()
  })

  test('the skip link is the first stop and moves focus to the content', async ({ page }) => {
    await login(page)
    await page.goto('/contracts')
    await page.keyboard.press('Tab')
    const first = page.locator(':focus')
    await expect(first).toHaveText(/skip to main content/i)
    await first.press('Enter')
    // Scrolling is not enough: focus has to land in the content, or the next
    // Tab goes back into the navigation the reader just skipped.
    await expect(page.locator('#main')).toBeFocused()
  })

  test('moving between pages puts focus in the new content', async ({ page }) => {
    // The skip-link test above cannot protect this. Chromium focuses the
    // target of a fragment link whether or not the target is focusable, so
    // that test passes even with `tabIndex={-1}` stripped off <main>. Nothing
    // else does: a programmatic main.focus() on an element with no tabindex is
    // a silent no-op, and every in-app navigation goes through exactly that,
    // in RouteAnnouncer. Strip the attribute and this test fails; the skip-link
    // one does not.
    await login(page)
    await page.goto('/contracts')
    await page.getByRole('link', { name: 'Obligations' }).click()
    await expect(page).toHaveURL(/\/obligations/)
    // Focus must leave the navigation list, or the next Tab carries on through
    // fifteen links the reader has already passed.
    await expect(page.locator('#main')).toBeFocused()
    // And the reader has to be told where they are.
    await expect(page.locator('[aria-live="polite"]')).toContainText('Obligations')
    await expect(page).toHaveTitle(/^Obligations/)
  })

  test('a dialog closes on Escape and gives focus back', async ({ page }) => {
    // Twenty-eight of the twenty-nine dialogs had no Escape handler at all: for
    // anybody without a mouse they opened and stayed open.
    await login(page)
    await page.goto('/requests')
    const opener = page.getByRole('button', { name: /request a contract|new request|raise/i }).first()
    await opener.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    // Focus must be inside the dialog, not left behind on the button.
    await expect(dialog).toContainText(/request/i)
    const inside = await dialog.evaluate((el) => el.contains(document.activeElement))
    expect(inside).toBe(true)

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(opener).toBeFocused()
  })
})
