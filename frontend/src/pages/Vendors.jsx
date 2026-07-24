import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'

export default function Vendors() {
  const { canValidate } = useAuth()
  const [rows, setRows] = useState([])
  const [q, setQ] = useState('')
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState({ name: '', aliases: '', addresses: '' })
  const [selected, setSelected] = useState([])          // vendor ids checked for merge
  const [mergeTarget, setMergeTarget] = useState(null)  // survivor id while merge modal open

  const load = useCallback(() => {
    api.get(`/vendors${q ? `?q=${encodeURIComponent(q)}` : ''}`).then(setRows).catch((e) => setError(e.message))
  }, [q])

  useEffect(() => {
    const t = setTimeout(load, 250)
    return () => clearTimeout(t)
  }, [load])

  function toggle(id) {
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))
  }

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

  async function doMerge() {
    setError(null)
    const sources = selected.filter((id) => id !== mergeTarget)
    try {
      const res = await api.post(`/vendors/${mergeTarget}/merge`, { source_ids: sources })
      setMessage(`Merged ${res.absorbed.length} vendor(s) into ${res.target.name}; ${res.contracts_moved} contract(s) moved.`)
      setSelected([])
      setMergeTarget(null)
      load()
    } catch (e) {
      setError(e.message)
    }
  }

  const selectedVendors = rows.filter((v) => selected.includes(v.id))

  return (
    <div>
      <h2>Vendor Master</h2>
      <div className="toolbar">
        <input placeholder="Search vendors (fuzzy)…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="spacer" />
        {canValidate && selected.length >= 2 && (
          <button onClick={() => setMergeTarget(selected[0])}>Merge {selected.length} vendors…</button>
        )}
        {canValidate && <button onClick={() => setCreating(true)}>+ New vendor</button>}
      </div>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}
      <table className="grid">
        <thead>
          <tr>
            {canValidate && <th></th>}
            <th>Vendor</th><th>Aliases</th><th>Addresses</th><th>Contracts</th><th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((v) => (
            <tr key={v.id}>
              {canValidate && (
                <td><input type="checkbox" style={{ width: 'auto' }} checked={selected.includes(v.id)} onChange={() => toggle(v.id)} /></td>
              )}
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

      {mergeTarget && (
        <div className="modal-backdrop">
          <div className="modal" style={{ maxWidth: 520 }}>
            <h3>Merge vendors</h3>
            <p className="hint">
              Choose the vendor to <b>keep</b>. The others are folded into it: their
              contracts are re-pointed, their names become aliases, and they are
              archived. This cannot be undone automatically.
            </p>
            <label>Keep (survivor)</label>
            <select value={mergeTarget} onChange={(e) => setMergeTarget(Number(e.target.value))}>
              {selectedVendors.map((v) => (
                <option key={v.id} value={v.id}>{v.name} ({v.contract_count ?? 0} contracts)</option>
              ))}
            </select>
            <p style={{ marginTop: 10 }}>
              Folding in:{' '}
              {selectedVendors.filter((v) => v.id !== mergeTarget).map((v) => v.name).join(', ')}
            </p>
            <div className="toolbar" style={{ marginTop: 12 }}>
              <button onClick={doMerge}>Merge</button>
              <button className="secondary" onClick={() => setMergeTarget(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
