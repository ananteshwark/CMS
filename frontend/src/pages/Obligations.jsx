import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'
import { usePersistedState } from '../usePersistedState'

// Obligation portfolio (G4/D1): every obligation across the repository, with
// owner/type/status filters, overdue surfacing, and inline completion.

const TYPES = ['', 'payment', 'report', 'renewal', 'notice', 'sla', 'insurance', 'audit', 'compliance', 'other']

function Stat({ label, value, tone }) {
  return (
    <div className="card" style={{ flex: 1, minWidth: 120, textAlign: 'center', margin: 0 }}>
      <div style={{ fontSize: '1.625rem', fontWeight: 700 }} className={tone ? `stat-${tone}` : undefined}>{value}</div>
      <div className="hint">{label}</div>
    </div>
  )
}

export default function Obligations() {
  const { t } = useI18n()
  const [stats, setStats] = useState(null)
  const [rows, setRows] = useState([])
  const [selected, setSelected] = useState([])
  const [users, setUsers] = useState([])
  const [error, setError] = useState(null)
  const [filters, setFilters] = usePersistedState('obligations.filters', {
    owner: '', status: 'PENDING', obligation_type: '', overdue: false,
  })

  const load = useCallback(() => {
    const p = new URLSearchParams()
    if (filters.owner) p.set('owner', filters.owner)
    if (filters.status) p.set('status', filters.status)
    if (filters.obligation_type) p.set('obligation_type', filters.obligation_type)
    if (filters.overdue) p.set('overdue', 'true')
    api.get(`/obligations?${p}`).then((r) => { setRows(r.obligations); setSelected([]) }).catch((e) => setError(e.message))
    api.get('/obligations/stats').then(setStats).catch(() => {})
  }, [filters])
  useEffect(() => { load() }, [load])
  useEffect(() => { api.get('/auth/users-lite').then(setUsers).catch(() => {}) }, [])

  const allChecked = rows.length > 0 && selected.length === rows.length
  const toggleOne = (id) => setSelected((s) => s.includes(id) ? s.filter((x) => x !== id) : [...s, id])
  const toggleAll = () => setSelected(allChecked ? [] : rows.map((r) => r.id))

  async function bulk(body) {
    if (selected.length === 0) return
    setError(null)
    try { await api.post('/obligations/bulk', { ids: selected, ...body }); load() }
    catch (e) { setError(e.message) }
  }

  const set = (k) => (e) => setFilters({ ...filters, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value })

  async function toggle(o) {
    try {
      await api.patch(`/contracts/${o.contract_id}/milestones/${o.id}`, { status: o.status === 'DONE' ? 'PENDING' : 'DONE' })
      load()
    } catch (e) { setError(e.message) }
  }

  return (
    <div>
      <h2>{t('obligations.title')}</h2>
      <p className="hint">{t('obligations.intro')}</p>
      {error && <div className="error">{error}</div>}

      {stats && (
        <div className="toolbar" style={{ gap: 10, margin: '10px 0' }}>
          <Stat label={t('obligations.statOpen')} value={stats.open} />
          <Stat label={t('obligations.statOverdue')} value={stats.overdue} tone={stats.overdue ? 'bad' : undefined} />
          <Stat label={t('obligations.statMine')} value={stats.mine_open} />
          <Stat label={t('obligations.statDone')} value={stats.done} />
        </div>
      )}

      <div className="card">
        <div className="toolbar" style={{ margin: 0, flexWrap: 'wrap' }}>
          <select aria-label={t('obligations.ownerFilter')} value={filters.owner} onChange={set('owner')}>
            <option value="">{t('obligations.allOwners')}</option>
            <option value="me">{t('obligations.assignedToMe')}</option>
          </select>
          <select aria-label={t('obligations.statusFilter')} value={filters.status} onChange={set('status')}>
            <option value="">{t('obligations.anyStatus')}</option>
            <option value="PENDING">{t('obligations.statOpen')}</option>
            <option value="DONE">{t('obligations.statDone')}</option>
          </select>
          <select aria-label={t('obligations.typeFilter')} value={filters.obligation_type} onChange={set('obligation_type')}>
            {TYPES.map((kind) => (
              <option key={kind} value={kind}>
                {kind ? t(`obligationType.${kind}`) : t('obligations.anyType')}
              </option>
            ))}
          </select>
          <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
            <input type="checkbox" style={{ width: 'auto' }} checked={filters.overdue} onChange={set('overdue')} /> {t('obligations.overdueOnly')}
          </label>
          <span className="spacer" />
          <button className="secondary" onClick={() => setFilters({ owner: '', status: 'PENDING', obligation_type: '', overdue: false })}>{t('action.clear')}</button>
        </div>
      </div>

      {selected.length > 0 && (
        <div className="card" style={{ position: 'sticky', top: 0, zIndex: 2 }}>
          <div className="toolbar" style={{ margin: 0, flexWrap: 'wrap', alignItems: 'center' }}>
            <strong>{t('obligations.selectedCount', { count: selected.length })}</strong>
            <button className="secondary" onClick={() => bulk({ action: 'complete' })}>✓ {t('obligations.markDone')}</button>
            <button className="secondary" onClick={() => bulk({ action: 'reopen' })}>↺ {t('obligations.reopen')}</button>
            <select aria-label={t('obligations.assignTo')} defaultValue="" onChange={(e) => { if (e.target.value) { bulk({ action: 'assign', owner_user_id: Number(e.target.value) }); e.target.value = '' } }}>
              <option value="">{t('obligations.assignTo')}</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
            <input type="date" aria-label={t('obligations.setDueDate')} onChange={(e) => { if (e.target.value) bulk({ action: 'due_date', due_date: e.target.value }) }} title={t('obligations.setDueDate')} />
            <span className="spacer" />
            <button className="secondary" onClick={() => setSelected([])}>{t('obligations.clearSelection')}</button>
          </div>
        </div>
      )}

      <table className="grid">
        <thead><tr>
          <th style={{ width: 28 }}><input type="checkbox" style={{ width: 'auto' }} checked={allChecked} onChange={toggleAll} aria-label={t('obligations.selectAll')} /></th>
          <th></th><th>{t('obligations.colObligation')}</th><th>{t('obligations.colContract')}</th>
          <th>{t('obligations.colType')}</th><th>{t('obligations.colOwner')}</th><th>{t('obligations.colDue')}</th>
        </tr></thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id} style={o.status === 'DONE' ? { opacity: 0.6 } : undefined}>
              <td><input type="checkbox" style={{ width: 'auto' }} checked={selected.includes(o.id)} onChange={() => toggleOne(o.id)} aria-label={t('obligations.selectOne', { title: o.title })} /></td>
              <td><input type="checkbox" style={{ width: 'auto' }} checked={o.status === 'DONE'} onChange={() => toggle(o)} aria-label={t('obligations.markDone')} /></td>
              <td style={o.status === 'DONE' ? { textDecoration: 'line-through' } : undefined}>
                {o.title}{o.ai_generated && <span className="badge ARCHIVED" style={{ marginLeft: 4 }}>AI</span>}
              </td>
              <td><Link to={`/contracts/${o.contract_id}`}>#{o.contract_id}</Link> <span className="hint">{o.vendor_name || ''}</span></td>
              <td>{o.obligation_type ? <span className="badge">{t(`obligationType.${o.obligation_type}`)}</span> : '—'}</td>
              <td className="hint">
                {o.owner_user_name || (o.owner_party === 'us' ? t('obligations.ownerUs') : o.owner_party === 'counterparty' ? t('obligations.ownerVendor') : o.owner_party === 'both' ? t('obligations.ownerBoth') : '—')}
                {o.frequency ? ` · ${o.frequency}` : ''}
              </td>
              <td>{o.overdue ? <span className="badge REJECTED">{o.due_date}</span> : (o.due_date || '—')}</td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan="7" className="hint">{t('obligations.empty')}</td></tr>}
        </tbody>
      </table>
    </div>
  )
}
