import { useCallback, useState } from 'react'
import { api } from '../api'

// How much of the surrounding sentence to show beside a proposed removal. A
// span out of context cannot be judged — "Anil Kumar" might be the signatory or
// the name of a product.
const CONTEXT = 60

function context(text, span) {
  const before = text.slice(Math.max(0, span.start - CONTEXT), span.start)
  const after = text.slice(span.end, span.end + CONTEXT)
  return [before.replace(/\s+/g, ' '), after.replace(/\s+/g, ' ')]
}

/**
 * Prepare a copy of this contract that can be handed to somebody outside.
 *
 * Detection proposes and a person decides — every span is shown in its sentence
 * with a tick beside it, because an automatic redaction that silently misses a
 * name is worse than none: it gets trusted. The copy is built from the text
 * with the approved spans replaced, not from the original file with rectangles
 * drawn over it, so there is nothing underneath to recover.
 */
export default function RedactionPanel({ srNo }) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(null)
  const [approved, setApproved] = useState(new Set())
  const [terms, setTerms] = useState('')
  const [categories, setCategories] = useState(null)   // null = all
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const run = useCallback(async () => {
    setError(null); setBusy(true)
    try {
      const body = {
        terms: terms.split('\n').map((t) => t.trim()).filter(Boolean),
      }
      if (categories) body.categories = [...categories]
      const data = await api.post(`/contracts/${srNo}/redaction/preview`, body)
      setPreview(data)
      // Everything proposed starts ticked: the reviewer's job is to spot what
      // should stay, which is the smaller and easier list.
      setApproved(new Set(data.spans.map((_, i) => i)))
    } catch (e) { setError(e.message); setPreview(null) } finally { setBusy(false) }
  }, [srNo, terms, categories])

  function toggle(i) {
    const next = new Set(approved)
    if (next.has(i)) next.delete(i); else next.add(i)
    setApproved(next)
  }

  function toggleCategory(key) {
    const all = new Set((preview?.categories || []).map((c) => c.key))
    const current = categories ? new Set(categories) : all
    if (current.has(key)) current.delete(key); else current.add(key)
    setCategories(current)
  }

  async function produce() {
    if (!reason.trim()) { setError('Say what this copy is for.'); return }
    setError(null); setBusy(true)
    try {
      const spans = preview.spans
        .filter((_, i) => approved.has(i))
        .map((s) => ({ start: s.start, end: s.end, category: s.category }))
      await api.download(
        `/contracts/${srNo}/redaction`,
        `contract-${srNo}-redacted.pdf`,
        { method: 'POST', body: { spans, reason: reason.trim() } },
      )
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  if (!open) {
    return (
      <div className="card" style={{ marginTop: 16 }}>
        <h3 style={{ marginTop: 0 }}>Redacted copy</h3>
        <p className="hint">
          Prepare a version of this contract to give to an auditor, an insurer or
          the other side — with the pricing, the people or anything else you pick
          taken out. The copy is built from the text, so the removed words are
          not in the file to be recovered.
        </p>
        <button className="secondary" onClick={() => { setOpen(true); run() }}>
          Prepare a redacted copy
        </button>
      </div>
    )
  }

  const shown = preview?.spans || []

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="toolbar" style={{ margin: 0 }}>
        <h3 style={{ margin: 0 }}>Redacted copy</h3>
        <span className="spacer" />
        <button className="secondary" onClick={() => setOpen(false)}>Close</button>
      </div>
      {error && <div className="error">{error}</div>}

      <div style={{ marginTop: 10 }}>
        <div className="hint">Look for:</div>
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 4 }}>
          {(preview?.categories || []).map((c) => (
            <label key={c.key} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox"
                     checked={categories ? categories.has(c.key) : true}
                     onChange={() => toggleCategory(c.key)} />
              {c.label}
            </label>
          ))}
        </div>
      </div>

      <div style={{ marginTop: 10 }}>
        <label htmlFor={`terms-${srNo}`}>
          Also remove these words <span className="hint">(one per line)</span>
        </label>
        <textarea id={`terms-${srNo}`} rows={3} value={terms}
                  onChange={(e) => setTerms(e.target.value)}
                  placeholder={'Acme Radiology\nProject Bluebird'} />
      </div>

      <div className="toolbar" style={{ marginTop: 8 }}>
        <button className="secondary" disabled={busy} onClick={run}>
          {busy ? 'Looking…' : 'Find again'}
        </button>
        <span className="hint">
          {shown.length} passage{shown.length === 1 ? '' : 's'} proposed,
          {' '}{approved.size} ticked to remove.
        </span>
      </div>

      {shown.length > 0 && (
        <table className="grid" style={{ marginTop: 10 }}>
          <thead>
            <tr><th style={{ width: 40 }}>Out</th><th style={{ width: 120 }}>Kind</th><th>In the document</th></tr>
          </thead>
          <tbody>
            {shown.map((span, i) => {
              const [before, after] = context(preview.text, span)
              return (
                <tr key={`${span.start}-${span.end}`}>
                  <td>
                    <input type="checkbox" checked={approved.has(i)}
                           aria-label={`Remove ${span.text}`}
                           onChange={() => toggle(i)} />
                  </td>
                  <td className="hint">{span.category}</td>
                  <td>
                    <span className="hint">…{before}</span>
                    <mark>{span.text}</mark>
                    <span className="hint">{after}…</span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      {preview && shown.length === 0 && (
        <p className="hint" style={{ marginTop: 10 }}>
          Nothing matched. Add the words you want removed above, or produce the
          full text as a marked copy.
        </p>
      )}

      <div className="toolbar" style={{ marginTop: 12, alignItems: 'flex-end' }}>
        <div style={{ flex: 1 }}>
          <label htmlFor={`reason-${srNo}`}>What is this copy for?</label>
          <input id={`reason-${srNo}`} value={reason}
                 onChange={(e) => setReason(e.target.value)}
                 placeholder="Sent to the insurer for the renewal" />
          <span className="hint">
            It is printed on the copy and recorded in the audit log.
          </span>
        </div>
        <button disabled={busy || !preview} onClick={produce}>
          Produce the copy
        </button>
      </div>
    </div>
  )
}
