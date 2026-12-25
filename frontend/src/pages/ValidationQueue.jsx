import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'
import { useAuth } from '../auth'
import { confirmDialog, promptDialog } from '../confirm'
import { usePersistedState, clearPersisted } from '../usePersistedState'

const K = 'cms_filters_validation'

export default function ValidationQueue() {
  const { t, fmt } = useI18n()
  const { canValidate, user } = useAuth()
  const [rows, setRows] = useState([])
  const [departments, setDepartments] = useState([])
  // Filters are persisted so they're retained across navigation until cleared.
  const [sort, setSort] = usePersistedState(`${K}_sort`, 'detected_at')
  const [order, setOrder] = usePersistedState(`${K}_order`, 'desc')
  const [deptId, setDeptId] = usePersistedState(`${K}_dept`, '')
  const [vendor, setVendor] = usePersistedState(`${K}_vendor`, '')
  const [entity, setEntity] = usePersistedState(`${K}_entity`, '')
  const [entities, setEntities] = useState([])
  const [assigneeFilter, setAssigneeFilter] = usePersistedState(`${K}_assignee`, '')  // '' | 'me' | 'unassigned'
  const [selected, setSelected] = useState([])
  const [bulkDept, setBulkDept] = useState('')
  const [tags, setTags] = useState([])
  const [bulkTag, setBulkTag] = useState('')
  const [types, setTypes] = useState([])
  const [bulkType, setBulkType] = useState('')
  const [assignees, setAssignees] = useState([])
  const [bulkAssignee, setBulkAssignee] = useState('')
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)

  useEffect(() => {
    api.get('/departments').then(setDepartments).catch(() => {})
    api.get('/tags').then(setTags).catch(() => {})
    api.get('/contracts/types').then((r) => setTypes(r.types)).catch(() => {})
    api.get('/contracts/signing-entities').then((r) => setEntities(r.entities)).catch(() => {})
    api.get('/auth/assignable-users').then(setAssignees).catch(() => {})
  }, [])

  const load = useCallback(() => {
    const params = new URLSearchParams({ sort, order })
    if (deptId) params.set('department_id', deptId)
    if (vendor) params.set('vendor', vendor)
    if (entity) params.set('signing_entity', entity)
    if (assigneeFilter === 'me' && user) params.set('assignee_id', user.id)
    else if (assigneeFilter === 'unassigned') params.set('assignee_id', 0)
    api.get(`/contracts/validation-queue?${params}`).then((r) => {
      setRows(r)
      setSelected((sel) => sel.filter((id) => r.some((c) => c.sr_no === id)))
    }).catch((e) => setError(e.message))
  }, [sort, order, deptId, vendor, entity, assigneeFilter, user])

  async function assignOne(sr_no, userId) {
    setError(null)
    try {
      await api.put(`/contracts/${sr_no}/assignee`, { user_id: userId })
      load()
    } catch (e) { setError(e.message) }
  }

  useEffect(load, [load])

  function toggle(sr) {
    setSelected((s) => (s.includes(sr) ? s.filter((x) => x !== sr) : [...s, sr]))
  }
  const allSelected = rows.length > 0 && selected.length === rows.length
  function toggleAll() {
    setSelected(allSelected ? [] : rows.map((c) => c.sr_no))
  }

  async function runBulk(action, extra = {}) {
    setError(null); setMessage(null)
    try {
      const res = await api.post('/contracts/bulk', { sr_nos: selected, action, ...extra })
      let msg = t('validation.bulkResult', { count: res.updated_count })
      if (res.skipped.length) {
        const detail = res.skipped.slice(0, 3).map((s) => `#${s.sr_no}: ${s.reason}`).join('; ')
        msg += t('validation.bulkSkipped', {
          count: res.skipped.length,
          detail: detail + (res.skipped.length > 3 ? '…' : ''),
        })
      }
      setMessage(msg)
      setSelected([])
      load()
    } catch (e) { setError(e.message) }
  }

  return (
    <div>
      <h2>{t('validation.title')}</h2>
      <div className="toolbar">
        <select aria-label={t('validation.sortBy')} value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="detected_at">{t('validation.sortDate')}</option>
          <option value="department">{t('validation.sortDepartment')}</option>
          <option value="vendor">{t('validation.sortVendor')}</option>
          <option value="confidence">{t('validation.sortConfidence')}</option>
        </select>
        <select aria-label={t('validation.sortDirection')} value={order} onChange={(e) => setOrder(e.target.value)}>
          <option value="desc">{t('validation.descending')}</option>
          <option value="asc">{t('validation.ascending')}</option>
        </select>
        <select aria-label={t('validation.departmentFilter')} value={deptId} onChange={(e) => setDeptId(e.target.value)}>
          <option value="">{t('validation.allDepartments')}</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <input placeholder={t('validation.filterCounterparty')} aria-label={t('validation.filterCounterparty')}
          value={vendor} onChange={(e) => setVendor(e.target.value)} />
        <select aria-label={t('validation.entityFilter')} value={entity} onChange={(e) => setEntity(e.target.value)}>
          <option value="">{t('validation.allEntities')}</option>
          {entities.map((en) => <option key={en}>{en}</option>)}
        </select>
        <select aria-label={t('validation.assigneeFilter')} value={assigneeFilter} onChange={(e) => setAssigneeFilter(e.target.value)}>
          <option value="">{t('validation.allAssignees')}</option>
          <option value="me">{t('validation.assignedToMe')}</option>
          <option value="unassigned">{t('validation.unassignedOption')}</option>
        </select>
        {(deptId || vendor || entity || assigneeFilter || sort !== 'detected_at' || order !== 'desc') && (
          <button className="secondary" onClick={() => {
            setSort('detected_at'); setOrder('desc'); setDeptId(''); setVendor(''); setEntity(''); setAssigneeFilter('')
            clearPersisted(`${K}_sort`, `${K}_order`, `${K}_dept`, `${K}_vendor`, `${K}_entity`, `${K}_assignee`)
          }}>{t('validation.clearFilters')}</button>
        )}
        <span className="hint">{t('validation.pendingCount', { count: rows.length })}</span>
      </div>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      {canValidate && selected.length > 0 && (
        <div className="card" style={{ padding: '10px 14px' }}>
          <div className="toolbar" style={{ margin: 0 }}>
            <strong>{t('validation.selectedCount', { count: selected.length })}</strong>
            <span className="spacer" />
            <select aria-label={t('validation.assignDepartment')} value={bulkDept} onChange={(e) => setBulkDept(e.target.value)}>
              <option value="">{t('validation.assignDepartment')}</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <button disabled={!bulkDept} onClick={() => runBulk('assign_department', { department_id: Number(bulkDept) })}>{t('validation.assign')}</button>
            {tags.length > 0 && (
              <>
                <select aria-label={t('validation.tag')} value={bulkTag} onChange={(e) => setBulkTag(e.target.value)}>
                  <option value="">{t('validation.tag')}</option>
                  {tags.map((tag) => <option key={tag.id} value={tag.id}>{tag.name}</option>)}
                </select>
                <button className="secondary" disabled={!bulkTag} onClick={() => runBulk('add_tags', { tag_ids: [Number(bulkTag)] })}>{t('validation.addTag')}</button>
                <button className="secondary" disabled={!bulkTag} onClick={() => runBulk('remove_tags', { tag_ids: [Number(bulkTag)] })}>{t('validation.removeTag')}</button>
              </>
            )}
            {types.length > 0 && (
              <>
                <select aria-label={t('validation.setTypeOption')} value={bulkType} onChange={(e) => setBulkType(e.target.value)}>
                  <option value="">{t('validation.setTypeOption')}</option>
                  {types.map((kind) => <option key={kind}>{kind}</option>)}
                </select>
                <button className="secondary" disabled={!bulkType} onClick={() => runBulk('set_type', { contract_type: bulkType })}>{t('validation.setType')}</button>
              </>
            )}
            {assignees.length > 0 && (
              <>
                <select aria-label={t('validation.assignTo')} value={bulkAssignee} onChange={(e) => setBulkAssignee(e.target.value)}>
                  <option value="">{t('validation.assignTo')}</option>
                  <option value="none">{t('validation.unassign')}</option>
                  {assignees.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
                <button className="secondary" disabled={!bulkAssignee} onClick={() => runBulk('assign_user', { user_id: bulkAssignee === 'none' ? null : Number(bulkAssignee) })}>{t('validation.assign')}</button>
              </>
            )}
            <button className="secondary" onClick={async () => {
              if (await confirmDialog(t('validation.reExtractConfirm', { count: selected.length }),
                { title: t('validation.reExtract'), confirmLabel: t('validation.reExtract') })) runBulk('re_extract')
            }}>{t('validation.reExtract')}</button>
            <button onClick={() => runBulk('validate')}>{t('validation.validateComplete')}</button>
            <button className="danger" onClick={async () => {
              const reason = await promptDialog(t('validation.rejectPrompt'),
                { title: t('validation.rejectTitle'), confirmLabel: t('validation.reject'), danger: true, required: true, placeholder: t('validation.rejectPlaceholder') })
              if (reason && reason.trim()) runBulk('reject', { reason: reason.trim() })
            }}>{t('validation.reject')}</button>
          </div>
          <p className="hint" style={{ margin: '6px 0 0' }}>
            {t('validation.completeHint')}
          </p>
        </div>
      )}

      <table className="grid">
        <thead>
          <tr>
            {canValidate && (
              <th>
                <input type="checkbox" aria-label={t('validation.selectAll')}
                       style={{ width: 'auto' }} checked={allSelected} onChange={toggleAll} />
              </th>
            )}
            <th>#</th><th>{t('validation.colEntity')}</th><th>{t('validation.colCounterparty')}</th>
            <th>{t('validation.colService')}</th><th>{t('validation.colType')}</th>
            <th>{t('validation.colValue')}</th><th>{t('validation.colAssignee')}</th>
            <th>{t('validation.colStart')}</th><th>{t('validation.colEnd')}</th>
            <th>{t('validation.colConfidence')}</th><th>{t('validation.colCompleteness')}</th><th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.sr_no}>
              {canValidate && (
                <td>
                  <input type="checkbox" aria-label={t('validation.selectOne', { sr: c.sr_no })}
                         style={{ width: 'auto' }} checked={selected.includes(c.sr_no)}
                         onChange={() => toggle(c.sr_no)} />
                </td>
              )}
              <td>{c.sr_no}</td>
              <td>{c.signing_entity || '—'}</td>
              <td>{c.vendor_name}</td>
              <td>{c.contract_service}</td>
              <td>{c.contract_type || '—'}</td>
              <td>{c.contract_value != null ? fmt.currency(c.contract_value, c.currency || 'INR') : '—'}</td>
              <td>
                {canValidate ? (
                  <select aria-label={t('validation.colAssignee')} value={c.assignee_id || ''} onChange={(e) => assignOne(c.sr_no, e.target.value ? Number(e.target.value) : null)}>
                    <option value="">{t('validation.unassigned')}</option>
                    {assignees.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                ) : (c.assignee_name || '—')}
              </td>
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
              <td><Link className="btn" to={`/validation/${c.sr_no}`}>{t('validation.validate')}</Link></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
