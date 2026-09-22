import { useEffect, useState } from 'react'

import { useT } from '../i18n'

// Listens for `cms:toast` events (emitted by the api layer and callers) and
// shows transient, dismissible toasts. Deduplicates identical rapid messages.
export default function ToastHost() {
  const t = useT()
  const [toasts, setToasts] = useState([])

  useEffect(() => {
    let seq = 0
    const onToast = (e) => {
      const { kind = 'info', message } = e.detail || {}
      if (!message) return
      setToasts((cur) => {
        if (cur.some((toast) => toast.message === message)) return cur  // dedupe
        const id = ++seq
        setTimeout(() => setToasts((c) => c.filter((toast) => toast.id !== id)), 6000)
        return [...cur, { id, kind, message }]
      })
    }
    window.addEventListener('cms:toast', onToast)
    return () => window.removeEventListener('cms:toast', onToast)
  }, [])

  if (toasts.length === 0) return null
  return (
    <div className="toast-host" role="status" aria-live="polite">
      {/* The message is whatever raised the toast — usually the server. */}
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.kind}`}>
          <span>{toast.message}</span>
          <button aria-label={t('toast.dismiss')}
                  onClick={() => setToasts((c) => c.filter((x) => x.id !== toast.id))}>×</button>
        </div>
      ))}
    </div>
  )
}
