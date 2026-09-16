import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { confirmDialog } from '../confirm'

// The three classes, in the words someone choosing one needs: not the level's
// name, but who ends up able to read the contract.
const LEVELS = [
  ['STANDARD', 'Standard', 'Anyone who can open the contracts register.'],
  ['CONFIDENTIAL', 'Confidential', 'The owning department, the assignee, and anyone listed below.'],
  ['RESTRICTED', 'Restricted', 'Only the assignee and the people listed below — not the whole department.'],
]

/**
 * Who may read this contract, and who has been let in by name.
 *
 * Only rendered for administrators: classification is deliberately not a
 * self-service control, because a user who could raise it could hide a contract
 * from the people who oversee the register, and one who could lower it could
 * expose a contract the business classified on purpose.
 */
export default function ContractAccess({ srNo, onChange }) {
  const [state, setState] = useState(null)
  const [users, setUsers] = useState([])
  const [pick, setPick] = useState('')
  const [reason, setReason] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      setState(await api.get(`/contracts/${srNo}/access`))
    } catch (e) { setError(e.message) }
  }, [srNo])

  // Fetched with a cancel guard rather than by calling `load` directly: the
  // panel can be unmounted while the request is in flight, and setting state
  // afterwards is both a warning and a real leak.
  useEffect(() => {
    let cancelled = false
    api.get(`/contracts/${srNo}/access`)
      .then((d) => { if (!cancelled) setState(d) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [srNo])

  useEffect(() => {
    let cancelled = false
    api.get('/users')
      .then((r) => { if (!cancelled) setUsers(r.items || r || []) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  async function setLevel(level) {
    setError(null); setBusy(true)
    try {
      await api.put(`/contracts/${srNo}/confidentiality`, { level })
      await load()
      onChange?.()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function grant() {
    if (!pick) return
    setError(null); setBusy(true)
    try {
      await api.post(`/contracts/${srNo}/access`, { user_id: Number(pick), reason: reason.trim() })
      setPick(''); setReason('')
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function revoke(g) {
    const ok = await confirmDialog({
      title: 'Remove access?',
      message: `${g.user_name || g.user_email} will no longer be able to open this contract.`,
      confirmText: 'Remove access',
    })
    if (!ok) return
    setError(null); setBusy(true)
    try {
      await api.delete(`/contracts/${srNo}/access/${g.user_id}`)
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  if (!state) return null
  const classified = state.confidentiality !== 'STANDARD'
  const granted = new Set(state.grants.map((g) => g.user_id))

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3 style={{ marginTop: 0 }}>Who can read this contract</h3>
      {error && <div className="error">{error}</div>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 4 }}>
        {LEVELS.map(([value, label, help]) => (
          <button
            key={value}
            type="button"
            disabled={busy}
            className={state.confidentiality === value ? '' : 'secondary'}
            title={help}
            onClick={() => setLevel(value)}
          >{label}</button>
        ))}
      </div>
      <p className="hint">{LEVELS.find(([v]) => v === state.confidentiality)?.[2]}</p>

      {classified && (
        <>
          <h4 style={{ marginBottom: 6 }}>People granted access</h4>
          {state.grants.length === 0 ? (
            <p className="hint">Nobody has been granted access individually.</p>
          ) : (
            <table className="grid">
              <thead>
                <tr><th>Person</th><th>Reason</th><th>Granted by</th><th /></tr>
              </thead>
              <tbody>
                {state.grants.map((g) => (
                  <tr key={g.id}>
                    <td>{g.user_name || g.user_email}</td>
                    <td>{g.reason || <span className="hint">no reason recorded</span>}</td>
                    <td>{g.granted_by || '—'}</td>
                    <td>
                      <button className="secondary" disabled={busy} onClick={() => revoke(g)}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div className="toolbar" style={{ marginTop: 10, alignItems: 'flex-end' }}>
            <div>
              <label htmlFor={`grant-user-${srNo}`}>Give access to</label>
              <select id={`grant-user-${srNo}`} value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">Choose a person…</option>
                {users.filter((u) => !granted.has(u.id)).map((u) => (
                  <option key={u.id} value={u.id}>{u.name} ({u.email})</option>
                ))}
              </select>
            </div>
            <div style={{ flex: '1 1 240px' }}>
              <label htmlFor={`grant-reason-${srNo}`}>Reason</label>
              <input
                id={`grant-reason-${srNo}`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. handling the renewal"
              />
            </div>
            <button disabled={busy || !pick} onClick={grant}>Grant access</button>
          </div>
          {/* The reason is the part an auditor reads, so it is asked for at the
              moment the access is given rather than reconstructed later. */}
          <p className="hint">Recorded in the audit log with your name and the reason.</p>
        </>
      )}
    </div>
  )
}
