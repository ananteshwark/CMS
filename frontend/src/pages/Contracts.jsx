import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'

export default function Contracts() {
  const { canValidate } = useAuth()
  const [data, setData] = useState({ total: 0, items: [] })
  const [departments, setDepartments] = useState([])
  const [status, setStatus] = useState('')
  const [deptId, setDeptId] = useState('')
  const [q, setQ] = useState('')
  const [inText, setInText] = useState(false)
  const [page, setPage] = useState(0)
  const [error, setError] = useState(null)
  const PAGE = 50

  useEffect(() => { api.get('/departments').then(setDepartments).catch(() => {}) }, [])
  useEffect(() => { setPage(0) }, [status, deptId, q, inText])

  useEffect(() => {
    const t = setTimeout(() => {
      const params = new URLSearchParams({ limit: PAGE, offset: page * PAGE })
      if (status) params.set('status', status)
      if (deptId) params.set('department_id', deptId)
      if (q) params.set('q', q)
      if (inText) params.set('in_text', 'true')
      api.get(`/contracts?${params}`).then(setData).catch((e) => setError(e.message))
    }, 250)
    return () => clearTimeout(t)
  }, [status, deptId, q, inText, page])

  const maxPage = Math.max(0, Math.ceil(data.total / PAGE) - 1)

  return (
    <div>
      <h2>Contracts</h2>
      <div className="toolbar">
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {['PENDING_VALIDATION', 'VALIDATED', 'REJECTED', 'ARCHIVED'].map((s) => <option key={s}>{s}</option>)}
        </select>
        <select value={deptId} onChange={(e) => setDeptId(e.target.value)}>
          <option value="">All departments</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <input placeholder="Search vendor / PO / service…" value={q} onChange={(e) => setQ(e.target.value)} />
        <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400, whiteSpace: 'nowrap' }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={inText} onChange={(e) => setInText(e.target.checked)} /> in document text
        </label>
        <span className="hint">{data.total} contract(s)</span>
        <span className="spacer" />
        <button className="secondary" onClick={() => {
          const p = new URLSearchParams()
          if (status) p.set('status', status)
          if (deptId) p.set('department_id', deptId)
          if (q) p.set('q', q)
          if (inText) p.set('in_text', 'true')
          api.download(`/contracts/export?${p}`, 'contracts_export.xlsx')
        }}>Export view</button>
        {canValidate && <Link className="btn secondary" to="/contracts/import">Import</Link>}
        {canValidate && <Link className="btn" to="/contracts/new">+ New contract</Link>}
      </div>
      {error && <div className="error">{error}</div>}
      <table className="grid">
        <thead>
          <tr><th>#</th><th>Vendor</th><th>Service</th><th>Department</th><th>PO</th>
            <th>Start</th><th>End</th><th>Value</th><th>Status</th><th>Lifecycle</th></tr>
        </thead>
        <tbody>
          {data.items.map((c) => (
            <tr key={c.sr_no}>
              <td><Link to={`/contracts/${c.sr_no}`}>{c.sr_no}</Link></td>
              <td>{c.vendor_name}</td>
              <td>{c.contract_service}</td>
              <td>{c.department_name || '—'}</td>
              <td>{c.po_number || '—'}</td>
              <td>{c.start_date}</td>
              <td>{c.end_date}</td>
              <td>{c.contract_value != null ? c.contract_value.toLocaleString('en-IN') : '—'}</td>
              <td><span className={`badge ${c.status}`}>{c.status}</span></td>
              <td><span className={`badge ${c.lifecycle_status}`}>{c.lifecycle_status}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 12 }}>
        <button className="secondary" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>← Prev</button>
        <span className="hint">Page {page + 1} of {maxPage + 1}</span>
        <button className="secondary" disabled={page >= maxPage} onClick={() => setPage((p) => p + 1)}>Next →</button>
      </div>
    </div>
  )
}
