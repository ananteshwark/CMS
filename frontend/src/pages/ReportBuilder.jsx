import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { useAuth } from '../auth'
import { useI18n } from '../i18n'
import Modal from '../components/Modal'

// Custom report builder (G8): saved definitions (filters + columns), run/preview,
// CSV export, and scheduled email delivery.

const EMPTY = {
  name: '', description: '', filters: { contract_type: '', status: '', value_min: '', expiring_within_days: '' },
  columns: ['sr_no', 'vendor_name', 'contract_type', 'end_date', 'contract_value'],
  sort: '', schedule: 'none', schedule_day: '', recipients: '',
}

const SCHEDULES = ['none', 'daily', 'weekly', 'monthly']

// The columns the server can report on, mirroring COLUMNS in
// backend/app/services/report_builder.py. Admin-defined custom fields arrive
// as cf_* and keep the name they were given, which is not ours to translate.
const REPORT_COLUMNS = new Set([
  'sr_no', 'vendor_name', 'signing_entity', 'contract_type', 'department', 'status',
  'start_date', 'end_date', 'contract_value', 'currency', 'savings_amount',
  'contract_service', 'payment_term', 'notice_period', 'days_to_expiry',
])

export default function ReportBuilder() {
  const { t, fmt } = useI18n()
  const { isAdmin } = useAuth()
  const [reports, setReports] = useState([])
  const [cols, setCols] = useState([])
  const [types, setTypes] = useState([])
  const [editing, setEditing] = useState(null)   // definition being edited (or EMPTY for new)
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)

  const colLabel = (c) => (REPORT_COLUMNS.has(c.key) ? t(`reportCol.${c.key}`) : c.label)

  const load = useCallback(() => api.get('/report-builder').then(setReports).catch((e) => setError(e.message)), [])
  useEffect(() => {
    load()
    api.get('/report-builder/columns').then((r) => setCols(r.columns)).catch(() => {})
    api.get('/contracts/types').then((r) => setTypes(r.types)).catch(() => {})
  }, [load])

  function startNew() { setEditing({ ...EMPTY }); setPreview(null) }
  function startEdit(d) {
    setEditing({
      ...d,
      filters: { contract_type: '', status: '', value_min: '', expiring_within_days: '', ...(d.filters || {}) },
      recipients: (d.recipients || []).join(', '),
      schedule_day: d.schedule_day ?? '',
    })
    setPreview(null)
  }

  function toBody(e) {
    return {
      name: e.name.trim(), description: e.description || null,
      filters: Object.fromEntries(Object.entries(e.filters).filter(([, v]) => v !== '' && v != null)),
      columns: e.columns, sort: e.sort || null, schedule: e.schedule,
      schedule_day: e.schedule_day === '' ? null : Number(e.schedule_day),
      recipients: e.recipients ? e.recipients.split(',').map((s) => s.trim()).filter(Boolean) : [],
    }
  }
  async function save() {
    if (!editing.name.trim()) return
    setError(null)
    try {
      if (editing.id) await api.put(`/report-builder/${editing.id}`, toBody(editing))
      else await api.post('/report-builder', toBody(editing))
      setEditing(null); load()
    } catch (e) { setError(e.message) }
  }
  async function remove(id) {
    try { await api.del(`/report-builder/${id}`); load(); if (editing?.id === id) setEditing(null) } catch (e) { setError(e.message) }
  }
  async function runPreview(id) {
    setError(null)
    try { setPreview(await api.post(`/report-builder/${id}/run`)) } catch (e) { setError(e.message) }
  }
  function exportCsv(d) {
    api.download(`/report-builder/${d.id}/export.csv`, `${d.name.replace(/\s+/g, '_').toLowerCase()}.csv`).catch((e) => setError(e.message))
  }
  async function sendNow(id) {
    setError(null); setMessage(t('reportBuilder.sending'))
    try { const r = await api.post(`/report-builder/${id}/send`); setMessage(r.detail); load() }
    catch (e) { setError(e.message); setMessage(null) }
  }

  const toggleCol = (key) => {
    const has = editing.columns.includes(key)
    setEditing({ ...editing, columns: has ? editing.columns.filter((c) => c !== key) : [...editing.columns, key] })
  }
  const setF = (k) => (e) => setEditing({ ...editing, filters: { ...editing.filters, [k]: e.target.value } })

  return (
    <div>
      <div className="toolbar" style={{ alignItems: 'center' }}>
        <h2 style={{ margin: 0 }}>{t('reportBuilder.title')}</h2>
        <span className="spacer" />
        {isAdmin && <button onClick={startNew}>{t('reportBuilder.newReport')}</button>}
      </div>
      <p className="hint">{t('reportBuilder.intro')}</p>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="card">
        <table className="grid">
          <thead><tr><th>{t('reportBuilder.colName')}</th><th>{t('reportBuilder.colSchedule')}</th>
            <th>{t('reportBuilder.colRecipients')}</th><th>{t('reportBuilder.colLastRun')}</th><th></th></tr></thead>
          <tbody>
            {reports.map((d) => (
              <tr key={d.id}>
                <td><strong>{d.name}</strong>{d.description && <div className="hint">{d.description}</div>}</td>
                <td>{d.schedule === 'none' ? '—' : <span className="badge">{t(`schedule.${d.schedule}`)}</span>}
                  {!d.active && <span className="badge REJECTED" style={{ marginLeft: 4 }}>{t('reportBuilder.off')}</span>}</td>
                <td className="hint">{(d.recipients || []).join(', ') || '—'}</td>
                <td className="hint">{d.last_run_at ? fmt.dateTime(d.last_run_at) : '—'}</td>
                <td>
                  <div className="toolbar" style={{ margin: 0 }}>
                    <button className="secondary" onClick={() => runPreview(d.id)}>{t('reportBuilder.run')}</button>
                    <button className="secondary" onClick={() => exportCsv(d)}>{t('reportBuilder.csv')}</button>
                    {isAdmin && d.recipients?.length > 0 && <button className="secondary" onClick={() => sendNow(d.id)}>{t('reportBuilder.send')}</button>}
                    {isAdmin && <button className="secondary" onClick={() => startEdit(d)}>{t('action.edit')}</button>}
                    {isAdmin && <button className="danger" aria-label={t('action.delete')} onClick={() => remove(d.id)}>×</button>}
                  </div>
                </td>
              </tr>
            ))}
            {reports.length === 0 && <tr><td colSpan="5" className="hint">{t('reportBuilder.noReports')}</td></tr>}
          </tbody>
        </table>
      </div>

      {preview && (
        <div className="card">
          <h3>{t('reportBuilder.preview')} <span className="hint">
            {t('reportBuilder.previewRows', { count: preview.total })}</span></h3>
          <div style={{ overflowX: 'auto' }}>
            <table className="grid">
              <thead><tr>{preview.columns.map((c) => <th key={c.key}>{colLabel(c)}</th>)}</tr></thead>
              <tbody>
                {preview.rows.slice(0, 100).map((row, i) => (
                  <tr key={i}>{row.map((v, j) => <td key={j}>{v == null ? '—' : String(v)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.total > 100 && <p className="hint">{t('reportBuilder.showingFirst')}</p>}
        </div>
      )}

      {editing && (
        <Modal onClose={() => setEditing(null)} style={{ maxWidth: 720 }}
               label={editing.id ? t('reportBuilder.editReport') : t('reportBuilder.newReport')}>
            <h3>{editing.id ? t('reportBuilder.editReport') : t('reportBuilder.newReport')}</h3>
            <label htmlFor="reportbuilder-name">{t('reportBuilder.colName')}</label>
            <input id="reportbuilder-name" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            <label htmlFor="reportbuilder-description">{t('reportBuilder.description')}</label>
            <input id="reportbuilder-description" value={editing.description || ''} onChange={(e) => setEditing({ ...editing, description: e.target.value })} />

            <h4>{t('reportBuilder.filters')}</h4>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label htmlFor="reportbuilder-contract-type">{t('reportBuilder.contractType')}</label>
                {/* The type sent is the register's own value, so only "Any" moves. */}
                <select id="reportbuilder-contract-type" value={editing.filters.contract_type} onChange={setF('contract_type')}>
                  <option value="">{t('reportBuilder.any')}</option>
                  {types.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="reportbuilder-status">{t('reportCol.status')}</label>
                <select id="reportbuilder-status" value={editing.filters.status} onChange={setF('status')}>
                  <option value="">{t('reportBuilder.statusDefault')}</option>
                  <option value="PENDING_VALIDATION">{t('status.PENDING_VALIDATION')}</option>
                  <option value="VALIDATED">{t('status.VALIDATED')}</option>
                </select>
              </div>
              <div>
                <label htmlFor="reportbuilder-min-value">{t('reportBuilder.minValue')}</label>
                <input id="reportbuilder-min-value" type="number" value={editing.filters.value_min} onChange={setF('value_min')} />
              </div>
              <div>
                <label htmlFor="reportbuilder-expiring-within-days">{t('reportBuilder.expiringWithin')}</label>
                <input id="reportbuilder-expiring-within-days" type="number" value={editing.filters.expiring_within_days} onChange={setF('expiring_within_days')} />
              </div>
            </div>

            <h4>{t('reportBuilder.columns')}</h4>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {cols.map((c) => (
                <label key={c.key} style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
                  <input type="checkbox" style={{ width: 'auto' }} checked={editing.columns.includes(c.key)} onChange={() => toggleCol(c.key)} /> {colLabel(c)}
                </label>
              ))}
            </div>

            <h4>{t('reportBuilder.scheduleDelivery')}</h4>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label htmlFor="reportbuilder-frequency">{t('reportBuilder.frequency')}</label>
                <select id="reportbuilder-frequency" value={editing.schedule} onChange={(e) => setEditing({ ...editing, schedule: e.target.value })}>
                  {SCHEDULES.map((s) => <option key={s} value={s}>{t(`schedule.${s}`)}</option>)}
                </select>
              </div>
              {(editing.schedule === 'weekly' || editing.schedule === 'monthly') && (
                <div>
                  <label htmlFor="reportbuilder-field">
                    {editing.schedule === 'weekly' ? t('reportBuilder.dayWeekly') : t('reportBuilder.dayMonthly')}
                  </label>
                  <input id="reportbuilder-field" type="number" value={editing.schedule_day} onChange={(e) => setEditing({ ...editing, schedule_day: e.target.value })} />
                </div>
              )}
              <div style={{ gridColumn: '1 / -1' }}>
                <label htmlFor="reportbuilder-recipients-comma-separated-emails">{t('reportBuilder.recipients')}</label>
                <input id="reportbuilder-recipients-comma-separated-emails" value={editing.recipients} onChange={(e) => setEditing({ ...editing, recipients: e.target.value })} placeholder={t('reportBuilder.recipientsPlaceholder')} />
              </div>
            </div>
            <label style={{ marginTop: 8, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
              <input type="checkbox" style={{ width: 'auto' }} checked={editing.active !== false} onChange={(e) => setEditing({ ...editing, active: e.target.checked })} /> {t('reportBuilder.active')}
            </label>

            <div className="toolbar" style={{ marginTop: 12 }}>
              <button disabled={!editing.name.trim()} onClick={save}>
                {editing.id ? t('action.save') : t('reportBuilder.create')}
              </button>
              <button className="secondary" onClick={() => setEditing(null)}>{t('action.cancel')}</button>
            </div>
        </Modal>
      )}
    </div>
  )
}
