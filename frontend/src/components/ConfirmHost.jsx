import { useEffect, useRef, useState } from 'react'
import Modal from './Modal'

// Renders the confirm dialog requested via confirmDialog(). The dialog
// behaviour every dialog needs — Escape closes, focus moves in and comes back,
// Tab stays inside — lives in <Modal>. What is specific to a confirmation is
// here: Enter confirms, and focus lands on the confirm button (or on the text
// box when there is one to fill in).
export default function ConfirmHost() {
  const [req, setReq] = useState(null)   // { message, opts, resolve }
  const [text, setText] = useState('')
  const btnRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => {
    const onConfirm = (e) => {
      setText(e.detail.opts?.default || '')
      setReq(e.detail)
    }
    window.addEventListener('cms:confirm', onConfirm)
    return () => window.removeEventListener('cms:confirm', onConfirm)
  }, [])

  useEffect(() => {
    if (!req) return
    const el = req.opts?.prompt ? inputRef.current : btnRef.current
    if (el) el.focus()
  }, [req])

  if (!req) return null
  const { message, opts, resolve } = req
  const isPrompt = !!opts.prompt
  const finish = (ok) => {
    setReq(null)
    resolve(isPrompt ? (ok ? text : null) : ok)
  }
  const onKey = (e) => {
    if (e.key === 'Enter' && !isPrompt) { e.preventDefault(); finish(true) }
  }

  return (
    <Modal onClose={() => finish(false)} role={isPrompt ? 'dialog' : 'alertdialog'}
           label={opts.title || 'Confirm'} style={{ maxWidth: 440 }} onKeyDown={onKey}>
      <>
        {opts.title && <h3 style={{ marginTop: 0 }}>{opts.title}</h3>}
        <p style={{ marginTop: opts.title ? 0 : 4 }}>{message}</p>
        {isPrompt && (
          <input ref={inputRef} value={text} onChange={(e) => setText(e.target.value)}
            placeholder={opts.placeholder || ''}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); finish(true) } }} />
        )}
        <div className="toolbar" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
          <button className="secondary" onClick={() => finish(false)}>{opts.cancelLabel || 'Cancel'}</button>
          <button ref={btnRef} className={opts.danger ? 'danger' : ''}
            disabled={isPrompt && opts.required && !text.trim()} onClick={() => finish(true)}>
            {opts.confirmLabel || 'Confirm'}
          </button>
        </div>
      </>
    </Modal>
  )
}
