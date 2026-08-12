import { useEffect, useRef, useState } from 'react'

// Renders the accessible confirm dialog requested via confirmDialog(). Focus is
// moved to the confirm button on open and returned to the trigger on close;
// Escape cancels, Enter confirms.
export default function ConfirmHost() {
  const [req, setReq] = useState(null)   // { message, opts, resolve }
  const btnRef = useRef(null)
  const triggerRef = useRef(null)

  useEffect(() => {
    const onConfirm = (e) => {
      triggerRef.current = document.activeElement
      setReq(e.detail)
    }
    window.addEventListener('cms:confirm', onConfirm)
    return () => window.removeEventListener('cms:confirm', onConfirm)
  }, [])

  useEffect(() => {
    if (req && btnRef.current) btnRef.current.focus()
  }, [req])

  if (!req) return null
  const { message, opts, resolve } = req
  const finish = (val) => {
    setReq(null)
    resolve(val)
    if (triggerRef.current && triggerRef.current.focus) setTimeout(() => triggerRef.current.focus(), 0)
  }
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); finish(false) }
    if (e.key === 'Enter') { e.preventDefault(); finish(true) }
  }

  return (
    <div className="modal-backdrop" onClick={() => finish(false)} onKeyDown={onKey}>
      <div className="modal" role="alertdialog" aria-modal="true" aria-label={opts.title || 'Confirm'}
        onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420 }}>
        {opts.title && <h3 style={{ marginTop: 0 }}>{opts.title}</h3>}
        <p style={{ marginTop: opts.title ? 0 : 4 }}>{message}</p>
        <div className="toolbar" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
          <button className="secondary" onClick={() => finish(false)}>{opts.cancelLabel || 'Cancel'}</button>
          <button ref={btnRef} className={opts.danger ? 'danger' : ''} onClick={() => finish(true)}>
            {opts.confirmLabel || 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  )
}
