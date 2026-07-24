import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'

export default function Reports() {
  const [departments, setDepartments] = useState([])
  const [spend, setSpend] = useState([])
  const [days, setDays] = useState(90)
  const [deptId, setDeptId] = useState('')
  const [q, setQ] = useState('')
  const [search, setSearch] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    api.get('/departments').then(setDepartments).catch(() => {})
    api.get('/reports/vendor-spend').then(setSpend).catch((e) => setError(e.message))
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
