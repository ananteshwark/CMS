import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { CATALOGUES, LOCALES, formatters, isSupported, translate } from './index'

const SRC = new URL('..', import.meta.url).pathname

/**
 * The catalogues are a contract between the call sites and the translations,
 * and a contract nobody checks is a wish. These tests are what make a key a
 * key rather than a hopeful string.
 *
 * The expensive failure is silent: a key that exists in English and not in
 * Hindi does not crash, it just quietly serves English to somebody who asked
 * for Hindi — on one screen, in one place, for as long as it takes a person to
 * notice and report it.
 */
describe('catalogues', () => {
  const en = CATALOGUES.en

  it('offers every listed locale and nothing else', () => {
    for (const { code } of LOCALES) {
      expect(isSupported(code), `${code} is offered but has no catalogue`).toBe(true)
    }
    const listed = LOCALES.map((l) => l.code).sort()
    expect(Object.keys(CATALOGUES).sort()).toEqual(listed)
  })

  it.each(Object.keys(CATALOGUES).filter((c) => c !== 'en'))(
    '%s translates every English key and invents none',
    (code) => {
      const other = CATALOGUES[code]
      const missing = Object.keys(en).filter((k) => !(k in other))
      expect(missing, `${code} is missing: ${missing.join(', ')}`).toEqual([])
      // A key here and not in English is a leftover from a renamed key: dead
      // weight that looks like coverage.
      const extra = Object.keys(other).filter((k) => !(k in en))
      expect(extra, `${code} has keys English does not: ${extra.join(', ')}`).toEqual([])
    },
  )

  it.each(Object.keys(CATALOGUES))('%s keeps the same shape as English', (code) => {
    const cat = CATALOGUES[code]
    for (const [key, value] of Object.entries(en)) {
      const mine = cat[key]
      if (mine === undefined) continue // reported by the test above
      expect(typeof mine, `${code}.${key} should be ${typeof value}`).toBe(typeof value)
      if (value && typeof value === 'object') {
        // A plural entry without `other` has no fallback for the forms this
        // language does not spell out.
        expect(mine.other, `${code}.${key} has no "other" form`).toBeTruthy()
      }
    }
  })

  it.each(Object.keys(CATALOGUES))('%s uses the same placeholders as English', (code) => {
    const cat = CATALOGUES[code]
    const names = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    for (const [key, value] of Object.entries(en)) {
      const mine = cat[key]
      if (mine === undefined) continue
      const forms = typeof value === 'object'
        ? Object.keys(value).filter((f) => f in mine)
        : [null]
      for (const form of forms) {
        const source = form ? value[form] : value
        const target = form ? mine[form] : mine
        // A translation that drops {term} renders a sentence with a hole in
        // it; one that invents {name} renders the braces to the reader.
        expect(names(target), `${code}.${key}${form ? `.${form}` : ''}`)
          .toEqual(names(source))
      }
    }
  })
})

describe('translate', () => {
  it('returns the locale’s text', () => {
    expect(translate('en', 'nav.contracts')).toBe('Contracts')
    expect(translate('hi', 'nav.contracts')).toBe('अनुबंध')
  })

  it('falls back to English rather than to the key', () => {
    // The fallback only runs for a key English has and this locale does not,
    // which the completeness test above forbids committing. So the case has to
    // be built here — asserting on any real key would pass because Hindi has
    // it, proving nothing about the fallback. It matters the moment somebody
    // adds an English string and has not translated it yet, which is every
    // change to this application until the catalogues are complete.
    const key = 'test.only.in.english'
    CATALOGUES.en[key] = 'Not translated yet'
    try {
      expect(translate('hi', key)).toBe('Not translated yet')
    } finally {
      delete CATALOGUES.en[key]
    }
    // A key in no catalogue at all is a bug; showing the key is how it gets
    // noticed rather than shipped.
    expect(translate('hi', 'no.such.key.anywhere')).toBe('no.such.key.anywhere')
  })

  it('fills in placeholders and leaves unknown ones alone', () => {
    expect(translate('en', 'search.seeAll', { term: 'acme' }))
      .toBe('See all contract results for “acme” →')
    // Better a visible {term} than a sentence that silently lost its subject.
    expect(translate('en', 'search.seeAll')).toContain('{term}')
  })

  it('picks the plural form the language actually uses', () => {
    expect(translate('en', 'search.vendorContracts', { count: 1 })).toBe('1 contract')
    expect(translate('en', 'search.vendorContracts', { count: 4 })).toBe('4 contracts')
    expect(translate('en', 'search.vendorContracts', { count: 0 })).toBe('0 contracts')
  })
})

describe('formatters', () => {
  it('formats numbers in the reader’s locale', () => {
    // Indian digit grouping is 1,00,000 — not 100,000. Twenty-six call sites
    // had en-IN hardcoded, which was right for one reader and wrong for the
    // next.
    expect(formatters('en-IN').number(100000)).toBe('1,00,000')
    expect(formatters('en-US').number(100000)).toBe('100,000')
  })

  it('does not turn missing values into NaN or Invalid Date', () => {
    const f = formatters('en')
    expect(f.number(null)).toBe('—')
    expect(f.number('')).toBe('—')
    expect(f.date(null)).toBe('—')
    expect(f.date('not a date')).toBe('not a date')
    expect(f.currency(null)).toBe('—')
  })

  it('formats currency with the contract’s own currency', () => {
    expect(formatters('en-IN').currency(1234, 'INR')).toContain('1,234')
    expect(formatters('en-US').currency(1234, 'USD')).toContain('$')
  })
})

describe('call sites', () => {
  // Walk the source rather than trusting that every key was added to the
  // catalogue. A t('...') for a key nobody wrote down renders the key.
  function jsFiles(dir) {
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...jsFiles(path))
      else if (/\.jsx?$/.test(entry.name) && !/\.test\.jsx?$/.test(entry.name)) out.push(path)
    }
    return out
  }

  // Comments explain the call, they do not make one. Without this the example
  // in the module's own doc comment counts as a missing key.
  function stripComments(text) {
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  }

  it('every t() key in the source exists in the English catalogue', () => {
    const used = new Map()
    for (const file of jsFiles(SRC)) {
      const text = stripComments(readFileSync(file, 'utf8'))
      for (const m of text.matchAll(/\bt\(\s*'([\w.]+)'/g)) {
        if (!used.has(m[1])) used.set(m[1], file.replace(SRC, ''))
      }
    }
    expect(used.size, 'no t() calls found — has the matcher gone stale?')
      .toBeGreaterThan(0)
    const unknown = [...used.entries()].filter(([key]) => !(key in CATALOGUES.en))
    expect(unknown.map(([k, f]) => `${k} (${f})`), 'keys with no English entry')
      .toEqual([])
  })
})
