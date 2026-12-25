import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState } from 'react'

import en from './en.json'
import hi from './hi.json'

/**
 * Translation for the application, without a dependency.
 *
 * `react-i18next` would do this and more, but "more" is the problem: it is
 * another package to vendor into an air-gapped bundle, and almost all of what
 * it adds — plural rules, date and number formatting, locale negotiation — the
 * browser has had built in for years as `Intl`. What is left is a lookup, an
 * interpolation and a React context, which is this file.
 *
 * The parts worth knowing:
 *
 * - **Keys are names, not English.** `t('nav.contracts')`, not
 *   `t('Contracts')`. Using the English as the key reads better at the call
 *   site and then silently unsets every translation the day somebody fixes a
 *   typo in it. A name is a contract between the call site and the catalogue,
 *   and `i18n.test.js` checks both ends of it.
 * - **English is the source.** A key missing from another catalogue falls back
 *   to English, because a reader who meets an English word understands less
 *   than they would have; a reader who meets `nav.contracts` understands
 *   nothing and thinks the application is broken.
 * - **Plurals come from `Intl.PluralRules`**, so a language with six plural
 *   forms gets six. English has two and Hindi has two, but the next catalogue
 *   may not, and hand-rolled `n === 1` logic would have to be found and fixed
 *   in every call site on that day.
 */

export const CATALOGUES = { en, hi }

// What the switcher offers, each named in its own language — a reader looking
// for Hindi is looking for "हिन्दी", not for "Hindi".
export const LOCALES = [
  { code: 'en', name: 'English' },
  { code: 'hi', name: 'हिन्दी' },
]

const STORAGE_KEY = 'cms_locale'
const FALLBACK = 'en'

export function isSupported(code) {
  return Object.prototype.hasOwnProperty.call(CATALOGUES, code)
}

/** The locale to start in: what was chosen before, else what the browser asks
 *  for, else English. */
export function initialLocale() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved && isSupported(saved)) return saved
  } catch { /* private window, blocked storage — fall through */ }
  for (const tag of (navigator.languages || [navigator.language || ''])) {
    const base = String(tag).split('-')[0].toLowerCase()
    if (isSupported(base)) return base
  }
  return FALLBACK
}

function lookup(locale, key) {
  const entry = CATALOGUES[locale]?.[key]
  if (entry !== undefined) return entry
  const fallback = CATALOGUES[FALLBACK]?.[key]
  if (fallback !== undefined) return fallback
  // A key with no entry anywhere is a bug, not a display problem. It is loud
  // in development and harmless in production, where showing the key would be
  // worse than showing nothing useful.
  if (import.meta.env?.DEV) console.warn(`[i18n] no entry for "${key}"`)
  return key
}

function interpolate(text, vars) {
  if (!vars) return text
  return text.replace(/\{(\w+)\}/g, (whole, name) => (
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
  ))
}

/**
 * Translate `key` in `locale`.
 *
 * `vars.count` selects a plural form when the catalogue entry is an object of
 * them, and is also available to the text as `{count}`.
 */
export function translate(locale, key, vars) {
  const entry = lookup(locale, key)
  if (entry && typeof entry === 'object') {
    const count = Number(vars?.count)
    const form = Number.isFinite(count)
      ? new Intl.PluralRules(locale).select(count)
      : 'other'
    // `other` always exists; a catalogue missing it fails the tests.
    return interpolate(entry[form] ?? entry.other ?? '', vars)
  }
  return interpolate(entry, vars)
}

/** Date, number and currency in the reader's locale rather than in en-IN,
 *  which 26 call sites had hardcoded. */
export function formatters(locale) {
  return {
    date(value, options) {
      if (!value) return '—'
      const d = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(d.getTime())) return String(value)
      return d.toLocaleDateString(locale, options)
    },
    dateTime(value, options) {
      if (!value) return '—'
      const d = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(d.getTime())) return String(value)
      return d.toLocaleString(locale, options)
    },
    number(value, options) {
      if (value === null || value === undefined || value === '') return '—'
      const n = Number(value)
      return Number.isFinite(n) ? n.toLocaleString(locale, options) : String(value)
    },
    currency(value, code = 'INR', options) {
      if (value === null || value === undefined || value === '') return '—'
      const n = Number(value)
      if (!Number.isFinite(n)) return String(value)
      return n.toLocaleString(locale, { style: 'currency', currency: code, ...options })
    },
  }
}

const I18nContext = createContext(null)

export function I18nProvider({ children }) {
  const [locale, setLocaleState] = useState(initialLocale)

  const setLocale = useCallback((code) => {
    if (!isSupported(code)) return
    setLocaleState(code)
    try { localStorage.setItem(STORAGE_KEY, code) } catch { /* not fatal */ }
  }, [])

  useEffect(() => {
    // Screen readers pick their pronunciation from this, so it has to follow
    // the switcher rather than sit at whatever index.html was built with.
    document.documentElement.lang = locale
  }, [locale])

  const value = useMemo(() => ({
    locale,
    setLocale,
    t: (key, vars) => translate(locale, key, vars),
    fmt: formatters(locale),
  }), [locale, setLocale])

  return createElement(I18nContext.Provider, { value }, children)
}

export function useI18n() {
  const ctx = useContext(I18nContext)
  if (!ctx) {
    // Outside a provider — a test rendering one component on its own, say.
    // Translating in English beats throwing.
    return {
      locale: FALLBACK,
      setLocale: () => {},
      t: (key, vars) => translate(FALLBACK, key, vars),
      fmt: formatters(FALLBACK),
    }
  }
  return ctx
}

/** `const t = useT()` where only the text is wanted. */
export function useT() {
  return useI18n().t
}
