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

// The pages a person spends their day on. Each gets its own test, so a failure
// names the page without anybody having to read a list.
const PAGES = [
  ['/', 'Dashboard'],
  ['/contracts', 'Contracts'],
  ['/validation', 'Validation queue'],
  ['/requests', 'Contract requests'],
  ['/obligations', 'Obligations'],
  ['/settings', 'Admin settings'],
]

// Everything else, swept in one test rather than thirty. Scanning only the six
// above left the rest unchecked, and the rest is where the remaining faults
// were: unlabelled row checkboxes, a drafting editor that announced itself as
// an unnamed edit box, links in prose told apart only by colour.
//
// The ids come from backend/scripts/seed_e2e.py, which prints them.
const REST = [
  '/ingestion', '/duplicates', '/vendors', '/contracts/import', '/contracts/new',
  '/authoring/new', '/authoring/drafts', '/reviews', '/tasks', '/authoring/templates',
  '/authoring/clauses', '/authoring/inbox', '/authoring/signatures', '/rules',
  '/reports', '/repository-ai', '/report-builder', '/ai-governance', '/portfolio',
  '/leakage', '/audit', '/retention', '/account',
  // The record screens, which hold the heaviest forms in the application.
  '/validation/2', '/contracts/1', '/contracts/2', '/vendors/1', '/authoring/drafts/1',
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

  test('every other page is clean too', async ({ page }) => {
    // One test for the remaining twenty-eight routes: thirty separate tests
    // would report the same thing at thirty times the reading cost, and a
    // sweep that reports only its first failure sends you round the loop once
    // per page. This collects them all and prints them together.
    test.setTimeout(240_000)
    await login(page)
    const failures = []
    for (const path of REST) {
      await page.goto(path)
      await page.waitForLoadState('networkidle')
      const { violations } = await scan(page)
      const blocking = violations.filter((v) => ['serious', 'critical'].includes(v.impact))
      if (blocking.length) failures.push(`${path}\n  ${describeViolations(blocking).replace(/\n/g, '\n  ')}`)
    }
    expect(failures, failures.join('\n')).toEqual([])
  })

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

test.describe('small screens and enlarged text', () => {
  // These two were recorded as unverified in docs/ACCESSIBILITY.md. Verifying
  // them found one criterion already met and one not met at all.
  test('a 320px screen needs no sideways scrolling to read the page', async ({ page }) => {
    // WCAG 1.4.10. 320 CSS pixels is the narrowest the criterion asks for, and
    // also what a 1280px window looks like at 400% zoom.
    await login(page)
    await page.setViewportSize({ width: 320, height: 800 })
    for (const [path, name] of PAGES) {
      await page.goto(path)
      await page.waitForLoadState('networkidle')
      const overflow = await page.evaluate(() => {
        const de = document.documentElement
        return de.scrollWidth - de.clientWidth
      })
      // The register tables are wider than 320px and always will be — a rate
      // card is two-dimensional, which the criterion explicitly allows for. The
      // requirement is that the *document* does not scroll sideways: the table
      // scrolls inside the main region, which is focusable, so the columns can
      // be reached from the keyboard.
      expect(overflow, `${name} needs ${overflow}px of horizontal document scrolling`).toBe(0)
    }
  })

  test('text can be doubled without spilling out of the page', async ({ page }) => {
    // WCAG 1.4.4. This one was not met: every font size was in px, so the
    // browser's text-size setting moved nothing at all. The check has two
    // halves, and the first is the one that matters — without it the second
    // passes for the wrong reason, which is how the failure went unnoticed.
    await login(page)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/contracts')
    await page.waitForLoadState('networkidle')

    const result = await page.evaluate(() => {
      const size = (sel) => {
        const el = document.querySelector(sel)
        return el ? parseFloat(getComputedStyle(el).fontSize) : null
      }
      const before = { body: size('body'), cell: size('td'), button: size('button') }
      document.documentElement.style.fontSize = '200%'
      const after = { body: size('body'), cell: size('td'), button: size('button') }

      // Enlarged text has to stay inside whatever holds it. The sidebar was a
      // fixed 220px, so at 200% the navigation labels ran out over the page.
      const side = document.querySelector('.sidebar')
      const spilling = []
      for (const el of document.querySelectorAll('.sidebar a, .sidebar h1, button')) {
        if (el.scrollWidth > el.clientWidth + 1) {
          spilling.push(`${el.tagName.toLowerCase()}: "${(el.textContent || '').trim().slice(0, 20)}"`)
        }
      }
      const out = {
        before,
        after,
        sidebarOverflow: side.scrollWidth - side.clientWidth,
        spilling: spilling.slice(0, 5),
      }
      document.documentElement.style.fontSize = ''
      return out
    })

    expect(result.after.body, 'body text did not respond to the text-size setting')
      .toBeCloseTo(result.before.body * 2, 0)
    expect(result.after.cell).toBeCloseTo(result.before.cell * 2, 0)
    expect(result.sidebarOverflow, 'the navigation no longer fits its own column').toBe(0)
    expect(result.spilling, result.spilling.join(', ')).toEqual([])
  })
})
