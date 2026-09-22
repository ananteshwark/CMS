import { useEffect, useRef, useState } from 'react'

import { useI18n } from '../i18n'

/**
 * Lightweight multi-select dropdown (checkbox list in a popover).
 *
 * Props:
 *  - options: array of { value, label } (or plain strings)
 *  - value:   array of selected values
 *  - onChange(nextArray)
 *  - allLabel: text shown when nothing is selected (e.g. "All statuses")
 *  - noun:    what is being selected, for the "Statuses · 3 selected" form.
 *             Defaults to allLabel. This used to be `allLabel` with a leading
 *             "All " stripped by a regular expression, which is a fact about
 *             English word order and produced "सभी स्थितियाँ · 3" in Hindi.
 */
export default function MultiSelect({ options, value, onChange, allLabel = null, noun = null }) {
  const { t, fmt } = useI18n()
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  const opts = (options || []).map((o) => (typeof o === 'object' ? o : { value: o, label: o }))
  const selected = value || []

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  function toggle(v) {
    onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v])
  }

  const empty = allLabel ?? t('ms.all')
  const label = selected.length === 0
    ? empty
    : selected.length === 1
      ? (opts.find((o) => String(o.value) === String(selected[0]))?.label ?? selected[0])
      : `${noun ?? empty} · ${t('ms.nSelected', { count: selected.length })}`

  return (
    <div className="multiselect" ref={ref}>
      <button type="button" className="secondary multiselect-btn" onClick={() => setOpen((o) => !o)}
              title={selected.length ? t('ms.nSelected', { count: selected.length }) : empty}>
        <span className="multiselect-label">{label}</span>
        <span aria-hidden style={{ marginLeft: 6, opacity: 0.7 }}>▾</span>
      </button>
      {open && (
        <div className="multiselect-menu">
          <div className="multiselect-actions">
            <button type="button" className="secondary" style={{ padding: '2px 8px' }}
                    onClick={() => onChange([])} disabled={selected.length === 0}>{t('action.clear')}</button>
            <span className="hint">
              {t('common.of', { shown: fmt.number(selected.length), total: fmt.number(opts.length) })}
            </span>
          </div>
          <div className="multiselect-list">
            {opts.map((o) => (
              <label key={String(o.value)} className="multiselect-item">
                <input type="checkbox" checked={selected.map(String).includes(String(o.value))}
                       onChange={() => toggle(o.value)} />
                <span>{o.label}</span>
              </label>
            ))}
            {opts.length === 0 && <p className="hint" style={{ padding: 6 }}>{t('ms.noOptions')}</p>}
          </div>
        </div>
      )}
    </div>
  )
}
