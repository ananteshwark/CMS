import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useBrand } from '../branding'
import { useT } from '../i18n'
import { pageName } from '../pageNames'

/**
 * Tells somebody who cannot see the screen that the page changed.
 *
 * A full page load announces itself: the browser reads the new title and puts
 * focus at the top of the document. A single-page application does neither —
 * the URL changes, React swaps the content, and for a screen-reader user
 * nothing happened at all. Focus stays on the link that was just activated,
 * inside a navigation list that is now describing a page that is gone.
 *
 * So on every navigation this does what the browser would have: sets the
 * document title, moves focus to the main region, and announces the page name
 * in a polite live region for the readers that do not announce a focus move.
 *
 * The first render is skipped deliberately. On a real page load the browser has
 * already done all three, and repeating them steals focus from anybody who
 * started typing before the application finished mounting.
 */
export default function RouteAnnouncer() {
  const t = useT()
  const { name: brandName } = useBrand()
  const { pathname } = useLocation()
  const [announcement, setAnnouncement] = useState('')
  const first = useRef(true)

  useEffect(() => {
    const name = pageName(pathname)
    // The tab says which page, then whose system. The brand overrides the
    // application's own name when one is set, and is not translated.
    document.title = `${name} · ${brandName || t('app.name')}`
    if (first.current) {
      first.current = false
      return
    }
    setAnnouncement(name)
    const main = document.getElementById('main')
    if (main) main.focus({ preventScroll: true })
    // `t` and the brand are here so the title follows a language switch and a
    // rebrand. Neither announces or moves focus on its own: that is what the
    // first-render guard above is for, and a locale change is not navigation.
  }, [pathname, brandName, t])

  return (
    <div
      aria-live="polite"
      aria-atomic="true"
      // Announced, never shown. `display: none` would take it out of the
      // accessibility tree too, so it has to be clipped rather than hidden.
      style={{
        position: 'absolute', width: 1, height: 1, margin: -1, padding: 0,
        overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0,
      }}
    >
      {announcement}
    </div>
  )
}
