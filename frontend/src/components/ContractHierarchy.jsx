import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { confirmDialog } from '../confirm'
import { useI18n } from '../i18n'

// The terms that flow down from a master agreement. Most are register fields
// and read from field.*, so the two places never call one thing two names; the
// two signatories are worded for this panel and have their own keys.
const TERM_FIELDS = new Set([
  'signing_entity', 'vendor_name_raw', 'vendor_address', 'currency',
  'payment_term', 'notice_period',
])
const TERM_OWN = new Set(['iks_signing_authority', 'vendor_signing_authority'])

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
  const { t, fmt } = useI18n()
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
      title: t('hierarchy.detachTitle'),
      message: t('hierarchy.detachMessage'),
      confirmText: t('hierarchy.detach'),
    })
    if (!ok) return
    setError(null); setBusy(true)
    try { await api.delete(`/contracts/${srNo}/parent`); await load() }
    catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  if (!data) return null
  const termLabel = (field) => (TERM_OWN.has(field) ? t(`term.${field}`)
    : TERM_FIELDS.has(field) ? t(`field.${field}`) : field)
  const money = (amount, currency) => (amount == null ? '—' : fmt.currency(amount, currency || 'INR'))
  const inherited = Object.entries(data.terms || {})
    .filter(([, t]) => t.inherited && t.value != null)
  const hasStructure = data.ancestors.length > 0 || data.children.length > 0

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3 style={{ marginTop: 0 }}>{t('hierarchy.title')}</h3>
      {error && <div className="error">{error}</div>}

      {!hasStructure && (
        <p className="hint">{t('hierarchy.standalone')}</p>
      )}

      {data.ancestors.length > 0 && (
        <p>
          {t('hierarchy.operatesUnder')}{' '}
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
          <h4 style={{ marginBottom: 6 }}>{t('hierarchy.inheritedTitle')}</h4>
          <p className="hint">{t('hierarchy.inheritedIntro')}</p>
          <table className="grid">
            <tbody>
              {inherited.map(([field, term]) => (
                <tr key={field}>
                  <th style={{ width: 200 }}>{termLabel(field)}</th>
                  <td>{String(term.value)}</td>
                  <td className="hint">{t('hierarchy.from', { sr: term.from })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {data.children.length > 0 && (
        <>
          <h4 style={{ marginBottom: 6 }}>{t('hierarchy.childrenTitle')}</h4>
          <table className="grid">
            <thead>
              <tr><th>{t('hierarchy.colContract')}</th><th>{t('hierarchy.colType')}</th>
                <th>{t('hierarchy.colService')}</th><th>{t('hierarchy.colValue')}</th>
                <th>{t('hierarchy.colPeriod')}</th></tr>
            </thead>
            <tbody>
              {data.children.map((c) => (
                <tr key={c.sr_no}>
                  <td><Link to={`/contracts/${c.sr_no}`}>#{c.sr_no}</Link></td>
                  <td>{c.contract_type || '—'}</td>
                  <td>{c.contract_service || '—'}</td>
                  <td>{money(c.contract_value, c.currency)}</td>
                  <td>{fmt.date(c.start_date)} → {fmt.date(c.end_date)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h4 style={{ marginBottom: 6, marginTop: 14 }}>{t('hierarchy.commitment')}</h4>
          {/* Per currency, never summed across: this install has no FX rate, and
              one number mixing currencies is worse than two honest ones. */}
          <table className="grid">
            <thead>
              <tr><th>{t('hierarchy.colCurrency')}</th><th>{t('hierarchy.colOwn')}</th>
                <th>{t('hierarchy.colChildren')}</th><th>{t('hierarchy.colTotal')}</th></tr>
            </thead>
            <tbody>
              {data.exposure.by_currency.map((row) => (
                <tr key={row.currency}>
                  <td>{row.currency}</td>
                  <td>{fmt.number(row.own)}</td>
                  <td>{fmt.number(row.children)}</td>
                  <td><strong>{fmt.number(row.total)}</strong></td>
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
              {t('hierarchy.detachFrom', { sr: data.parent_sr_no })}
            </button>
          ) : (
            <form onSubmit={link} className="toolbar" style={{ alignItems: 'flex-end', margin: 0 }}>
              <div>
                <label htmlFor={`parent-${srNo}`}>{t('hierarchy.putUnder')}</label>
                <input id={`parent-${srNo}`} type="number" min="1" value={parentInput}
                       onChange={(e) => setParentInput(e.target.value)}
                       placeholder={t('hierarchy.contractNumber')} style={{ maxWidth: 180 }} />
              </div>
              <button disabled={busy || !parentInput}>{t('hierarchy.linkToMaster')}</button>
            </form>
          )}
        </div>
      )}
    </div>
  )
}
