import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { confirmDialog } from '../confirm'

// Labels for the terms that flow down from a master agreement, in the words the
// register uses for them elsewhere.
const TERM_LABELS = {
  signing_entity: 'Signing entity',
  vendor_name_raw: 'Vendor',
  vendor_address: 'Vendor address',
  currency: 'Currency',
  payment_term: 'Payment terms',
  notice_period: 'Notice period',
  iks_signing_authority: 'Our signatory',
  vendor_signing_authority: 'Vendor signatory',
}

function money(amount, currency) {
  if (amount == null) return '—'
  return `${currency || ''} ${Number(amount).toLocaleString()}`.trim()
}

/**
 * Where this contract sits: what it operates under, what operates under it,
 * which of its terms come from the master, and what the branch commits.
 *
 * The inherited terms are the point. An SOW rarely restates the master's
 * payment terms, so reading the SOW alone tells you nothing about them — and a
 * value shown without saying it came from the master is worse than not showing
 * it, because the reader assumes the document in front of them says it.
 */
export default function ContractHierarchy({ srNo, canEdit }) {
  const [data, setData] = useState(null)
  const [parentInput, setParentInput] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try { setData(await api.get(`/contracts/${srNo}/hierarchy`)) }
    catch (e) { setError(e.message) }
  }, [srNo])

  useEffect(() => {
    let cancelled = false
    api.get(`/contracts/${srNo}/hierarchy`)
      .then((d) => { if (!cancelled) setData(d) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [srNo])

  async function link(e) {
    e.preventDefault()
    setError(null); setBusy(true)
    try {
      await api.put(`/contracts/${srNo}/parent`, { parent_sr_no: Number(parentInput) })
      setParentInput('')
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function unlink() {
    const ok = await confirmDialog({
      title: 'Detach from the master agreement?',
      message: 'Terms this contract was inheriting will become blank rather than '
             + 'being copied onto it.',
      confirmText: 'Detach',
    })
    if (!ok) return
    setError(null); setBusy(true)
    try { await api.delete(`/contracts/${srNo}/parent`); await load() }
    catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  if (!data) return null
  const inherited = Object.entries(data.terms || {})
    .filter(([, t]) => t.inherited && t.value != null)
  const hasStructure = data.ancestors.length > 0 || data.children.length > 0

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3 style={{ marginTop: 0 }}>Master agreement</h3>
      {error && <div className="error">{error}</div>}

      {!hasStructure && (
        <p className="hint">
          This contract stands on its own — it is not under a master agreement and
          nothing sits under it.
        </p>
      )}

      {data.ancestors.length > 0 && (
        <p>
          Operates under{' '}
          {data.ancestors.map((a, i) => (
            <span key={a.sr_no}>
              {i > 0 && ' → '}
              <Link to={`/contracts/${a.sr_no}`}>
                #{a.sr_no}{a.contract_type ? ` (${a.contract_type})` : ''}
              </Link>
            </span>
          ))}
        </p>
      )}

      {inherited.length > 0 && (
        <>
          <h4 style={{ marginBottom: 6 }}>Terms from the master agreement</h4>
          <p className="hint">
            This contract does not state these itself. They are read from the master
            each time, so amending the master changes them here too.
          </p>
          <table className="grid">
            <tbody>
              {inherited.map(([field, term]) => (
                <tr key={field}>
                  <th style={{ width: 200 }}>{TERM_LABELS[field] || field}</th>
                  <td>{String(term.value)}</td>
                  <td className="hint">from #{term.from}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {data.children.length > 0 && (
        <>
          <h4 style={{ marginBottom: 6 }}>Contracts under this one</h4>
          <table className="grid">
            <thead>
              <tr><th>Contract</th><th>Type</th><th>Service</th><th>Value</th><th>Period</th></tr>
            </thead>
            <tbody>
              {data.children.map((c) => (
                <tr key={c.sr_no}>
                  <td><Link to={`/contracts/${c.sr_no}`}>#{c.sr_no}</Link></td>
                  <td>{c.contract_type || '—'}</td>
                  <td>{c.contract_service || '—'}</td>
                  <td>{money(c.contract_value, c.currency)}</td>
                  <td>{c.start_date || '—'} → {c.end_date || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h4 style={{ marginBottom: 6, marginTop: 14 }}>Total commitment</h4>
          {/* Per currency, never summed across: this install has no FX rate, and
              one number mixing currencies is worse than two honest ones. */}
          <table className="grid">
            <thead>
              <tr><th>Currency</th><th>This contract</th><th>Contracts under it</th><th>Total</th></tr>
            </thead>
            <tbody>
              {data.exposure.by_currency.map((row) => (
                <tr key={row.currency}>
                  <td>{row.currency}</td>
                  <td>{Number(row.own).toLocaleString()}</td>
                  <td>{Number(row.children).toLocaleString()}</td>
                  <td><strong>{Number(row.total).toLocaleString()}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {canEdit && (
        <div style={{ marginTop: 14 }}>
          {data.parent_sr_no ? (
            <button className="secondary" disabled={busy} onClick={unlink}>
              Detach from #{data.parent_sr_no}
            </button>
          ) : (
            <form onSubmit={link} className="toolbar" style={{ alignItems: 'flex-end', margin: 0 }}>
              <div>
                <label htmlFor={`parent-${srNo}`}>Put this contract under</label>
                <input id={`parent-${srNo}`} type="number" min="1" value={parentInput}
                       onChange={(e) => setParentInput(e.target.value)}
                       placeholder="contract number" style={{ maxWidth: 180 }} />
              </div>
              <button disabled={busy || !parentInput}>Link to master agreement</button>
            </form>
          )}
        </div>
      )}
    </div>
  )
}
