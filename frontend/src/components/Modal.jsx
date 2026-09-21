import { useCallback, useEffect, useRef } from 'react'

// What counts as focusable when the dialog opens and when Tab wraps around.
const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])', 'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
].join(',')

/**
 * A dialog that can be closed without a mouse.
 *
 * Every dialog in this application was a bare `<div className="modal-backdrop">`
 * with a click handler, and exactly one of the twenty-nine handled Escape. For
 * anybody working from the keyboard the other twenty-eight opened and then had
 * to be escaped by reloading the page — the dialog took focus nowhere, Tab
 * wandered off behind it into the page underneath, and nothing dismissed it.
 *
 * Four behaviours make a dialog usable, and they are here rather than at each
 * call site because twenty-nine copies of them would drift apart within a
 * release:
 *
 * - **Escape closes it.** WCAG 2.1.2: whatever can be opened must be closable
 *   from the keyboard.
 * - **Focus moves in.** Otherwise focus stays on the button that opened the
 *   dialog, behind the backdrop, and a screen reader goes on reading the page
 *   the reader cannot see.
 * - **Tab stays inside**, wrapping at both ends. A dialog you can Tab out of
 *   is one where the next Enter presses a button nobody can see.
 * - **Focus goes back** to whatever opened it, so the keyboard does not jump to
 *   the top of the page each time a dialog closes.
 *
 * Clicking the backdrop still closes it, now by checking the click landed on
 * the backdrop itself rather than by having the dialog stop propagation. That
 * removes a click handler from an element nobody clicks — which is what the
 * accessibility linting was objecting to, and it was right: a handler there
 * says the dialog is interactive when it is a container.
 */
export default function Modal({
  onClose, label, labelledBy, role = 'dialog', style, className = '', children,
  onKeyDown: onExtraKey,
}) {
  const dialogRef = useRef(null)
  const openerRef = useRef(null)

  const close = useCallback(() => { if (onClose) onClose() }, [onClose])

  useEffect(() => {
    openerRef.current = document.activeElement
    const node = dialogRef.current
    if (node) {
      const first = node.querySelector(FOCUSABLE)
      // The dialog itself is the fallback, so focus never stays outside it.
      ;(first || node).focus({ preventScroll: true })
    }
    return () => {
      const opener = openerRef.current
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [])

  function onKeyDown(e) {
    // The dialog's own keys first, then whatever this particular dialog wants
    // — a confirmation takes Enter, for instance. Passing it in beats wrapping
    // the children in a div, which would put a key handler on an element that
    // is not interactive and is exactly what the linting objects to.
    if (onExtraKey) onExtraKey(e)
    if (e.defaultPrevented) return
    if (e.key === 'Escape') {
      e.stopPropagation()
      close()
      return
    }
    if (e.key !== 'Tab') return
    const node = dialogRef.current
    if (!node) return
    const items = [...node.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null)
    if (items.length === 0) {
      e.preventDefault()
      return
    }
    const first = items[0]
    const last = items[items.length - 1]
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  return (
    // The backdrop is scenery: role="presentation" says so, and the click is
    // taken only when it lands on the backdrop itself.
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget) close() }}
    >
      <div
        ref={dialogRef}
        className={`modal${className ? ` ${className}` : ''}`}
        role={role}
        aria-modal="true"
        aria-label={labelledBy ? undefined : label}
        aria-labelledby={labelledBy}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        style={style}
      >
        {children}
      </div>
    </div>
  )
}
