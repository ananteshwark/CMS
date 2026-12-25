import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'
import CounterpartyRisk from '../components/CounterpartyRisk'

const DOC_TYPES = ['insurance', 'w9', 'nda', 'dpa', 'certification', 'license', 'other']
const STATUS_BADGE = { valid: 'VALIDATED', expiring: 'warn', expired: 'REJECTED', none: '' }
const RISK_RATINGS = ['low', 'medium', 'high']

function ComplianceVault({ vendorId, vendor }) {
  const { t, fmt } = useI18n()
  const [docs, setDocs] = useState([])
  const [form, setForm] = useState({ doc_type: 'insurance', name: '', reference: '', issued_date: '', expiry_date: '' })
  const [risk, setRisk] = useState({ risk_rating: vendor.risk_rating || '', risk_notes: vendor.risk_notes || '' })
  const [error, setError] = useState(null)

  const load = () => api.get(`/compliance?vendor_id=${vendorId}`).then((r) => setDocs(r.documents)).catch(() => {})
  useEffect(() => { load() }, [vendorId])

  async function add() {
    if (!form.name.trim()) return
    setError(null)
    try {
      await api.post('/compliance', {
        vendor_id: Number(vendorId), doc_type: form.doc_type, name: form.name.trim(),
        reference: form.reference || null, issued_date: form.issued_date || null, expiry_date: form.expiry_date || null,
      })
      setForm({ doc_type: 'insurance', name: '', reference: '', issued_date: '', expiry_date: '' }); load()
    } catch (e) { setError(e.message) }
  }
  async function remove(id) {
    try { await api.del(`/compliance/${id}`); load() } catch (e) { setError(e.message) }
  }
  async function upload(id, fileInput) {
    const file = fileInput.files[0]; if (!file) return
    try { const fd = new FormData(); fd.append('file', file); await api.post(`/compliance/${id}/file`, fd); load() }
    catch (e) { setError(e.message) } finally { fileInput.value = '' }
  }
  async function saveRisk() {
    try { await api.put(`/compliance/vendors/${vendorId}/risk`, { risk_rating: risk.risk_rating || null, risk_notes: risk.risk_notes || null }) }
    catch (e) { setError(e.message) }
  }

  return (
    <div className="card">
      <h3>{t('compliance.vault')} <span className="hint">{t('compliance.vaultHint')}</span></h3>
      {error && <div className="error">{error}</div>}

      <div className="toolbar" style={{ margin: '0 0 10px', flexWrap: 'wrap', alignItems: 'center' }}>
        <label style={{ margin: 0 }} htmlFor="vendorhistory-risk-rating">{t('compliance.riskRating')}</label>
        {/* The rating sent is the server's own value; only the word shown moves. */}
        <select id="vendorhistory-risk-rating" value={risk.risk_rating} onChange={(e) => setRisk({ ...risk, risk_rating: e.target.value })}>
          <option value="">{t('common.notSet')}</option>
          {RISK_RATINGS.map((r) => <option key={r} value={r}>{t(`risk.${r}`)}</option>)}
        </select>
        <input placeholder={t('compliance.riskNotes')} aria-label={t('compliance.riskNotes')}
               value={risk.risk_notes} onChange={(e) => setRisk({ ...risk, risk_notes: e.target.value })}
               style={{ flex: 1, minWidth: 160 }} />
        <button className="secondary" onClick={saveRisk}>{t('compliance.saveRisk')}</button>
      </div>

      {docs.length > 0 && (
        <table className="grid">
          <thead><tr><th>{t('compliance.colType')}</th><th>{t('compliance.colName')}</th>
            <th>{t('compliance.colReference')}</th><th>{t('compliance.colExpiry')}</th>
            <th>{t('compliance.colStatus')}</th><th>{t('compliance.colFile')}</th><th></th></tr></thead>
          <tbody>
            {docs.map((d) => (
              <tr key={d.id}>
                <td>{DOC_TYPES.includes(d.doc_type) ? t(`docType.${d.doc_type}`) : d.doc_type}</td>
                <td>{d.name}</td>
                <td className="hint">{d.reference || '—'}</td>
                <td>{fmt.date(d.expiry_date)}</td>
                <td><span className={`badge ${STATUS_BADGE[d.status] || ''}`}>{t(`docStatus.${d.status}`)}</span></td>
                <td>
                  {d.has_file
                    ? <button className="secondary" onClick={() => api.download(`/compliance/${d.id}/file`, d.filename)}>{d.filename}</button>
                    : (
                      <label className="linklike" style={{ cursor: 'pointer' }}>
                        {t('compliance.upload')}
                        <input type="file" style={{ display: 'none' }} onChange={(e) => upload(d.id, e.target)} />
                      </label>
                    )}
                </td>
                <td><button className="danger" aria-label={t('compliance.remove')}
                            onClick={() => remove(d.id)}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="toolbar" style={{ marginTop: 8, flexWrap: 'wrap' }}>
        <select aria-label={t('compliance.docType')} value={form.doc_type} onChange={(e) => setForm({ ...form, doc_type: e.target.value })}>
          {DOC_TYPES.map((kind) => <option key={kind} value={kind}>{t(`docType.${kind}`)}</option>)}
        </select>
        <input placeholder={t('compliance.docNamePlaceholder')} aria-label={t('compliance.colName')}
               value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input placeholder={t('compliance.colReference')} aria-label={t('compliance.colReference')}
               value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })}
               style={{ maxWidth: 120 }} />
        <input type="date" value={form.expiry_date} onChange={(e) => setForm({ ...form, expiry_date: e.target.value })}
               title={t('compliance.expiryDate')} aria-label={t('compliance.expiryDate')} />
        <button disabled={!form.name.trim()} onClick={add}>{t('compliance.addDocument')}</button>
      </div>
    </div>
  )
}

export default function VendorHistory() {
  const { t, fmt } = useI18n()
  const { vendorId } = useParams()
  const [data, setData] = useState(null)
  const [insights, setInsights] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    api.get(`/vendors/${vendorId}/history`).then(setData).catch((e) => setError(e.message))
    api.get(`/authoring/vendors/${vendorId}/insights`).then(setInsights).catch(() => {})
  }, [vendorId])

  if (error) return <div className="error">{error}</div>
  if (!data) return <p>{t('common.loading')}</p>

  const { vendor, contracts, totals_per_year, line_item_rate_history, renewal_chains, audit } = data

  const rateHistory = line_item_rate_history || []
  const rateYears = [...new Set(rateHistory.flatMap((h) => Object.keys(h.rates_by_year)))].sort()
  const pctClass = (p) => (p == null ? '' : p > 0 ? 'REJECTED' : p < 0 ? 'VALIDATED' : '')

  // display_status is a lifecycle value, plus the synthetic EXPIRING_IN_n_DAYS
  // that carries a number in its name and so cannot be a catalogue key.
  const statusLabel = (c) =>
    (c.display_status.startsWith('EXPIRING_IN')
      ? t('vendorHistory.expiringIn', { days: c.days_to_expiry })
      : t(`lifecycle.${c.display_status}`))

  return (
    <div>
      {/* The counterparty's own name, so it stays as it was typed — see the
          furniture check in e2e/i18n.spec.js. */}
      <h2 data-i18n="data">{vendor.name}
        {vendor.risk_rating && (
          <span className={`badge ${vendor.risk_rating === 'high' ? 'REJECTED' : vendor.risk_rating === 'medium' ? 'warn' : 'VALIDATED'}`}
                style={{ marginLeft: 8 }} title={vendor.risk_notes || ''}>
            {t('vendorHistory.riskBadge', { rating: t(`risk.${vendor.risk_rating}`) })}
          </span>
        )}
      </h2>
      <div className="toolbar">
        <span className="hint">{t('vendorHistory.aliasesAddresses', {
          aliases: vendor.aliases.join(', ') || '—',
          addresses: (vendor.addresses || []).join('; ') || '—',
        })}</span>
        <span className="spacer" />
        <button onClick={() => api.download(`/vendors/${vendor.id}/export`, `vendor_${vendor.id}_history.xlsx`)}>
          {t('vendorHistory.exportExcel')}
        </button>
      </div>

      <CounterpartyRisk vendorId={vendorId} />

      <ComplianceVault vendorId={vendorId} vendor={vendor} />

      {insights && insights.total_changes > 0 && (
        <div className="card">
          <h3>{t('vendorHistory.negotiationInsights')} <span className="hint">
            {t('vendorHistory.insightsHint', { count: insights.total_changes })}</span></h3>
          <table className="grid">
            <thead><tr><th>{t('vendorHistory.colClauseType')}</th><th>{t('vendorHistory.colChallenged')}</th>
              <th>{t('vendorHistory.colAccepted')}</th><th>{t('vendorHistory.colRejected')}</th></tr></thead>
            <tbody>
              {insights.by_clause.map((r) => (
                <tr key={r.clause_type}>
                  <td>{r.clause_type}</td><td>{r.challenged}</td><td>{r.accepted}</td><td>{r.rejected}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <h3>{t('vendorHistory.chronology', { count: contracts.length })}</h3>
        <table className="grid">
          <thead>
            <tr><th>#</th><th>{t('vendorHistory.colService')}</th><th>{t('vendorHistory.colDepartment')}</th>
              <th>{t('vendorHistory.colPO')}</th><th>{t('vendorHistory.colStart')}</th>
              <th>{t('vendorHistory.colEnd')}</th><th>{t('vendorHistory.colValue')}</th>
              <th>{t('vendorHistory.colStatus')}</th><th>{t('vendorHistory.colThread')}</th></tr>
          </thead>
          <tbody>
            {contracts.map((c) => (
              <tr key={c.sr_no}>
                <td><Link to={`/contracts/${c.sr_no}`}>{c.sr_no}</Link></td>
                <td>{c.contract_service}</td>
                <td>{c.department_name || '—'}</td>
                <td>{c.po_number || '—'}</td>
                <td>{fmt.date(c.start_date)}</td>
                <td>{fmt.date(c.end_date)}</td>
                <td>{c.contract_value != null ? fmt.currency(c.contract_value, c.currency) : '—'}</td>
                <td><span className={`badge ${c.display_status.startsWith('EXPIRING') ? 'warn' : c.display_status}`}>{statusLabel(c)}</span></td>
                <td>{c.thread_id || c.sr_no}
                  {c.renews_contract_id ? ` ${t('vendorHistory.renews', { sr: c.renews_contract_id })}` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="split">
        <div className="pane card">
          <h3>{t('vendorHistory.totalsPerYear')}</h3>
          <table className="grid">
            <thead><tr><th>{t('vendorHistory.colYear')}</th><th>{t('vendorHistory.colTotalValue')}</th></tr></thead>
            <tbody>
              {Object.entries(totals_per_year).sort().map(([year, total]) => (
                <tr key={year}><td>{year}</td><td>{fmt.number(total)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="pane card">
          <h3>{t('vendorHistory.renewalChains')}</h3>
          {renewal_chains.map((chain, i) => (
            <p key={i}>
              {chain.map((sr, j) => (
                <span key={sr}>
                  {j > 0 && ' → '}
                  <Link to={`/contracts/${sr}`}>#{sr}</Link>
                </span>
              ))}
            </p>
          ))}
        </div>
      </div>

      {rateHistory.length > 0 && (
        <div className="card">
          <h3>{t('vendorHistory.rateChanges')}</h3>
          <p className="hint">{t('vendorHistory.rateHint')}</p>
          <div style={{ overflowX: 'auto' }}>
            <table className="grid">
              <thead>
                <tr>
                  <th>{t('vendorHistory.colItem')}</th><th>{t('vendorHistory.colUnit')}</th>
                  {rateYears.map((y) => <th key={y}>{y}</th>)}
                  <th>{t('vendorHistory.colLatestChange')}</th>
                </tr>
              </thead>
              <tbody>
                {rateHistory.map((h, i) => (
                  <tr key={i}>
                    <td>{h.item || '—'}</td>
                    <td>{h.unit || '—'}</td>
                    {rateYears.map((y) => <td key={y}>{fmt.number(h.rates_by_year[y])}</td>)}
                    <td>
                      {h.latest_pct_change == null ? '—' : (
                        <span className={`badge ${pctClass(h.latest_pct_change)}`}>
                          {h.latest_pct_change > 0 ? '▲ ' : h.latest_pct_change < 0 ? '▼ ' : ''}
                          {Math.abs(h.latest_pct_change)}%
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card">
        <h3>{t('vendorHistory.auditHistory')}</h3>
        <table className="grid">
          <thead><tr><th>{t('audit.colWhen')}</th><th>{t('audit.colEntity')}</th><th>{t('audit.colAction')}</th>
            <th>{t('audit.colField')}</th><th>{t('audit.colChange')}</th><th>{t('audit.colWho')}</th></tr></thead>
          <tbody>
            {audit.map((a, i) => (
              <tr key={i}>
                <td>{fmt.dateTime(a.created_at)}</td>
                <td>{a.entity_type} #{a.entity_id}</td>
                <td>{a.action}</td>
                <td>{a.field || '—'}</td>
                <td>{a.field ? `${a.old_value ?? '∅'} → ${a.new_value ?? '∅'}` : a.new_value || '—'}</td>
                <td>{a.user || t('audit.system')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
