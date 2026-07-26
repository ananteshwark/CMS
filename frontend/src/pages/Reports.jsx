import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import BarChart from '../components/BarChart'

const inr = (v) => `₹${Number(v).toLocaleString('en-IN')}`

export default function Reports() {
  const [departments, setDepartments] = useState([])
  const [spend, setSpend] = useState([])
  const [analytics, setAnalytics] = useState(null)
  const [conc, setConc] = useState(null)
  const [days, setDays] = useState(90)
  const [deptId, setDeptId] = useState('')
  const [q, setQ] = useState('')
  const [search, setSearch] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    api.get('/departments').then(setDepartments).catch(() => {})
    api.get('/reports/vendor-spend').then(setSpend).catch((e) => setError(e.message))
    api.get('/reports/value-analytics').then(setAnalytics).catch(() => {})
    api.get('/reports/vendor-concentration').then(setConc).catch(() => {})
  }, [])

  async function doSearch(e) {
    e.preventDefault()
    try {
      setSearch(await api.get(`/search?q=${encodeURIComponent(q)}`))
    } catch (err) { setError(err.message) }
  }

  return (
    <div>
      <h2>Reports &amp; Search</h2>
      {error && <div className="error">{error}</div>}

      <div className="card">
        <h3>Global search</h3>
        <form className="toolbar" onSubmit={doSearch}>
          <input placeholder="Vendors, PO numbers, departments, services…" value={q} onChange={(e) => setQ(e.target.value)} />
          <button>Search</button>
        </form>
        {search && (
          <>
            <h4>Vendors ({search.vendors.length})</h4>
            <ul>{search.vendors.map((v) => <li key={v.id}><Link to={`/vendors/${v.id}`}>{v.name}</Link></li>)}</ul>
            <h4>Contracts ({search.contracts.length})</h4>
            <table className="grid">
              <tbody>
                {search.contracts.map((c) => (
                  <tr key={c.sr_no}>
                    <td><Link to={`/contracts/${c.sr_no}`}>#{c.sr_no}</Link></td>
                    <td>{c.vendor_name}</td><td>{c.po_number}</td><td>{c.contract_service}</td><td>{c.end_date}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(search.text_matches || []).length > 0 && (
              <>
                <h4>In document text ({search.text_matches.length})</h4>
                {search.text_matches.map((c) => (
                  <div key={c.sr_no} style={{ marginBottom: 8 }}>
                    <Link to={`/contracts/${c.sr_no}`}>#{c.sr_no} — {c.vendor_name || 'contract'}</Link>
                    {c.snippet && <div className="snippet">{c.snippet}</div>}
                  </div>
                ))}
              </>
            )}
          </>
        )}
      </div>

      {analytics && (
        <div className="card">
          <h3>Contract value analytics</h3>
          <div className="statgrid">
            <div className="stat"><div className="num">{inr(analytics.total_value)}</div><div className="label">Total active contract value</div></div>
            <div className="stat"><div className="num">{analytics.total_count}</div><div className="label">Active validated contracts</div></div>
          </div>
          <div className="split">
            <div className="pane">
              <h4>Value by department</h4>
              <BarChart data={analytics.by_department.map((d) => ({ label: d.label, value: d.value }))} format={inr} />
            </div>
            <div className="pane">
              <h4>Value by contract type</h4>
              <BarChart data={analytics.by_type.map((d) => ({ label: d.label, value: d.value }))} format={inr} />
            </div>
          </div>
          <h4 style={{ marginTop: 12 }}>Expiring value over the next 12 months</h4>
          <BarChart
            data={analytics.expiring_value_by_month.map((m) => ({
              label: new Date(`${m.month}-01`).toLocaleString('default', { month: 'short', year: '2-digit' }),
              value: m.value,
            }))}
            format={inr}
          />
          <h4 style={{ marginTop: 12 }}>Top vendors by value</h4>
          <table className="grid">
            <thead><tr><th>Vendor</th><th>Contracts</th><th>Total value</th></tr></thead>
            <tbody>
              {analytics.top_vendors.map((v) => (
                <tr key={v.vendor_id}>
                  <td><Link to={`/vendors/${v.vendor_id}`}>{v.label}</Link></td>
                  <td>{v.count}</td>
                  <td>{inr(v.value)}</td>
                </tr>
              ))}
              {analytics.top_vendors.length === 0 && <tr><td colSpan={3} className="hint">No valued contracts yet.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {conc && conc.vendor_count > 0 && (
        <div className="card">
          <h3>Vendor concentration / dependency risk</h3>
          <div className="statgrid">
            <div className="stat"><div className="num">{(conc.hhi * 10000).toFixed(0)}</div><div className="label">HHI {conc.hhi > 0.25 ? '(highly concentrated)' : conc.hhi > 0.15 ? '(moderate)' : '(diversified)'}</div></div>
            <div className="stat"><div className="num">{(conc.top_share * 100).toFixed(1)}%</div><div className="label">Largest vendor share</div></div>
            <div className="stat"><div className="num">{conc.vendors_for_80pct}</div><div className="label">Vendors making 80% of spend</div></div>
          </div>
          <table className="grid">
            <thead><tr><th>Vendor</th><th>Value</th><th>Share</th><th>Cumulative</th><th></th></tr></thead>
            <tbody>
              {conc.vendors.slice(0, 15).map((v) => (
                <tr key={v.vendor_id}>
                  <td><Link to={`/vendors/${v.vendor_id}`}>{v.vendor}</Link></td>
                  <td>{inr(v.value)}</td>
                  <td>{(v.share * 100).toFixed(1)}%</td>
                  <td>{(v.cumulative_share * 100).toFixed(1)}%</td>
                  <td>{v.over_threshold && <span className="badge warn">over {(conc.threshold * 100).toFixed(0)}%</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <h3>Exports (15-column register format)</h3>
        <div className="toolbar">
          <button onClick={() => api.download('/reports/register', 'contract_register.xlsx')}>Full contract register</button>
        </div>
        <div className="toolbar">
          <select value={days} onChange={(e) => setDays(e.target.value)}>
            <option value={30}>30 days</option><option value={60}>60 days</option><option value={90}>90 days</option>
          </select>
          <button onClick={() => api.download(`/reports/expiry?days=${days}`, `expiry_report_${days}d.xlsx`)}>Expiry report</button>
        </div>
        <div className="toolbar">
          <select value={deptId} onChange={(e) => setDeptId(e.target.value)}>
            <option value="">— department —</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          <button disabled={!deptId} onClick={() => api.download(`/reports/department/${deptId}`, 'department_report.xlsx')}>
            Department-wise report
          </button>
        </div>
      </div>

      <div className="card">
        <h3>Vendor-wise spend</h3>
        <table className="grid">
          <thead><tr><th>Vendor</th><th>Contracts</th><th>Total value</th></tr></thead>
          <tbody>
            {spend.map((r) => (
              <tr key={r.vendor_id}>
                <td><Link to={`/vendors/${r.vendor_id}`}>{r.vendor}</Link></td>
                <td>{r.contract_count}</td>
                <td>{r.total_value.toLocaleString('en-IN')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
