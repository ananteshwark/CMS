import { logoUrl, useBrand } from '../branding'

/**
 * The deployment's logo, or the placeholder that stands in its place.
 *
 * The slot is never empty. An interface that shows a logo only once somebody
 * has uploaded one looks broken until they do, and — worse — gives an
 * administrator no way to find out that a logo is something this system
 * accepts. The placeholder is the advertisement for the setting: it is visibly
 * a stand-in, so the question "can we put ours there?" asks itself.
 *
 * It is drawn rather than shipped as a file because an air-gapped bundle should
 * not carry an image it can compute, and because `currentColor` lets it take
 * the surrounding text colour — which is what keeps it legible in the dark
 * theme without a second asset.
 */

function Placeholder({ size, title }) {
  return (
    <svg className="brand-mark brand-mark-placeholder"
         width={size} height={size} viewBox="0 0 24 24"
         role="img" aria-label={title}
         fill="none" stroke="currentColor" strokeWidth="1.5"
         strokeLinecap="round" strokeLinejoin="round">
      {/* A sheet with a corner turned and a signature line: the thing this
          system is about, at a size that still reads at 20px. */}
      <path d="M14.5 2.5H6.5a1.5 1.5 0 0 0-1.5 1.5v16a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V7z" />
      <path d="M14.5 2.5V7H19" />
      <path d="M8.5 16.5c1.2-1.6 2-1.6 2.6 0 .6 1.6 1.4 1.6 2.6 0" />
    </svg>
  )
}

/**
 * `size` is the height in CSS pixels; a logo keeps its own aspect ratio up to
 * `maxWidth`, so a wide mark does not push the navigation off the sidebar.
 */
export default function BrandMark({ size = 28, maxWidth = 160, title }) {
  const brand = useBrand()
  const src = logoUrl(brand)
  // The name if there is one, else whatever the caller passes — which is the
  // application's own translated name.
  const label = brand.name || title || ''

  if (!src) return <Placeholder size={size} title={label} />

  return (
    <img className="brand-mark" src={src} alt={label}
         style={{ height: size, maxWidth, width: 'auto', objectFit: 'contain' }} />
  )
}
