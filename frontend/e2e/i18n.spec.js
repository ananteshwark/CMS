// Does the language switch actually change the page? Dev/CI only — see
// README.md for how to run.
//
// The unit tests check the catalogues against each other, which is most of the
// value and none of the proof: they would pass just as happily if the provider
// were never mounted, the switcher never rendered, or the choice never
// survived a reload. Those are the three ways this feature breaks in practice,
// so they are what this file drives in a real browser.
import { expect, test } from '@playwright/test'

import { EMAIL, PASSWORD, login } from './helpers.js'

test.describe('language', () => {
  test('the sign-in page can be read before anybody has an account', async ({ page }) => {
    // The switcher has to be here. Somebody who cannot read English cannot
    // sign in to reach the copy of it in the sidebar.
    await page.goto('/')
    const picker = page.locator('#login-locale')
    await expect(picker).toBeVisible()

    await picker.selectOption('hi')
    await expect(page.getByRole('heading', { name: 'अनुबंध प्रबंधन प्रणाली' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'साइन इन' })).toBeVisible()
    // And the labels move with it, so the form stays usable rather than
    // becoming a Hindi page with English fields.
    await expect(page.getByLabel('ईमेल')).toBeVisible()
  })

  test('the choice survives a reload and reaches the whole shell', async ({ page }) => {
    await page.goto('/')
    await page.locator('#login-locale').selectOption('hi')
    await page.reload()
    // Still Hindi: a preference that resets on reload is not a preference.
    await expect(page.getByRole('heading', { name: 'अनुबंध प्रबंधन प्रणाली' })).toBeVisible()

    await page.getByLabel('ईमेल').fill(EMAIL)
    await page.getByLabel('पासवर्ड').fill(PASSWORD)
    await page.getByRole('button', { name: 'साइन इन' }).click()

    // Through the sign-in and into the application shell.
    await expect(page.getByRole('link', { name: 'अनुबंध', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'डैशबोर्ड' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'साइन आउट' })).toBeVisible()
  })

  test('the page says which language it is in', async ({ page }) => {
    // Screen readers choose their pronunciation from this attribute. Left at
    // "en", a Hindi interface is read out as if the Devanagari were English,
    // which is worse than not translating it at all.
    await page.goto('/')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await page.locator('#login-locale').selectOption('hi')
    await expect(page.locator('html')).toHaveAttribute('lang', 'hi')
  })

  test('nothing in the shell is left in English', async ({ page }) => {
    // Found by hand: the sidebar heading still said "Contract MS" in an
    // otherwise Hindi interface, because it is a second copy of the mobile
    // title and only the mobile one had been converted. Reading the page and
    // looking for English does not scale; this does it every run.
    //
    // The user's own name is data and stays as it was typed, so the check is
    // on the navigation, the heading and the buttons around them — all of
    // which are ours.
    await login(page)
    await page.locator('#locale-switcher').selectOption('hi')
    const latin = await page.evaluate(() => {
      const out = []
      const parts = [
        ...document.querySelectorAll('.sidebar h1, .sidebar nav a, .userbox button, .userbox a'),
      ]
      for (const el of parts) {
        // Two or more Latin letters in a row is a word, not a glyph or a
        // digit. Emoji and arrows are the same in every language.
        const words = (el.textContent || '').match(/[A-Za-z]{2,}/g)
        if (words) out.push(`${el.tagName.toLowerCase()}: ${words.join(' ')}`)
      }
      return out
    })
    expect(latin, `untranslated in the shell: ${latin.join(' | ')}`).toEqual([])
  })

  // Pages whose own text has been converted. Adding a page here is the last
  // step of translating it, and the list doubles as the record of how far the
  // work has got.
  const TRANSLATED = ['/obligations', '/validation']

  test('the translated pages have no English left in their own furniture', async ({ page }) => {
    // Headings and column headers only. The cells hold contract data — vendor
    // names, services, file names — which is whatever was typed into them and
    // is not ours to translate.
    await login(page)
    await page.locator('#locale-switcher').selectOption('hi')
    const found = []
    for (const path of TRANSLATED) {
      await page.goto(path)
      await page.waitForLoadState('networkidle')
      const words = await page.evaluate(() => {
        const out = []
        for (const el of document.querySelectorAll('.main h2, .main th')) {
          const hit = (el.textContent || '').match(/[A-Za-z]{2,}/g)
          if (hit) out.push(`${el.tagName.toLowerCase()} "${hit.join(' ')}"`)
        }
        return out
      })
      if (words.length) found.push(`${path}: ${words.join(', ')}`)
    }
    expect(found, found.join(' | ')).toEqual([])
  })

  test('no key names reach the screen', async ({ page }) => {
    // Only part of the application is translated so far, and a half-translated
    // page is fine — English a reader cannot read is a smaller problem than a
    // page showing them "nav.contracts".
    //
    // This does not test the English fallback, though it was written as if it
    // did. The fallback runs only for a key English has and Hindi does not,
    // which the unit tests forbid committing; removing the fallback entirely
    // left this passing. What it does catch is a key that reaches the DOM —
    // a typo at a call site, or a t() for something nobody put in a
    // catalogue. The fallback itself is proved in i18n.test.js.
    await login(page)
    await page.locator('#locale-switcher').selectOption('hi')
    await page.goto('/reports')
    await page.waitForLoadState('networkidle')
    const body = await page.locator('body').innerText()
    // Key names have the shape word.word and no spaces.
    const keyish = body.match(/\b[a-z]+\.[a-zA-Z]{2,}\b(?![\w/@-])/g) || []
    const suspects = keyish.filter((k) => !/\.(com|org|net|in|pdf|docx|csv|xlsx|json|js)$/i.test(k))
    expect(suspects, `untranslated keys leaked to the page: ${suspects.join(', ')}`).toEqual([])
  })
})
