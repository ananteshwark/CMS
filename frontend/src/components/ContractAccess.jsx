import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { confirmDialog } from '../confirm'
import { useT } from '../i18n'

// The three classes. Each is described in the words someone choosing one
// needs — not the level's name, but who ends up able to read the contract.
const LEVELS = ['STANDARD', 'CONFIDENTIAL', 'RESTRICTED']

/**
 * Who may read this contract, and who has been let in by name.
 *
 * Only rendered for administrators: classification is deliberately not a
 * self-service control, because a user who could raise it could hide a contract
 * from the people who oversee the register, and one who could lower it could
 * expose a contract the business classified on purpose.
 */
export default function ContractAccess({ srNo, onChange }) {
  const t = useT()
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
      title: t('access.removeTitle'),
      message: t('access.removeMessage', { name: g.user_name || g.user_email }),
      confirmText: t('access.removeConfirm'),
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
      <h3 style={{ marginTop: 0 }}>{t('access.title')}</h3>
      {error && <div className="error">{error}</div>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 4 }}>
        {/* The level sent is the server's own value. */}
        {LEVELS.map((value) => (
          <button
            key={value}
            type="button"
            disabled={busy}
            className={state.confidentiality === value ? '' : 'secondary'}
            title={t(`access.help${value}`)}
            onClick={() => setLevel(value)}
          >{t(`confidentiality.${value}`)}</button>
        ))}
      </div>
      <p className="hint">{t(`access.help${state.confidentiality}`)}</p>

      {classified && (
        <>
          <h4 style={{ marginBottom: 6 }}>{t('access.grantedTitle')}</h4>
          {state.grants.length === 0 ? (
            <p className="hint">{t('access.nobody')}</p>
          ) : (
            <table className="grid">
              <thead>
                <tr><th>{t('access.colPerson')}</th><th>{t('access.colReason')}</th>
                  <th>{t('access.colGrantedBy')}</th><th /></tr>
              </thead>
              <tbody>
                {state.grants.map((g) => (
                  <tr key={g.id}>
                    <td>{g.user_name || g.user_email}</td>
                    <td>{g.reason || <span className="hint">{t('access.noReason')}</span>}</td>
                    <td>{g.granted_by || '—'}</td>
                    <td>
                      <button className="secondary" disabled={busy} onClick={() => revoke(g)}>
                        {t('access.remove')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div className="toolbar" style={{ marginTop: 10, alignItems: 'flex-end' }}>
            <div>
              <label htmlFor={`grant-user-${srNo}`}>{t('access.giveAccessTo')}</label>
              <select id={`grant-user-${srNo}`} value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">{t('access.choosePerson')}</option>
                {users.filter((u) => !granted.has(u.id)).map((u) => (
                  <option key={u.id} value={u.id}>{t('access.personOption', { name: u.name, email: u.email })}</option>
                ))}
              </select>
            </div>
            <div style={{ flex: '1 1 240px' }}>
              <label htmlFor={`grant-reason-${srNo}`}>{t('access.reason')}</label>
              <input
                id={`grant-reason-${srNo}`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('access.reasonPlaceholder')}
              />
            </div>
            <button disabled={busy || !pick} onClick={grant}>{t('access.grant')}</button>
          </div>
          {/* The reason is the part an auditor reads, so it is asked for at the
              moment the access is given rather than reconstructed later. */}
          <p className="hint">{t('access.recorded')}</p>
        </>
      )}
    </div>
  )
}
