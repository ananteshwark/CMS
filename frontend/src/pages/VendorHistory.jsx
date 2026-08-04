import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api } from '../api'

export default function VendorHistory() {
  const { vendorId } = useParams()
  const [data, setData] = useState(null)
  const [insights, setInsights] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    api.get(`/vendors/${vendorId}/history`).then(setData).catch((e) => setError(e.message))
    api.get(`/authoring/vendors/${vendorId}/insights`).then(setInsights).catch(() => {})
  }, [vendorId])

  if (error) return <div className="error">{error}</div>
  if (!data) return <p>Loading…</p>

  const { vendor, contracts, totals_per_year, line_item_rate_history, renewal_chains, audit } = data

  const rateHistory = line_item_rate_history || []
  const rateYears = [...new Set(rateHistory.flatMap((h) => Object.keys(h.rates_by_year)))].sort()
  const fmt = (n) => (n != null ? n.toLocaleString('en-IN') : '—')
  const pctClass = (p) => (p == null ? '' : p > 0 ? 'REJECTED' : p < 0 ? 'VALIDATED' : '')

  const statusLabel = (c) =>
    c.display_status.startsWith('EXPIRING_IN')
      ? `Expiring in ${c.days_to_expiry} days`
      : c.display_status

  return (
    <div>
      <h2>{vendor.name}</h2>
      <div className="toolbar">
        <span className="hint">Aliases: {vendor.aliases.join(', ') || '—'} · Addresses: {(vendor.addresses || []).join('; ') || '—'}</span>
        <span className="spacer" />
        <button onClick={() => api.download(`/vendors/${vendor.id}/export`, `vendor_${vendor.id}_history.xlsx`)}>
          Export to Excel (register format)
        </button>
      </div>

      {insights && insights.total_changes > 0 && (
        <div className="card">
          <h3>Negotiation insights <span className="hint">— {insights.total_changes} tracked change(s) across this vendor's drafts</span></h3>
          <table className="grid">
            <thead><tr><th>Clause type</th><th>Challenged</th><th>Accepted</th><th>Rejected</th></tr></thead>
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
        <h3>Contract chronology ({contracts.length})</h3>
        <table className="grid">
          <thead>
            <tr><th>#</th><th>Service</th><th>Department</th><th>PO</th><th>Start</th><th>End</th>
              <th>Value</th><th>Status</th><th>Thread</th></tr>
          </thead>
          <tbody>
            {contracts.map((c) => (
              <tr key={c.sr_no}>
                <td><Link to={`/contracts/${c.sr_no}`}>{c.sr_no}</Link></td>
                <td>{c.contract_service}</td>
                <td>{c.department_name || '—'}</td>
                <td>{c.po_number || '—'}</td>
                <td>{c.start_date}</td>
                <td>{c.end_date}</td>
                <td>{c.contract_value != null ? `${c.currency} ${c.contract_value.toLocaleString('en-IN')}` : '—'}</td>
                <td><span className={`badge ${c.display_status.startsWith('EXPIRING') ? 'warn' : c.display_status}`}>{statusLabel(c)}</span></td>
                <td>{c.thread_id || c.sr_no}{c.renews_contract_id ? ` (renews #${c.renews_contract_id})` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="split">
        <div className="pane card">
          <h3>Contract value totals per year</h3>
          <table className="grid">
            <thead><tr><th>Year</th><th>Total value</th></tr></thead>
            <tbody>
              {Object.entries(totals_per_year).sort().map(([year, total]) => (
                <tr key={year}><td>{year}</td><td>{total.toLocaleString('en-IN')}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="pane card">
          <h3>Renewal chains</h3>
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
          <h3>Unit rate changes year on year</h3>
          <p className="hint">
            Line items matched by name across this vendor&apos;s contracts, by contract start year.
            ▲ marks an increase vs the previous year with data, ▼ a decrease.
          </p>
          <div style={{ overflowX: 'auto' }}>
            <table className="grid">
              <thead>
                <tr>
                  <th>Item</th><th>Unit</th>
                  {rateYears.map((y) => <th key={y}>{y}</th>)}
                  <th>Latest change</th>
                </tr>
              </thead>
              <tbody>
                {rateHistory.map((h, i) => (
                  <tr key={i}>
                    <td>{h.item || '—'}</td>
                    <td>{h.unit || '—'}</td>
                    {rateYears.map((y) => <td key={y}>{fmt(h.rates_by_year[y])}</td>)}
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
        <h3>Audit history</h3>
        <table className="grid">
          <thead><tr><th>When</th><th>Entity</th><th>Action</th><th>Field</th><th>Old → New</th><th>Who</th></tr></thead>
          <tbody>
            {audit.map((a, i) => (
              <tr key={i}>
                <td>{new Date(a.created_at).toLocaleString()}</td>
                <td>{a.entity_type} #{a.entity_id}</td>
                <td>{a.action}</td>
                <td>{a.field || '—'}</td>
                <td>{a.field ? `${a.old_value ?? '∅'} → ${a.new_value ?? '∅'}` : a.new_value || '—'}</td>
                <td>{a.user || 'system'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
