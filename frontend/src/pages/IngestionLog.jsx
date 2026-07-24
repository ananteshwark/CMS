import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'

const STATUSES = ['', 'QUEUED', 'EXTRACTING', 'EXTRACTED', 'PENDING_VALIDATION', 'VALIDATED', 'DUPLICATE', 'FAILED']

export default function IngestionLog() {
  const { canValidate } = useAuth()
  const [status, setStatus] = useState('')
  const [q, setQ] = useState('')
  const [data, setData] = useState({ total: 0, items: [] })
  const [error, setError] = useState(null)

  const load = useCallback(() => {
    const params = new URLSearchParams()
    if (status) params.set('status', status)
    if (q) params.set('q', q)
    api.get(`/ingestion?${params}`).then(setData).catch((e) => setError(e.message))
  }, [status, q])

  useEffect(() => {
    load()
    const timer = setInterval(load, 10000)
    return () => clearInterval(timer)
  }, [load])

  async function retry(id) {
    try {
      await api.post(`/ingestion/${id}/retry`)
      load()
    } catch (e) {
      setError(e.message)
    }
  }

  return (
    <div>
      <h2>Ingestion Log</h2>
      <div className="toolbar">
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          {STATUSES.map((s) => <option key={s} value={s}>{s || 'All statuses'}</option>)}
        </select>
        <input placeholder="Search filename…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="hint">{data.total} file(s) · auto-refreshes</span>
      </div>
      {error && <div className="error">{error}</div>}
      <table className="grid">
        <thead>
          <tr>
            <th>File</th><th>Source</th><th>Subfolder</th><th>Status</th><th>Detected</th><th>Processed</th>
            <th>Contract</th><th>Error / notes</th><th></th>
          </tr>
        </thead>
        <tbody>
          {data.items.map((f) => (
            <tr key={f.id}>
              <td title={f.path}>{f.filename}<div className="hint">{(f.size_bytes / 1024).toFixed(0)} KB · {f.sha256.slice(0, 10)}…</div></td>
              <td><span className="badge">{f.source === 'GDRIVE' ? 'Google Drive' : 'Local'}</span></td>
              <td>{f.subfolder}</td>
              <td><span className={`badge ${f.status}`}>{f.status}</span></td>
              <td>{new Date(f.detected_at).toLocaleString()}</td>
              <td>{f.processed_at ? new Date(f.processed_at).toLocaleString() : '—'}</td>
              <td>{f.contract_id ? <Link to={`/contracts/${f.contract_id}`}>#{f.contract_id}</Link> : '—'}</td>
              <td>
                {f.error}
                {f.duplicate_of_id && <div className="hint">Original ingestion: #{f.duplicate_of_id}</div>}
              </td>
              <td>
                {f.status === 'FAILED' && canValidate && (
                  <button onClick={() => retry(f.id)}>Retry</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
