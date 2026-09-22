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
      const DATA = '[data-i18n="data"]'
      const parts = [
        ...document.querySelectorAll('.sidebar h1, .sidebar nav a, .userbox button, .userbox a'),
      ]
      for (const el of parts) {
        if (el.closest(DATA)) continue
        // A deployment that has set its own name puts it in the sidebar
        // heading, and it is a name rather than untranslated English — "Acme
        // Contracts" is Acme Contracts in Hindi. It carries the same marker
        // the furniture check honours, and is cut out here the same way.
        const copy = el.cloneNode(true)
        copy.querySelectorAll(DATA).forEach((n) => n.remove())
        // Two or more Latin letters in a row is a word, not a glyph or a
        // digit. Emoji and arrows are the same in every language.
        const words = (copy.textContent || '').match(/[A-Za-z]{2,}/g)
        if (words) out.push(`${el.tagName.toLowerCase()}: ${words.join(' ')}`)
      }
      return out
    })
    expect(latin, `untranslated in the shell: ${latin.join(' | ')}`).toEqual([])
  })

  // Names of other people's products. "Google Drive" and "Microsoft Teams" are
  // what the panels that configure them are called in Hindi too, and a
  // translation that rendered them otherwise would be describing a different
  // product. Longest first, because "Google Drive" has to go before "Google"
  // leaves "Drive" behind. They are struck out as whole phrases on purpose:
  // "Active Directory" is exempt, a stray "Active" is not.
  const PRODUCT_NAMES = [
    'Microsoft Teams', 'Active Directory', 'Google Drive', 'Google Workspace',
    'Google', 'Slack', 'Teams', 'Anthropic', 'Claude', 'OpenAI', 'Gemini',
    'DocuSign', 'OAuth', 'Word', 'Drive',
  ]

  // Pages whose own text has been converted. Adding a page here is the last
  // step of translating it, and the list doubles as the record of how far the
  // work has got.
  const TRANSLATED = [
    '/obligations', '/validation', '/contracts', '/', '/tasks', '/requests',
    '/duplicates', '/audit', '/retention', '/vendors', '/ingestion',
    '/leakage', '/contracts/import', '/account', '/reports', '/portfolio',
    '/vendors/1', '/repository-ai', '/report-builder', '/ai-governance',
    '/authoring/new', '/authoring/drafts', '/authoring/templates', '/authoring/inbox',
    '/authoring/signatures', '/authoring/drafts/1/review-edit', '/validation/2',
    '/authoring/clauses', '/authoring/drafts/1/redline',
    '/contracts/1', '/contracts/new', '/authoring/drafts/1', '/settings',
    '/rules', '/reviews',
  ]

  // The three pages somebody reaches from an email, with no account and no
  // application shell around them. They are checked separately because they
  // render outside `.main` and because nobody signs in to reach them — which
  // is also why they were the last screens here still in English: being off
  // the menu, they were invisible both to a reader clicking around and to the
  // check above. The tokens come from scripts/seed_e2e.py.
  const PUBLIC = [
    ['/vendor/e2e-vendor-share-token', '#vendor-locale'],
    ['/contract-action/e2e-contract-action-token', '#contract-action-locale'],
    ['/approve/e2e-approval-token', '#approval-locale'],
  ]

  test('the translated pages have no English left in their own furniture', async ({ page }) => {
    // Headings and column headers only. The cells hold contract data — vendor
    // names, services, file names — which is whatever was typed into them and
    // is not ours to translate.
    //
    // Data that happens to sit in a heading is the exception, and it comes in
    // three shapes: a whole heading (/vendors/1 is titled with the
    // counterparty's name), part of one ("Suggest edits — <the draft's
    // title>"), and a whole subtree (the editor surface, which holds the
    // contract's own headings). All three are marked data-i18n="data" in the
    // markup: a marked element is skipped, anything inside one is skipped, and
    // a marked child is cut out of its parent's text before it is read.
    //
    // It is an attribute rather than a list of paths on purpose — the
    // exemption lives on the thing it applies to, where a reviewer meets it,
    // and exempting a whole page would hide every real regression on it.
    //
    // Two kinds of Latin are not English and never move. An all-capital run is
    // an initialism — AI, CSV, MRR, HHI are written the same way in Hindi, so
    // "AI governance" translates to "AI अभिशासन". A run straight after a dot
    // is a file extension or a domain: "Register file (.xlsx or .csv)" is
    // correctly translated and its extensions are not. English prose carries
    // lowercase and does not begin mid-word after a full stop, so every
    // regression this has caught in practice ("Score", "Audit history", "Two
    // factor authentication") still fails on it.
    //
    // `label`, `strong` and `button` are in the selector as well as the
    // headings. The validation form is ninety per cent labels, and the
    // authoring workspace titles its panes with `strong` rather than a
    // heading — without those two either could revert to English entirely
    // with this still green. Adding `strong` cost exactly one data marker.
    //
    // `button` was added last and was the most expensive omission. The
    // editor's whole formatting bar — forty-odd buttons and their tooltips —
    // sat in English on a page that had been on this list for weeks, because
    // a toolbar is buttons and nothing else, and buttons were not looked at.
    // So did the signing-certificate panel and the session-expiry banner. A
    // control a reader clicks is furniture exactly as a heading is.
    const scan = () => page.evaluate((names) => {
      const out = []
      const DATA = '[data-i18n="data"]'
      const SELECTOR = [
        '.main h2', '.main h3', '.main th', '.main label', '.main strong',
        '.main button', '.main a.btn',
      ].join(', ')
      for (const el of document.querySelectorAll(SELECTOR)) {
        if (el.closest(DATA)) continue          // itself data, or inside some
        const copy = el.cloneNode(true)
        copy.querySelectorAll(DATA).forEach((n) => n.remove())
        let text = copy.textContent || ''
        for (const name of names) text = text.split(name).join(' ')
        // Not English: a run inside snake_case is an identifier, so the
        // "contract" in a hint's "e.g. contract_value, payment_term" is the
        // field key the admin has to type, not a word anybody can translate.
        // Both edges are anchored against letters as well: a bare trailing
        // (?!_) would just backtrack a character and match "contrac".
        const hit = (text.match(/(?<![._A-Za-z])[A-Za-z]{2,}(?![_A-Za-z])/g) || [])
          .filter((w) => w !== w.toUpperCase())
        if (hit.length) out.push(`${el.tagName.toLowerCase()} "${hit.join(' ')}"`)
      }
      return out
    }, PRODUCT_NAMES)

    await login(page)
    await page.locator('#locale-switcher').selectOption('hi')
    const found = []
    for (const path of TRANSLATED) {
      await page.goto(path)
      await page.waitForLoadState('networkidle')
      const words = await scan()
      if (words.length) found.push(`${path}: ${words.join(', ')}`)

      // A tabbed page shows one tab at a time, so landing on it and reading
      // the DOM covers the first tab and nothing else. Admin Settings has
      // seven, six of which would have been invisible to this check — which is
      // to say six of which could revert to English with the suite green.
      // Clicking through is generic rather than a special case for /settings,
      // so the next tabbed page is covered the day it is listed above.
      const tabs = page.locator('.settings-tabs button')
      for (let i = 1; i < await tabs.count(); i += 1) {
        await tabs.nth(i).click()
        await page.waitForLoadState('networkidle')
        const name = (await tabs.nth(i).textContent() || '').trim()
        const onTab = await scan()
        if (onTab.length) found.push(`${path} (${name}): ${onTab.join(', ')}`)
      }
    }
    expect(found, found.join(' | ')).toEqual([])
  })

  test('the pages reached from an email have no English left either', async ({ page }) => {
    // Same rule as above, against the whole card rather than `.main`: these
    // pages have no shell. Each one carries its own switcher, because a
    // counterparty who cannot read the page has no sidebar to reach for and
    // no account whose preference could have been stored.
    const found = []
    for (const [path, switcher] of PUBLIC) {
      await page.goto(path)
      await page.waitForLoadState('networkidle')
      const picker = page.locator(switcher)
      await expect(picker, `${path} has no language switcher`).toBeVisible()
      await picker.selectOption('hi')
      const words = await page.evaluate((names) => {
        const out = []
        const DATA = '[data-i18n="data"]'
        // Wider than the selector above, because these pages have no shell to
        // exclude and every heading, control and row header on them is ours.
        // `th` and `.field-label` are here because the approval page and the
        // renewal page label their rows that way — without them the whole of
        // both pages' left-hand columns was invisible, which a deliberate
        // revert of "Approver" proved before this line existed.
        const SELECTOR = 'h2, h3, th, label, .field-label, strong, button, a.btn'
        for (const el of document.querySelectorAll(SELECTOR)) {
          if (el.closest(DATA)) continue
          if (el.closest('select')) continue        // the switcher names languages in their own
          const copy = el.cloneNode(true)
          copy.querySelectorAll(DATA).forEach((n) => n.remove())
          let text = copy.textContent || ''
          for (const name of names) text = text.split(name).join(' ')
          const hit = (text.match(/(?<![._A-Za-z])[A-Za-z]{2,}(?![_A-Za-z])/g) || [])
            .filter((w) => w !== w.toUpperCase())
          if (hit.length) out.push(`${el.tagName.toLowerCase()} "${hit.join(' ')}"`)
        }
        return out
      }, PRODUCT_NAMES)
      if (words.length) found.push(`${path}: ${words.join(', ')}`)
    }
    expect(found, found.join(' | ')).toEqual([])
  })

  test('translating a filter does not change what it asks the server for', async ({ page }) => {
    // The status and lifecycle filters show a translated word and send the
    // server's own enum name. If the two ever merge, the filter still looks
    // right and quietly returns nothing — the worst kind of failure, because
    // an empty register reads as "no contracts match" rather than as a bug.
    await login(page)
    await page.locator('#locale-switcher').selectOption('hi')
    // The register defaults its status filter to the validated view, so the
    // page already asks for status=VALIDATED before anything is clicked. The
    // first version of this test read that request, which is not the one the
    // click causes — it passed with the bug in place. So: pick a status that
    // is *not* already selected, and read the request that produces.
    await page.goto('/contracts')
    await page.waitForLoadState('networkidle')

    const filtered = page.waitForRequest(
      (r) => r.url().includes('/api/contracts?') && r.url().includes('status='),
      { timeout: 10_000 },
    )
    await page.locator('.multiselect-btn').first().click()
    await page.getByText('अस्वीकृत', { exact: true }).first().click()   // status.REJECTED

    // It is a multi-select, so the parameter repeats — reading only the first
    // one finds the status that was already there and never looks at the one
    // just clicked.
    const url = decodeURIComponent((await filtered).url())
    const sent = [...url.matchAll(/status=([^&]*)/g)].map((m) => m[1])
    expect(sent, 'the newly picked status never reached the request').toContain('REJECTED')
    for (const value of sent) {
      // Enum names only: uppercase and underscores.
      expect(value, `sent "${value}" — the label, not the enum`).toMatch(/^[A-Z_]+$/)
    }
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
