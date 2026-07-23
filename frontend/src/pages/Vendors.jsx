import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'

export default function Vendors() {
  const { canValidate } = useAuth()
  const [rows, setRows] = useState([])
  const [q, setQ] = useState('')
  const [error, setError] = useState(null)
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState({ name: '', aliases: '', addresses: '' })

  const load = useCallback(() => {
    api.get(`/vendors${q ? `?q=${encodeURIComponent(q)}` : ''}`).then(setRows).catch((e) => setError(e.message))
  }, [q])

  useEffect(() => {
    const t = setTimeout(load, 250)
    return () => clearTimeout(t)
  }, [load])

  async function create() {
    try {
      await api.post('/vendors', {
        name: form.name,
        aliases: form.aliases.split(',').map((s) => s.trim()).filter(Boolean),
        addresses: form.addresses.split('\n').map((s) => s.trim()).filter(Boolean),
        contacts: [],
      })
      setCreating(false)
      setForm({ name: '', aliases: '', addresses: '' })
      load()
    } catch (e) {
      setError(e.message)
    }
  }

  return (
    <div>
      <h2>Vendor Master</h2>
      <div className="toolbar">
        <input placeholder="Search vendors (fuzzy)…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="spacer" />
        {canValidate && <button onClick={() => setCreating(true)}>+ New vendor</button>}
      </div>
      {error && <div className="error">{error}</div>}
      <table className="grid">
        <thead><tr><th>Vendor</th><th>Aliases</th><th>Addresses</th><th>Contracts</th><th></th></tr></thead>
        <tbody>
          {rows.map((v) => (
            <tr key={v.id}>
              <td><Link to={`/vendors/${v.id}`}>{v.name}</Link></td>
              <td>{v.aliases.join(', ') || '—'}</td>
              <td>{(v.addresses || []).join('; ') || '—'}</td>
              <td>{v.contract_count ?? 0}</td>
              <td><Link to={`/vendors/${v.id}`}>History →</Link></td>
            </tr>
          ))}
        </tbody>
      </table>

      {creating && (
        <div className="modal-backdrop">
          <div className="modal" style={{ maxWidth: 480 }}>
            <h3>New vendor</h3>
            <label>Name</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <label>Aliases (comma-separated)</label>
            <input value={form.aliases} onChange={(e) => setForm({ ...form, aliases: e.target.value })} />
            <label>Addresses (one per line)</label>
            <textarea rows={2} value={form.addresses} onChange={(e) => setForm({ ...form, addresses: e.target.value })} />
            <div className="toolbar" style={{ marginTop: 12 }}>
              <button disabled={!form.name} onClick={create}>Create</button>
              <button className="secondary" onClick={() => setCreating(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
