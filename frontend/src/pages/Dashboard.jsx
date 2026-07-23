import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'

function ContractSearch() {
  const [vendor, setVendor] = useState('')
  const [month, setMonth] = useState('')
  const [results, setResults] = useState(null)
  const [vendors, setVendors] = useState([])
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function search(e) {
    e?.preventDefault()
    if (!vendor && !month) return
    setBusy(true)
    setError(null)
    try {
      const params = new URLSearchParams()
      if (vendor) params.set('q', vendor)
      if (month) params.set('expiry_month', month)
      const res = await api.get(`/contracts?${params}`)
      setResults(res)
      setVendors(vendor ? await api.get(`/vendors?q=${encodeURIComponent(vendor)}`) : [])
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card">
      <h3>Search contracts</h3>
      <form className="toolbar" onSubmit={search}>
        <input placeholder="Vendor name…" value={vendor} onChange={(e) => setVendor(e.target.value)} style={{ minWidth: 220 }} />
        <label style={{ margin: 0, whiteSpace: 'nowrap' }}>Expiring in month:</label>
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        <button disabled={busy || (!vendor && !month)}>Search</button>
        {results && (
          <button type="button" className="secondary" onClick={() => { setResults(null); setVendors([]); setVendor(''); setMonth('') }}>
            Clear
          </button>
        )}
      </form>
      {error && <div className="error">{error}</div>}
      {results && (
        <>
          {vendors.length > 0 && (
            <p>
              Matching vendors:{' '}
              {vendors.slice(0, 8).map((v, i) => (
                <span key={v.id}>{i > 0 && ' · '}<Link to={`/vendors/${v.id}`}>{v.name}</Link></span>
              ))}
            </p>
          )}
          <p className="hint">{results.total} contract(s) found{month ? ` expiring in ${month}` : ''}</p>
          <table className="grid">
            <thead>
              <tr><th>#</th><th>Vendor</th><th>Service</th><th>Department</th><th>End date</th><th>Value</th><th>Status</th></tr>
            </thead>
            <tbody>
              {results.items.map((c) => (
                <tr key={c.sr_no}>
                  <td><Link to={`/contracts/${c.sr_no}`}>{c.sr_no}</Link></td>
                  <td>{c.vendor_name}</td>
                  <td>{c.contract_service}</td>
                  <td>{c.department_name || '—'}</td>
                  <td>{c.end_date || '—'}</td>
                  <td>{c.contract_value != null ? `${c.currency} ${c.contract_value.toLocaleString('en-IN')}` : '—'}</td>
                  <td><span className={`badge ${c.status}`}>{c.status}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}

export default function Dashboard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [window, setWindow] = useState('30')

  useEffect(() => {
    api.get('/dashboard').then(setData).catch((e) => setError(e.message))
  }, [])

  if (error) return <div className="error">{error}</div>
  if (!data) return <p>Loading…</p>

  const expiring = data.expiring[window]
  return (
    <div>
      <h2>Dashboard</h2>
      <ContractSearch />
      <div className="statgrid">
        <div className="stat">
          <div className="num">{data.pending_validation}</div>
          <div className="label"><Link to="/validation">Contracts pending validation</Link></div>
        </div>
        <div className="stat"><div className="num">{data.total_validated}</div><div className="label">Active validated contracts</div></div>
        <div className="stat"><div className="num">{data.expiring['30'].count}</div><div className="label">Expiring in 30 days</div></div>
        <div className="stat"><div className="num">{data.expiring['60'].count}</div><div className="label">Expiring in 60 days</div></div>
        <div className="stat"><div className="num">{data.expiring['90'].count}</div><div className="label">Expiring in 90 days</div></div>
        <div className="stat"><div className="num">{data.failed_extractions.length}</div><div className="label"><Link to="/ingestion">Failed extractions</Link></div></div>
      </div>

      <div className="card">
        <h3>Upcoming expirations by department</h3>
        <div className="toolbar">
          <select value={window} onChange={(e) => setWindow(e.target.value)}>
            <option value="30">Next 30 days</option>
            <option value="60">Next 60 days</option>
            <option value="90">Next 90 days</option>
          </select>
        </div>
        {Object.keys(expiring.by_department).length === 0 && <p className="hint">Nothing expiring in this window.</p>}
        {Object.entries(expiring.by_department).map(([dept, contracts]) => (
          <div key={dept}>
            <strong>{dept}</strong> ({contracts.length})
            <table className="grid">
              <tbody>
                {contracts.map((c) => (
                  <tr key={c.sr_no}>
                    <td><Link to={`/contracts/${c.sr_no}`}>#{c.sr_no}</Link></td>
                    <td>{c.vendor_name}</td>
                    <td>{c.contract_service}</td>
                    <td>{c.end_date}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>

      <div className="card">
        <h3>Department-wise contracts &amp; value</h3>
        <table className="grid">
          <thead><tr><th>Department</th><th>Contracts</th><th>Total value</th></tr></thead>
          <tbody>
            {data.departments.map((d) => (
              <tr key={d.name}><td>{d.name}</td><td>{d.contract_count}</td><td>{d.total_value.toLocaleString('en-IN')}</td></tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h3>Recent ingestion activity</h3>
        <table className="grid">
          <thead><tr><th>File</th><th>Status</th><th>Detected</th></tr></thead>
          <tbody>
            {data.recent_ingestion.map((f) => (
              <tr key={f.id}>
                <td>{f.filename}</td>
                <td><span className={`badge ${f.status}`}>{f.status}</span></td>
                <td>{new Date(f.detected_at).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
