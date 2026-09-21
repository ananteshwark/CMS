import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'

const EMPTY = { title: '', description: '', owner_id: '', due_date: '', priority: 'normal' }

function entityLink(t) {
  if (t.entity_type === 'contract') return `/contracts/${t.entity_id}`
  if (t.entity_type === 'contract_draft') return `/authoring/drafts/${t.entity_id}`
  return null
}

export default function Tasks() {
  const { t } = useI18n()
  const [tasks, setTasks] = useState([])
  const [users, setUsers] = useState([])
  const [statusFilter, setStatusFilter] = useState('open')
  const [form, setForm] = useState(EMPTY)
  const [error, setError] = useState(null)

  const load = useCallback(() => {
    api.get(`/tasks?mine=true${statusFilter ? `&status=${statusFilter}` : ''}`)
      .then((r) => setTasks(r.tasks)).catch((e) => setError(e.message))
  }, [statusFilter])
  useEffect(() => { load() }, [load])
  useEffect(() => { api.get('/auth/users-lite').then(setUsers).catch(() => {}) }, [])

  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value })

  async function create() {
    if (!form.title.trim()) return
    setError(null)
    try {
      await api.post('/tasks', {
        ...form,
        owner_id: form.owner_id ? Number(form.owner_id) : null,
        due_date: form.due_date || null,
      })
      setForm(EMPTY); load()
    } catch (e) { setError(e.message) }
  }
  async function toggle(t) {
    try { await api.patch(`/tasks/${t.id}`, { status: t.status === 'done' ? 'open' : 'done' }); load() }
    catch (e) { setError(e.message) }
  }
  async function remove(id) {
    try { await api.del(`/tasks/${id}`); load() } catch (e) { setError(e.message) }
  }

  const overdue = (t) => t.status === 'open' && t.due_date && t.due_date < new Date().toISOString().slice(0, 10)

  return (
    <div>
      <div className="toolbar" style={{ alignItems: 'center' }}>
        <h2 style={{ margin: 0 }}>{t('tasks.title')}</h2>
        <span className="spacer" />
        <select aria-label={t('tasks.statusFilter')} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          <option value="open">{t('tasks.open')}</option>
          <option value="done">{t('tasks.done')}</option>
          <option value="">{t('tasks.all')}</option>
        </select>
      </div>
      {error && <div className="error">{error}</div>}

      <div className="card">
        <div className="toolbar" style={{ margin: 0, flexWrap: 'wrap' }}>
          <input placeholder={t('tasks.newPlaceholder')} aria-label={t('tasks.newPlaceholder')}
            value={form.title} onChange={set('title')} style={{ flex: 2, minWidth: 200 }}
            onKeyDown={(e) => { if (e.key === 'Enter') create() }} />
          <select aria-label={t('tasks.ownerLabel')} value={form.owner_id} onChange={set('owner_id')}>
            <option value="">{t('tasks.assignToMe')}</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <input type="date" value={form.due_date} onChange={set('due_date')}
            aria-label={t('tasks.dueDate')} title={t('tasks.dueDate')} />
          <select aria-label={t('tasks.priorityLabel')} value={form.priority} onChange={set('priority')}>
            <option value="low">{t('priority.low')}</option>
            <option value="normal">{t('priority.normal')}</option>
            <option value="high">{t('priority.high')}</option>
          </select>
          <button disabled={!form.title.trim()} onClick={create}>{t('tasks.add')}</button>
        </div>
      </div>

      <table className="grid">
        <thead><tr><th></th><th>{t('tasks.colTask')}</th><th>{t('tasks.colOwner')}</th>
          <th>{t('tasks.colDue')}</th><th>{t('tasks.colPriority')}</th><th>{t('tasks.colLinked')}</th><th></th></tr></thead>
        <tbody>
          {/* `row`, not `t` — `t` is the translator in this scope now. */}
          {tasks.map((row) => (
            <tr key={row.id} style={row.status === 'done' ? { opacity: 0.6 } : undefined}>
              <td><input type="checkbox" style={{ width: 'auto' }} aria-label={t('tasks.markDone', { title: row.title })}
                checked={row.status === 'done'} onChange={() => toggle(row)} /></td>
              <td style={row.status === 'done' ? { textDecoration: 'line-through' } : undefined}>
                {row.title}{row.description && <div className="hint">{row.description}</div>}
              </td>
              <td>{row.owner_name || '—'}</td>
              <td>{overdue(row) ? <span className="badge REJECTED">{row.due_date}</span> : (row.due_date || '—')}</td>
              <td>{row.priority === 'high'
                ? <span className="badge warn">{t('priority.high')}</span>
                : t(`priority.${row.priority}`)}</td>
              <td>{entityLink(row) ? <Link to={entityLink(row)}>{row.entity_type === 'contract' ? `#${row.entity_id}` : t('tasks.draft')}</Link> : '—'}</td>
              <td><button className="danger" aria-label={t('tasks.remove', { title: row.title })} onClick={() => remove(row.id)}>×</button></td>
            </tr>
          ))}
          {tasks.length === 0 && <tr><td colSpan="7" className="hint">{t('tasks.empty')}</td></tr>}
        </tbody>
      </table>
    </div>
  )
}
