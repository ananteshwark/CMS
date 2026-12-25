import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { useAuth } from '../auth'
import Modal from '../components/Modal'
import ReminderRehearsal from '../components/ReminderRehearsal'
import { useI18n } from '../i18n'

// What a rule can deliver on, mirroring CHANNELS in backend/app/api/rules_api.py.
// The value is the server's; the word beside it is the reader's.
const CHANNELS = { email: 'rules.channelEmail', slack: 'rules.channelSlack', teams: 'rules.channelTeams' }

// The outcomes the reminder log records. Anything the server adds later shows
// its own name rather than a key.
const LOG_STATUSES = ['SENT', 'SKIPPED', 'FAILED']

const EMPTY = {
  name: '', offsets: '90, 60, 30, 15, 7, 1', periodicity_days: '', post_expiry_days: '',
  escalation_after: '', escalation_email: '', department_ids: [], channels: ['email'],
  apply_scope: 'existing_and_new',
}

export default function Rules() {
  const { t, fmt } = useI18n()
  const { isAdmin } = useAuth()
  const [rules, setRules] = useState([])
  const [departments, setDepartments] = useState([])
  const [log, setLog] = useState([])
  const [logStatus, setLogStatus] = useState('')
  const [editing, setEditing] = useState(null) // null | {id?, ...form}
  const [rehearsing, setRehearsing] = useState(false)
  const [showTonight, setShowTonight] = useState(false)
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)

  const load = useCallback(() => {
    api.get('/rules').then(setRules).catch((e) => setError(e.message))
    api.get('/departments').then(setDepartments).catch(() => {})
  }, [])

  useEffect(load, [load])
  useEffect(() => {
    const p = logStatus ? `?status=${logStatus}` : ''
    api.get(`/rules/reminder-log${p}`).then(setLog).catch(() => {})
  }, [logStatus])

  function startEdit(rule) {
    setEditing(rule ? {
      id: rule.id,
      name: rule.name,
      offsets: rule.offsets.join(', '),
      periodicity_days: rule.periodicity_days ?? '',
      post_expiry_days: rule.post_expiry_days ?? '',
      escalation_after: rule.escalation_after ?? '',
      escalation_email: rule.escalation_email ?? '',
      department_ids: rule.department_ids,
      channels: rule.channels && rule.channels.length ? rule.channels : ['email'],
      apply_scope: 'existing_and_new',
    } : { ...EMPTY })
  }

  async function save() {
    const payload = {
      name: editing.name,
      offsets: editing.offsets.split(',').map((s) => Number(s.trim())).filter((n) => !isNaN(n)),
      periodicity_days: editing.periodicity_days ? Number(editing.periodicity_days) : null,
      post_expiry_days: editing.post_expiry_days ? Number(editing.post_expiry_days) : null,
      escalation_after: editing.escalation_after ? Number(editing.escalation_after) : null,
      escalation_email: editing.escalation_email || null,
      channels: editing.channels && editing.channels.length ? editing.channels : ['email'],
      department_ids: editing.department_ids,
      apply_scope: editing.apply_scope,
    }
    try {
      if (editing.id) await api.put(`/rules/${editing.id}`, payload)
      else await api.post('/rules', payload)
      setEditing(null)
      load()
    } catch (e) { setError(e.message) }
  }

  async function runNow() {
    try {
      const res = await api.post('/rules/run-now')
      setMessage(t('rules.ranReport', { count: res.reminders_fired }))
      load()
    } catch (e) { setError(e.message) }
  }

  const deptName = (id) => departments.find((d) => d.id === id)?.name || id

  return (
    <div>
      <h2>{t('rules.title')}</h2>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}
      <div className="toolbar">
        {isAdmin && <button onClick={() => startEdit(null)}>+ {t('rules.newRule')}</button>}
        {isAdmin && (
          <button className="secondary" onClick={() => setShowTonight((v) => !v)}>
            {t(showTonight ? 'rules.hideNextRun' : 'rules.seeNextRun')}
          </button>
        )}
        {/* Next to "Run daily check now", which is the button that actually
            sends. Looking first should be no further away than doing. */}
        {isAdmin && <button className="secondary" onClick={runNow}>{t('rules.runNow')}</button>}
      </div>
      {showTonight && <ReminderRehearsal onClose={() => setShowTonight(false)} />}

      <table className="grid">
        <thead>
          <tr><th>{t('rules.colRule')}</th><th>{t('rules.colOffsets')}</th><th>{t('rules.colThenEvery')}</th>
            <th>{t('rules.colAfterExpiry')}</th><th>{t('rules.colEscalation')}</th>
            <th>{t('rules.colDepartments')}</th><th></th></tr>
        </thead>
        <tbody>
          {rules.map((r) => (
            <tr key={r.id}>
              <td>{r.name}</td>
              <td>{r.offsets.join(', ')}</td>
              <td>{r.periodicity_days
                ? t('rules.everyUntilExpiry', { days: r.periodicity_days })
                : t('common.none')}</td>
              <td>{r.post_expiry_days
                ? t('rules.everyUntilAck', { days: r.post_expiry_days })
                : t('common.none')}</td>
              <td>{r.escalation_after
                ? t('rules.ccAfter', { email: r.escalation_email, count: r.escalation_after })
                : t('common.none')}</td>
              <td>{r.department_ids.map(deptName).join(', ') || t('common.none')}</td>
              <td>{isAdmin && <button className="secondary" onClick={() => startEdit(r)}>{t('action.edit')}</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {editing && (
        <Modal onClose={() => setEditing(null)} label={t(editing.id ? 'rules.editTitle' : 'rules.newTitle')} style={{ maxWidth: 560 }}>
          <h3>{t(editing.id ? 'rules.editTitle' : 'rules.newTitle')}</h3>
          <label htmlFor="rules-rule-name">{t('rules.name')}</label>
          <input id="rules-rule-name" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          <label htmlFor="rules-reminder-offsets-days-before">{t('rules.offsets')}</label>
          <input id="rules-reminder-offsets-days-before" value={editing.offsets} onChange={(e) => setEditing({ ...editing, offsets: e.target.value })} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="rules-then-every-n-days">{t('rules.periodicity')}</label>
              <input id="rules-then-every-n-days" type="number" value={editing.periodicity_days} onChange={(e) => setEditing({ ...editing, periodicity_days: e.target.value })} />
            </div>
            <div>
              <label htmlFor="rules-continue-every-n-days">{t('rules.postExpiry')}</label>
              <input id="rules-continue-every-n-days" type="number" value={editing.post_expiry_days} onChange={(e) => setEditing({ ...editing, post_expiry_days: e.target.value })} />
            </div>
            <div>
              <label htmlFor="rules-escalate-after-n-ignored">{t('rules.escalateAfter')}</label>
              <input id="rules-escalate-after-n-ignored" type="number" value={editing.escalation_after} onChange={(e) => setEditing({ ...editing, escalation_after: e.target.value })} />
            </div>
            <div>
              <label htmlFor="rules-escalation-contact-email">{t('rules.escalationEmail')}</label>
              <input id="rules-escalation-contact-email" value={editing.escalation_email} onChange={(e) => setEditing({ ...editing, escalation_email: e.target.value })} />
            </div>
          </div>
          <span className="field-label" id="rule-departments">{t('rules.departments')}</span>
          <div role="group" aria-labelledby="rule-departments">
            {departments.map((d) => (
              <label key={d.id} style={{ fontWeight: 400, display: 'inline-flex', gap: 4, marginRight: 14, alignItems: 'center' }}>
                <input type="checkbox" style={{ width: 'auto' }}
                  checked={editing.department_ids.includes(d.id)}
                  onChange={(e) => setEditing({
                    ...editing,
                    department_ids: e.target.checked
                      ? [...editing.department_ids, d.id]
                      : editing.department_ids.filter((x) => x !== d.id),
                  })} />
                {d.name}
              </label>
            ))}
          </div>
          <span className="field-label" id="rule-channels">{t('rules.channels')}</span>
          <div role="group" aria-labelledby="rule-channels">
            {Object.keys(CHANNELS).map((ch) => (
              <label key={ch} style={{ fontWeight: 400, display: 'inline-flex', gap: 4, marginRight: 14, alignItems: 'center' }}>
                <input type="checkbox" style={{ width: 'auto' }}
                  checked={editing.channels.includes(ch)}
                  onChange={(e) => setEditing({
                    ...editing,
                    channels: e.target.checked
                      ? [...editing.channels, ch]
                      : editing.channels.filter((x) => x !== ch),
                  })} />
                {t(CHANNELS[ch])}
              </label>
            ))}
          </div>
          <p className="hint">{t('rules.channelHint')}</p>
          <label htmlFor="rules-when-the-mapping-changes">{t('rules.applyScope')}</label>
          {/* The scope sent is the server's own value. */}
          <select id="rules-when-the-mapping-changes" value={editing.apply_scope} onChange={(e) => setEditing({ ...editing, apply_scope: e.target.value })}>
            <option value="existing_and_new">{t('val.existingAndNew')}</option>
            <option value="new_only">{t('val.newOnly')}</option>
          </select>
          <div className="toolbar" style={{ marginTop: 14 }}>
            <button disabled={!editing.name} onClick={save}>{t('rules.save')}</button>
            <button className="secondary" onClick={() => setRehearsing((v) => !v)}>
              {t(rehearsing ? 'rules.hideRehearsal' : 'rules.seeRehearsal')}
            </button>
            <button className="secondary" onClick={() => setEditing(null)}>{t('action.cancel')}</button>
          </div>
          {/* Inside the editor and above Save on purpose: the question "what
              does this do" is asked while deciding whether to save, not after.
              The rule passed here is the unsaved one on screen. */}
          {rehearsing && (
            <ReminderRehearsal rule={{
              id: editing.id || null,
              name: editing.name || t('rules.proposed'),
              offsets: String(editing.offsets || '')
                .split(',').map((x) => parseInt(x.trim(), 10)).filter(Number.isFinite),
              periodicity_days: editing.periodicity_days ? Number(editing.periodicity_days) : null,
              post_expiry_days: editing.post_expiry_days ? Number(editing.post_expiry_days) : null,
              escalation_after: editing.escalation_after ? Number(editing.escalation_after) : null,
              escalation_email: editing.escalation_email || null,
              channels: editing.channels,
              department_ids: editing.department_ids,
            }} />
          )}
        </Modal>
      )}

      <div className="card" style={{ marginTop: 18 }}>
        <h3>{t('rules.logTitle')}</h3>
        <div className="toolbar">
          {/* The status sent is the server's own value. */}
          <select aria-label={t('rules.statusFilter')} value={logStatus} onChange={(e) => setLogStatus(e.target.value)}>
            <option value="">{t('rules.allStatuses')}</option>
            {LOG_STATUSES.map((st) => <option key={st} value={st}>{t(`remStatus.${st}`)}</option>)}
          </select>
          <span className="hint">{t('rules.entries', { count: log.length })}</span>
          <span className="spacer" />
          <button className="secondary" onClick={() => {
            const p = logStatus ? `?status=${logStatus}` : ''
            api.download(`/rules/reminder-log/export${p}`, 'reminder_log.csv')
          }}>{t('rules.exportCsv')}</button>
        </div>
        <table className="grid">
          <thead><tr><th>{t('rules.colSent')}</th><th>{t('rules.colContract')}</th>
            <th>{t('rules.colCounterparty')}</th><th>{t('rules.colRecipient')}</th>
            <th>{t('rules.colChannel')}</th><th>{t('rules.colDaysToExpiry')}</th>
            <th>{t('rules.colStatus')}</th><th>{t('rules.colDetail')}</th></tr></thead>
          <tbody>
            {log.map((r) => (
              <tr key={r.id}>
                <td>{fmt.dateTime(r.sent_at)}</td>
                <td>#{r.contract_id}</td>
                <td>{r.vendor || t('common.none')}</td>
                <td>{r.recipient}{r.escalated && <span className="badge warn"> {t('rules.escalated')}</span>}</td>
                <td>{CHANNELS[r.channel] ? t(CHANNELS[r.channel]) : r.channel}</td>
                <td>{fmt.number(r.days_to_expiry)}</td>
                <td><span className={`badge ${r.delivery_status}`}>
                  {LOG_STATUSES.includes(r.delivery_status)
                    ? t(`remStatus.${r.delivery_status}`)
                    : r.delivery_status}
                </span></td>
                {/* The server composes this sentence. */}
                <td className="hint" data-i18n="data">{r.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
