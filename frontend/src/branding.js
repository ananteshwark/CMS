import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState } from 'react'

/**
 * What this deployment calls itself, and the mark it puts on the interface.
 *
 * Fetched from `/api/branding`, which is public, because the sign-in page is
 * the first thing anybody sees and the one screen that most needs to say whose
 * system this is. A brand that only appeared after authentication would be
 * missing from exactly the place it was asked for.
 *
 * **A configured name is not translated.** `app.name` in the catalogues is the
 * product's own generic name and is rightly rendered in the reader's language;
 * a brand is a name, and "Acme Contracts" is Acme Contracts in Hindi too. So
 * what this provides is an *override* — empty when unset, at which point the
 * caller falls back to `t('app.name')` and gets the translated default.
 *
 * Nothing here blocks the first render. The brand arrives a beat after the page
 * does and swaps in; making the whole application wait on it would mean a blank
 * screen whenever the request is slow, in exchange for avoiding one frame of
 * the default name.
 *
 * Shaped like `i18n/index.js`, down to `createElement` instead of JSX: the two
 * modules do the same job — a context, a provider and the hooks that read it —
 * and this one is a `.js` file for the same reason that one is.
 */

const BrandContext = createContext(null)

const EMPTY = { name: '', shortName: '', hasLogo: false, version: '' }

/** The logo's URL, carrying the version so a replacement is seen at once. */
export function logoUrl(brand, which = 'logo') {
  if (!brand?.hasLogo) return null
  return `/api/branding/logo?which=${which}&v=${encodeURIComponent(brand.version || '')}`
}

export function BrandProvider({ children }) {
  const [brand, setBrand] = useState(EMPTY)
  // A counter rather than an imperative load(), so the fetch lives in the
  // effect where the stale guard can drop a response that lost a race to a
  // newer one — the same shape LetterheadSettings uses.
  const [reloads, setReloads] = useState(0)
  const reload = useCallback(() => setReloads((n) => n + 1), [])

  useEffect(() => {
    let cancelled = false
    // Deliberately not the `api` helper: that one redirects to the sign-in page
    // on a 401, and this runs *on* the sign-in page.
    fetch('/api/branding', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return
        setBrand({
          name: data.name || '',
          shortName: data.short_name || '',
          hasLogo: Boolean(data.has_logo),
          version: data.version || '',
        })
      })
      // An unbranded interface is a working interface. A deployment that has
      // never set a brand is the common case and looks identical to this, so
      // there is nothing to report and nothing for a reader to do about it.
      .catch(() => {})
    return () => { cancelled = true }
  }, [reloads])

  // The tab icon follows the logo. Without one the tab keeps whatever the
  // browser defaults to, which is the same nothing it had before this existed.
  useEffect(() => {
    const href = logoUrl(brand, 'favicon')
    if (!href) return undefined
    const link = document.createElement('link')
    link.rel = 'icon'
    link.type = 'image/png'
    link.href = href
    document.head.appendChild(link)
    return () => { link.remove() }
  }, [brand])

  const value = useMemo(() => ({ ...brand, reload }), [brand, reload])
  return createElement(BrandContext.Provider, { value }, children)
}

/** `{ name, shortName, hasLogo, version, reload }`. Names are '' when unset. */
export function useBrand() {
  return useContext(BrandContext) ?? { ...EMPTY, reload: () => {} }
}
