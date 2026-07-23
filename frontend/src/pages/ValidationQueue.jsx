import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'

export default function ValidationQueue() {
  const [rows, setRows] = useState([])
  const [departments, setDepartments] = useState([])
  const [sort, setSort] = useState('detected_at')
  const [order, setOrder] = useState('desc')
  const [deptId, setDeptId] = useState('')
  const [vendor, setVendor] = useState('')
  const [error, setError] = useState(null)

  useEffect(() => {
    api.get('/departments').then(setDepartments).catch(() => {})
  }, [])

  useEffect(() => {
    const params = new URLSearchParams({ sort, order })
    if (deptId) params.set('department_id', deptId)
    if (vendor) params.set('vendor', vendor)
    api.get(`/contracts/validation-queue?${params}`).then(setRows).catch((e) => setError(e.message))
  }, [sort, order, deptId, vendor])

  return (
    <div>
      <h2>Validation Queue</h2>
      <div className="toolbar">
        <select value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="detected_at">Sort: date</option>
          <option value="department">Sort: department</option>
          <option value="vendor">Sort: vendor</option>
          <option value="confidence">Sort: confidence</option>
        </select>
        <select value={order} onChange={(e) => setOrder(e.target.value)}>
          <option value="desc">Desc</option>
          <option value="asc">Asc</option>
        </select>
        <select value={deptId} onChange={(e) => setDeptId(e.target.value)}>
          <option value="">All departments</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <input placeholder="Filter vendor…" value={vendor} onChange={(e) => setVendor(e.target.value)} />
        <span className="hint">{rows.length} pending</span>
      </div>
      {error && <div className="error">{error}</div>}
      <table className="grid">
        <thead>
          <tr><th>#</th><th>Vendor</th><th>Service</th><th>Department</th><th>Start</th><th>End</th>
            <th>Min confidence</th><th>Completeness</th><th></th></tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.sr_no}>
              <td>{c.sr_no}</td>
              <td>{c.vendor_name}</td>
              <td>{c.contract_service}</td>
              <td>{c.department_name || '—'}</td>
              <td>{c.start_date}</td>
              <td>{c.end_date}</td>
              <td>
                <span className={c.min_confidence < 0.8 ? 'badge warn' : 'badge VALIDATED'}>
                  {(c.min_confidence * 100).toFixed(0)}%
                </span>
              </td>
              <td>
                <div className="progressbar"><div style={{ width: `${c.completeness}%` }} /></div>
                <span className="hint"> {c.completeness}%</span>
              </td>
              <td><Link className="btn" to={`/validation/${c.sr_no}`}>Validate</Link></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
