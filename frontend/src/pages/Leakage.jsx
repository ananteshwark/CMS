import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'

// Order the page presents them in: what can still be recovered first, what was
// already lost second, because the first list has a deadline on it.
const ORDER = ['unclaimed_credit', 'missed_notice', 'payment_after_expiry',
  'overspend', 'expired_credit']

function amounts(rows) {
  if (!rows || rows.length === 0) return '—'
  return rows.map((r) => `${r.currency} ${Number(r.amount).toLocaleString()}`).join(' · ')
}

/**
 * Where the portfolio is quietly losing money.
 *
 * Every figure here is either on a payment line or computed from a credit table
 * the contract itself sets out. Nothing is modelled or benchmarked — a finance
 * team will check the first three against their ledger, and one invented number
 * ends the conversation.
 */
export default function Leakage() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [open, setOpen] = useState(null)

  useEffect(() => {
    let cancelled = false
    api.get('/leakage')
      .then((d) => { if (!cancelled) setData(d) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [])

  if (error) return <div className="card"><div className="error">{error}</div></div>
  if (!data) return null

  const summary = [...data.summary].sort(
    (a, b) => ORDER.indexOf(a.category) - ORDER.indexOf(b.category))

  return (
    <div>
      <div className="toolbar">
        <h2 style={{ margin: 0 }}>Value leakage</h2>
        <span className="spacer" />
        <button className="secondary" onClick={() => api
          .download('/leakage/export.csv', 'value-leakage.csv')
          .catch((e) => setError(e.message))}>
          Export (CSV)
        </button>
      </div>

      <div className="card">
        <div style={{ display: 'flex', gap: 40, flexWrap: 'wrap' }}>
          <div>
            <div className="label">Still recoverable</div>
            <div className="num">{amounts(data.recoverable)}</div>
            <div className="hint">Credits and overpayments that can still be claimed back.</div>
          </div>
          <div>
            <div className="label">Already lost</div>
            <div className="num">{amounts(data.already_lost)}</div>
            <div className="hint">Credits whose claim window closed. Gone — change the process.</div>
          </div>
        </div>
        {summary.length === 0 && (
          <p className="hint" style={{ marginTop: 12 }}>
            Nothing found. Record a contract&rsquo;s service levels and its payment
            lines and this page starts checking them against each other.
          </p>
        )}
      </div>

      {summary.map((row) => {
        const rows = data.findings.filter((f) => f.category === row.category)
        const expanded = open === row.category
        return (
          <div className="card" key={row.category}>
            <div className="toolbar" style={{ margin: 0, alignItems: 'baseline' }}>
              <h3 style={{ margin: 0 }}>{row.label}</h3>
              <span className="badge">{row.count}</span>
              <span className="hint">{amounts(row.amounts)}</span>
              <span className="spacer" />
              <button className="secondary"
                      onClick={() => setOpen(expanded ? null : row.category)}>
                {expanded ? 'Hide' : 'Show'}
              </button>
            </div>
            <p className="hint" style={{ marginTop: 6 }}>{row.meaning}</p>
            {expanded && (
              <table className="grid">
                <thead>
                  <tr><th>Contract</th><th>Vendor</th><th>Amount</th><th>Act by</th><th>What happened</th></tr>
                </thead>
                <tbody>
                  {rows.map((f, i) => (
                    <tr key={`${f.sr_no}-${i}`}>
                      <td><Link to={`/contracts/${f.sr_no}`}>#{f.sr_no}</Link></td>
                      <td>{f.vendor || '—'}</td>
                      <td>
                        {f.amount == null ? '—'
                          : `${f.currency} ${Number(f.amount).toLocaleString()}`}
                      </td>
                      <td className="hint">{f.act_by || '—'}</td>
                      <td>{f.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )
      })}
    </div>
  )
}
