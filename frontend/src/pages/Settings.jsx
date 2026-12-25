import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import { confirmDialog } from '../confirm'
import LetterheadSettings from '../components/LetterheadSettings'
import SigningCertificate from '../components/SigningCertificate'
import BrandMark from '../components/BrandMark'
import MultiSelect from '../components/MultiSelect'
import Modal from '../components/Modal'
import PasswordRules from '../components/PasswordRules'
import { usePasswordPolicy } from '../passwordPolicy'
import { useBrand } from '../branding'
import { useI18n, useT } from '../i18n'

const ROLE_OPTIONS = ['SUPER_ADMIN', 'ADMIN', 'VALIDATOR', 'VIEWER', 'AUTHOR', 'LEGAL', 'APPROVER', 'REQUESTER']

// The shapes a custom field can take, mirroring FIELD_TYPES in
// backend/app/models.py. The value is the server's; the key beside it is what
// the reader sees, in the picker and in the table that lists existing fields.
const FIELD_TYPE_KEYS = {
  text: 'customFields.typeText',
  number: 'customFields.typeNumber',
  date: 'customFields.typeDate',
  select: 'customFields.typeSelect',
  bool: 'customFields.typeBool',
}
const FIELD_TYPES = Object.keys(FIELD_TYPE_KEYS)

/** The reader's name for a field type, falling back to the server's own word
 *  for a type this build does not know about. */
function fieldTypeLabel(kind, t) {
  return FIELD_TYPE_KEYS[kind] ? t(FIELD_TYPE_KEYS[kind]) : kind
}

// The roles a newly provisioned account may be given, in the order they are
// offered. Super Admin is deliberately absent: an account created by a sign-in
// must never arrive at the top of the application.
const PROVISION_ROLES = ['REQUESTER', 'VIEWER', 'VALIDATOR', 'AUTHOR', 'LEGAL', 'APPROVER', 'ADMIN']

// Suggested models per provider, roughly most→least capable. Larger models give
// better extraction accuracy; "Custom…" allows any other model id.
const MODEL_OPTIONS = {
  claude: ['claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5-20251001'],
  openai: ['gpt-4o', 'gpt-4.1', 'gpt-4o-mini', 'gpt-4.1-mini'],
  // The 1.5 series was withdrawn from the Gemini API — offering it here only
  // gets a 404 back at extraction time.
  gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'],
}

// One line describing what a poller last did. "Running" alone was
// unfalsifiable: a poller failing on every cycle looked exactly like a healthy
// one, so a misconfiguration could sit there for weeks importing nothing.
//
// The poller's own message is composed on the server and arrives in English —
// the limit described in docs/LOCALISATION.md. The sentence around it is ours.
function pollerHealth(state, notConfiguredKey, t, fmt) {
  if (!state.enabled) return t('health.disabled')
  if (!state.configured) return t(notConfiguredKey)
  const last = state.last_poll
  if (!last) return t('health.noPoll')
  const when = new Date(last.at)
  const stamp = Number.isNaN(when.getTime()) ? last.at : fmt.dateTime(last.at)
  return t('health.lastPoll', { when: stamp, message: last.message })
}

// Admin Settings is split into tabs so each configuration area is uncluttered.
const SETTINGS_TABS = ['general', 'google', 'signatures', 'notifications', 'workflow', 'prompts', 'accounts']

// Default signer roster is edited as one "Name | email | Role" per line.
function formatSigners(list) {
  return (list || []).map((s) => [s.name || '', s.email || '', s.role || 'Signer'].join(' | ')).join('\n')
}
function parseSigners(text) {
  return (text || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line, i) => {
    const [name, email, role] = line.split('|').map((x) => (x || '').trim())
    return { name: name || '', email: email || '', role: role || 'Signer', order: i + 1 }
  }).filter((s) => s.email)
}

function InternalEntitiesCard() {
  const t = useT()
  const [rows, setRows] = useState([])
  const [form, setForm] = useState({ name: '', aliases: '' })
  const [edit, setEdit] = useState(null)
  const [err, setErr] = useState(null)
  const [msg, setMsg] = useState(null)
  const [selected, setSelected] = useState([])          // ids checked for merge
  const [mergeTarget, setMergeTarget] = useState(null)  // survivor id while modal open
  const [captured, setCaptured] = useState(null)        // consolidation panel (null = hidden)
  const [capSel, setCapSel] = useState([])              // captured values checked
  const [capTarget, setCapTarget] = useState('')        // canonical name to re-point to
  const load = () => api.get('/internal-entities').then(setRows).catch(() => {})
  useEffect(() => { load() }, [])
  const parseAliases = (s) => (s || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean)
  const toggle = (id) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))

  async function create() {
    if (!form.name.trim()) return
    try { await api.post('/internal-entities', { name: form.name.trim(), aliases: parseAliases(form.aliases) }); setForm({ name: '', aliases: '' }); load() }
    catch (e) { setErr(e.message) }
  }
  async function save() {
    setErr(null); setMsg(null)
    try {
      const res = await api.put(`/internal-entities/${edit.id}`, { name: edit.name.trim(), aliases: parseAliases(edit.aliases_text) })
      if (res.contracts_repointed > 0) setMsg(t('entities.renamed', { name: res.name, count: res.contracts_repointed }))
      setEdit(null); load()
    } catch (e) { setErr(e.message) }
  }
  async function remove(id) {
    if (!await confirmDialog(t('entities.deleteConfirm'))) return
    try { await api.del(`/internal-entities/${id}`); load() } catch (e) { setErr(e.message) }
  }
  async function doMerge() {
    setErr(null); setMsg(null)
    const sources = selected.filter((id) => id !== mergeTarget)
    try {
      const res = await api.post(`/internal-entities/${mergeTarget}/merge`, { source_ids: sources })
      setMsg(t('entities.merged', { count: res.absorbed.length, target: res.target.name, moved: res.contracts_moved }))
      setSelected([]); setMergeTarget(null); load()
    } catch (e) { setErr(e.message) }
  }
  const selectedEntities = rows.filter((e) => selected.includes(e.id))

  async function openConsolidate() {
    setErr(null); setMsg(null); setCapSel([]); setCapTarget('')
    try { setCaptured((await api.get('/internal-entities/captured-values')).values) }
    catch (e) { setErr(e.message) }
  }
  async function repoint() {
    if (capSel.length === 0 || !capTarget) return
    try {
      const res = await api.post('/internal-entities/repoint', {
        from_values: capSel, to_name: capTarget, add_as_aliases: true,
      })
      setMsg(res.aliases_learned.length
        ? t('entities.repointedWithAliases', { moved: res.contracts_moved, target: capTarget, aliases: res.aliases_learned.length })
        : t('entities.repointed', { moved: res.contracts_moved, target: capTarget }))
      setCaptured((await api.get('/internal-entities/captured-values')).values)
      setCapSel([]); load()
    } catch (e) { setErr(e.message) }
  }

  return (
    <div role="group" aria-labelledby="org-entities-label" style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
      <span className="field-label" id="org-entities-label">{t('entities.label')}</span>
      <p className="hint">{t('entities.intro')}</p>
      {err && <div className="error">{err}</div>}
      {msg && <div className="success">{msg}</div>}
      {selected.length >= 2 && (
        <div className="toolbar" style={{ margin: '0 0 8px' }}>
          <button onClick={() => setMergeTarget(selected[0])}>{t('entities.mergeN', { count: selected.length })}</button>
          <button className="secondary" onClick={() => setSelected([])}>{t('entities.clearSelection')}</button>
        </div>
      )}
      <table className="grid">
        <thead><tr><th></th><th>{t('entities.colCanonical')}</th>
          <th>{t('entities.colAliases')}</th><th>{t('entities.colActions')}</th></tr></thead>
        <tbody>
          {rows.map((e) => (edit && edit.id === e.id ? (
            <tr key={e.id}>
              <td></td>
              <td><input aria-label={t('entities.colCanonical')} value={edit.name} onChange={(ev) => setEdit({ ...edit, name: ev.target.value })} /></td>
              <td><input aria-label={t('entities.colAliases')} value={edit.aliases_text} placeholder={t('entities.aliasPlaceholder')}
                onChange={(ev) => setEdit({ ...edit, aliases_text: ev.target.value })} /></td>
              <td><div className="toolbar" style={{ margin: 0 }}>
                <button disabled={!edit.name.trim()} onClick={save}>{t('action.save')}</button>
                <button className="secondary" onClick={() => setEdit(null)}>{t('action.cancel')}</button>
              </div></td>
            </tr>
          ) : (
            <tr key={e.id}>
              <td><input type="checkbox" style={{ width: 'auto' }} aria-label={t('entities.selectOne', { name: e.name })}
                checked={selected.includes(e.id)} onChange={() => toggle(e.id)} /></td>
              <td>{e.name}</td>
              <td className="hint">{(e.aliases || []).join(', ') || '—'}</td>
              <td><div className="toolbar" style={{ margin: 0 }}>
                <button className="secondary" onClick={() => setEdit({ id: e.id, name: e.name, aliases_text: (e.aliases || []).join(', ') })}>{t('action.edit')}</button>
                <button className="danger" aria-label={t('action.delete')} onClick={() => remove(e.id)}>×</button>
              </div></td>
            </tr>
          )))}
          {rows.length === 0 && <tr><td colSpan="4" className="hint">{t('entities.none')}</td></tr>}
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 10 }}>
        <input placeholder={t('entities.namePlaceholder')} aria-label={t('entities.colCanonical')} value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input placeholder={t('entities.aliasesPlaceholder')} aria-label={t('entities.colAliases')} value={form.aliases}
          onChange={(e) => setForm({ ...form, aliases: e.target.value })} />
        <button disabled={!form.name.trim()} onClick={create}>{t('entities.add')}</button>
        <span className="spacer" />
        <button className="secondary" onClick={captured === null ? openConsolidate : () => setCaptured(null)}>
          {t(captured === null ? 'entities.consolidate' : 'entities.hideConsolidation')}
        </button>
      </div>

      {captured !== null && (
        <div role="group" aria-labelledby="consolidate-entities-label" style={{ marginTop: 12, borderTop: '1px dashed var(--border)', paddingTop: 12 }}>
          <span className="field-label" id="consolidate-entities-label">{t('entities.consolidateLabel')}</span>
          <p className="hint">{t('entities.consolidateIntro')}</p>
          <table className="grid">
            <thead><tr><th></th><th>{t('entities.colCaptured')}</th>
              <th>{t('entities.colOnContracts')}</th><th>{t('entities.colResolvesTo')}</th></tr></thead>
            <tbody>
              {captured.length === 0 && <tr><td colSpan="4" className="hint">{t('entities.noCaptured')}</td></tr>}
              {captured.map((v) => (
                <tr key={v.value}>
                  <td><input type="checkbox" style={{ width: 'auto' }} aria-label={t('entities.selectOne', { name: v.value })}
                    checked={capSel.includes(v.value)}
                    onChange={() => setCapSel((s) => s.includes(v.value) ? s.filter((x) => x !== v.value) : [...s, v.value])} /></td>
                  <td>{v.value}{v.is_canonical && <span className="badge VALIDATED" style={{ marginLeft: 6 }}>{t('entities.canonical')}</span>}</td>
                  <td>{v.count}</td>
                  <td className="hint">{v.canonical || <span className="badge warn">{t('entities.noMatch')}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="toolbar" style={{ marginTop: 8 }}>
            <span className="hint">{t('entities.selectedRepoint', { count: capSel.length })}</span>
            <select aria-label={t('entities.canonicalEntity')} value={capTarget} onChange={(e) => setCapTarget(e.target.value)}>
              <option value="">{t('entities.canonicalEntity')}</option>
              {rows.map((e) => <option key={e.id} value={e.name}>{e.name}</option>)}
            </select>
            <button disabled={capSel.length === 0 || !capTarget} onClick={repoint}>{t('entities.repoint')}</button>
          </div>
        </div>
      )}

      {mergeTarget && (
        <Modal onClose={() => setMergeTarget(null)} label={t('entities.mergeTitle')} style={{ maxWidth: 520 }}>
          <h3>{t('entities.mergeTitle')}</h3>
          <p className="hint">{t('entities.mergeIntro')}</p>
          <label htmlFor="settings-keep-survivor">{t('entities.keepSurvivor')}</label>
          <select id="settings-keep-survivor" value={mergeTarget} onChange={(e) => setMergeTarget(Number(e.target.value))}>
            {selectedEntities.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
          <p style={{ marginTop: 10 }}>
            {t('entities.foldingIn', { names: selectedEntities.filter((e) => e.id !== mergeTarget).map((e) => e.name).join(', ') })}
          </p>
          <div className="toolbar" style={{ marginTop: 12 }}>
            <button onClick={doMerge}>{t('entities.merge')}</button>
            <button className="secondary" onClick={() => setMergeTarget(null)}>{t('action.cancel')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}

function ModelSelect({ options, value, onChange, id }) {
  const t = useT()
  const known = options.includes(value)
  const [custom, setCustom] = useState(value !== '' && value != null && !known)

  if (custom) {
    return (
      <div className="toolbar" style={{ margin: 0 }}>
        <input id={id} value={value || ''} onChange={(e) => onChange(e.target.value)} placeholder={t('model.idPlaceholder')} />
        <button type="button" className="secondary" onClick={() => { setCustom(false); onChange(options[0]) }}>
          {t('model.pickFromList')}
        </button>
      </div>
    )
  }
  return (
    <select id={id} value={known ? value : ''} onChange={(e) => {
      if (e.target.value === '__custom__') { setCustom(true); onChange('') }
      else onChange(e.target.value)
    }}>
      {!known && <option value="" disabled>{t('model.selectModel')}</option>}
      {/* Model ids are the provider's own names. */}
      {options.map((m) => <option key={m} value={m}>{m}</option>)}
      <option value="__custom__">{t('model.custom')}</option>
    </select>
  )
}

const APPROVER_ROLES = ['LEGAL', 'APPROVER', 'ADMIN', 'VALIDATOR']
const COND_TYPES = ['always', 'value_gte', 'contract_type', 'department']

// Editor for the configurable multi-stage approval workflow. Serializes to the
// `approval_policy` JSON setting; empty = legacy legal/finance gates.
function ApprovalWorkflowEditor({ value, onChange }) {
  const t = useT()
  let stages = []
  try { stages = value ? JSON.parse(value) : [] } catch { stages = [] }
  if (!Array.isArray(stages)) stages = []
  const push = (next) => onChange(next.length ? JSON.stringify(next) : '')
  const update = (i, patch) => push(stages.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const add = () => push([...stages, {
    key: `stage${stages.length + 1}`, name: t('approval.stageName', { n: stages.length + 1 }),
    approver_role: 'APPROVER', order: stages.length + 1, condition: { type: 'always' }, sla_days: null,
  }])
  const remove = (i) => push(stages.filter((_, j) => j !== i))

  return (
    <div style={{ marginTop: 14, borderTop: '1px solid var(--border, #e6ebf0)', paddingTop: 12 }}>
      <h4 style={{ margin: '0 0 4px' }}>{t('approval.title')}</h4>
      <p className="hint">{t('approval.intro')}</p>
      {stages.length > 0 && (
        <table className="grid">
          <thead><tr><th>{t('approval.colStageName')}</th><th>{t('approval.colApproverRole')}</th>
            <th>{t('approval.colOrder')}</th><th>{t('approval.colAppliesWhen')}</th>
            <th>{t('approval.colSlaDays')}</th><th></th></tr></thead>
          <tbody>
            {stages.map((s, i) => (
              <tr key={i}>
                <td><input aria-label={t('approval.colStageName')} value={s.name || ''} onChange={(e) => update(i, { name: e.target.value, key: (e.target.value || `stage${i + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '_') })} /></td>
                {/* The role sent is the server's own value. */}
                <td><select aria-label={t('approval.roleForStep', { n: i + 1 })} value={s.approver_role || 'APPROVER'} onChange={(e) => update(i, { approver_role: e.target.value })}>
                  {APPROVER_ROLES.map((r) => <option key={r} value={r}>{t(`role.${r}`)}</option>)}</select></td>
                <td><input type="number" min="1" aria-label={t('approval.colOrder')} style={{ maxWidth: 70 }} value={s.order ?? i + 1} onChange={(e) => update(i, { order: Number(e.target.value) })} /></td>
                <td><div className="toolbar" style={{ margin: 0 }}>
                  <select aria-label={t('approval.conditionForStep', { n: i + 1 })} value={(s.condition || {}).type || 'always'} onChange={(e) => update(i, { condition: { type: e.target.value, value: (s.condition || {}).value } })}>
                    {COND_TYPES.map((c) => <option key={c} value={c}>{t(`cond.${c}`)}</option>)}
                  </select>
                  {(s.condition || {}).type && (s.condition.type !== 'always') && (
                    <input style={{ maxWidth: 120 }} value={(s.condition || {}).value ?? ''}
                      onChange={(e) => update(i, { condition: { type: s.condition.type, value: e.target.value } })}
                      placeholder={t(s.condition.type === 'value_gte' ? 'approval.amount' : s.condition.type === 'department' ? 'approval.deptId' : 'approval.typeExample')} />
                  )}
                </div></td>
                <td><input type="number" min="0" aria-label={t('approval.colSlaDays')} style={{ maxWidth: 70 }} value={s.sla_days ?? ''} onChange={(e) => update(i, { sla_days: e.target.value === '' ? null : Number(e.target.value) })} /></td>
                <td><button className="danger" aria-label={t('action.delete')} onClick={() => remove(i)}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="toolbar" style={{ marginTop: 8 }}>
        <button className="secondary" onClick={add}>+ {t('approval.addStage')}</button>
        <span className="hint">{t('approval.rememberSave')}</span>
      </div>
    </div>
  )
}

export default function SettingsPage() {
  const { t, fmt } = useI18n()
  // A role name is an identifier the API checks against, so it is what gets
  // stored and sent; only the label beside it is in the reader's language. The
  // page-access table's role columns come from the server and may name a role
  // this build has never heard of, which falls back to the name itself.
  const roleLabel = useCallback((r) => (ROLE_OPTIONS.includes(r) ? t(`role.${r}`) : r), [t])
  const roleOptions = useMemo(
    () => ROLE_OPTIONS.map((value) => ({ value, label: roleLabel(value) })),
    [roleLabel],
  )
  const [values, setValues] = useState(null)
  const [prompts, setPrompts] = useState([])
  const [newPrompt, setNewPrompt] = useState('')
  const [emailTemplates, setEmailTemplates] = useState([])
  const [users, setUsers] = useState([])
  const [departments, setDepartments] = useState([])
  const [newUser, setNewUser] = useState({ email: '', name: '', password: '', roles: ['VALIDATOR'], department_id: null })
  const [newDept, setNewDept] = useState({ name: '', default_recipient_email: '' })
  const [editDept, setEditDept] = useState(null)
  const [resetFor, setResetFor] = useState(null)   // user object being password-reset
  const [resetPw, setResetPw] = useState('')
  const pwPolicy = usePasswordPolicy()
  const [emailTestTo, setEmailTestTo] = useState('')
  const [aiTest, setAiTest] = useState(null)     // result of the last provider probe
  const [aiTesting, setAiTesting] = useState(false)
  const [systemStatus, setSystemStatus] = useState(null)
  const [mailReport, setMailReport] = useState(null)
  const [driveReport, setDriveReport] = useState(null)
  const [tags, setTags] = useState([])
  const [newTag, setNewTag] = useState({ name: '', color: '' })
  const [pageAccess, setPageAccess] = useState(null)  // { pages, roles, access }
  const [masterLists, setMasterLists] = useState({ currencies: [], business_units: [] })
  const [newCurrency, setNewCurrency] = useState('')
  const [newBU, setNewBU] = useState('')
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [tab, setTab] = useState('general')

  const load = useCallback(() => {
    api.get('/settings').then(setValues).catch((e) => setError(e.message))
    api.get('/settings/prompts').then((p) => {
      setPrompts(p)
      const active = p.find((x) => x.is_active)
      if (active) setNewPrompt(active.content)
    }).catch(() => {})
    api.get('/settings/email-templates').then(setEmailTemplates).catch(() => {})
    api.get('/auth/users').then(setUsers).catch(() => {})
    api.get('/departments').then(setDepartments).catch(() => {})
    api.get('/settings/system-status').then(setSystemStatus).catch(() => {})
    api.get('/tags').then(setTags).catch(() => {})
    api.get('/settings/page-access').then(setPageAccess).catch(() => {})
    api.get('/settings/master-lists').then(setMasterLists).catch(() => {})
  }, [])

  useEffect(load, [load])

  async function pauseIngestion() {
    if (!await confirmDialog('Pause folder watching, Google Drive polling, and AI extraction? Queued files wait and nothing is lost.',
      { title: 'Pause all ingestion', danger: true, confirmLabel: 'Pause all' })) return
    try { await api.post('/settings/ingestion/pause-all'); setMessage('All ingestion paused.'); load() }
    catch (e) { setError(e.message) }
  }
  async function resumeIngestion() {
    try { await api.post('/settings/ingestion/resume-all'); setMessage('Ingestion resumed.'); load() }
    catch (e) { setError(e.message) }
  }

  async function saveSettings() {
    try {
      setValues(await api.put('/settings', { values }))
      setMessage('Settings saved — watcher/scheduler updated live')
    } catch (e) { setError(e.message) }
  }

  async function pollMailboxNow() {
    setError(null); setMessage(null); setMailReport(null)
    try {
      const res = await api.post('/settings/mailbox/poll-now')
      setMailReport(res)
      if (res.ok) setMessage(res.message); else setError(res.message)
      api.get('/settings/system-status').then(setSystemStatus).catch(() => {})
    } catch (e) { setError(e.message) }
  }

  async function pollDriveNow() {
    setError(null)
    setMessage(null)
    setDriveReport(null)
    try {
      const res = await api.post('/settings/gdrive/poll-now')
      setDriveReport(res)
      if (res.ok) setMessage(res.message)
      else setError(res.message)
      // The poll just changed what "last poll" says; refresh so the status line
      // and the System status table agree with the report shown below.
      api.get('/settings/system-status').then(setSystemStatus).catch(() => {})
    } catch (e) { setError(e.message) }
  }

  async function savePromptVersion() {
    try {
      await api.post('/settings/prompts', { content: newPrompt, activate: true })
      setMessage('New prompt version created and activated')
      load()
    } catch (e) { setError(e.message) }
  }

  function togglePageRole(key, role) {
    setPageAccess((pa) => {
      if (!pa) return pa
      const current = pa.access[key] || []
      const next = current.includes(role) ? current.filter((r) => r !== role) : [...current, role]
      return { ...pa, access: { ...pa.access, [key]: next } }
    })
  }

  async function savePageAccess() {
    setError(null)
    try {
      const res = await api.put('/settings/page-access', { access: pageAccess.access })
      setPageAccess((pa) => ({ ...pa, access: res.access }))
      setMessage('Page access saved')
    } catch (e) { setError(e.message) }
  }

  async function saveMasterLists(next) {
    setError(null)
    try {
      const res = await api.put('/settings/master-lists', next)
      setMasterLists(res)
      setMessage('Master lists saved')
    } catch (e) { setError(e.message) }
  }
  function addCurrency() {
    const v = newCurrency.trim().toUpperCase()
    if (!v || masterLists.currencies.includes(v)) { setNewCurrency(''); return }
    saveMasterLists({ ...masterLists, currencies: [...masterLists.currencies, v] })
    setNewCurrency('')
  }
  function addBU() {
    const v = newBU.trim()
    if (!v || masterLists.business_units.includes(v)) { setNewBU(''); return }
    saveMasterLists({ ...masterLists, business_units: [...masterLists.business_units, v] })
    setNewBU('')
  }

  async function resetMfa(u) {
    const ok = await confirmDialog({
      title: 'Clear two-factor authentication?',
      message: `${u.name || u.email} will sign in with their password alone until they set it up again.`,
      confirmText: 'Clear it',
    })
    if (!ok) return
    setError(null)
    try {
      await api.post(`/auth/users/${u.id}/mfa-reset`, {})
      setMessage(`Two-factor authentication cleared for ${u.email}.`)
    } catch (e) { setError(e.message) }
  }

  async function createUser() {
    try {
      await api.post('/auth/users', newUser)
      setNewUser({ email: '', name: '', password: '', roles: ['VALIDATOR'], department_id: null })
      load()
    } catch (e) { setError(e.message) }
  }

  async function updateUser(id, patch) {
    setError(null)
    try {
      await api.patch(`/auth/users/${id}`, patch)
      load()
    } catch (e) { setError(e.message) }
  }

  async function deleteUser(u) {
    if (!await confirmDialog(`Remove user ${u.email}? This soft-deletes the account.`)) return
    setError(null)
    try {
      await api.del(`/auth/users/${u.id}`)
      setMessage(`User ${u.email} removed`)
      load()
    } catch (e) { setError(e.message) }
  }

  async function submitReset() {
    setError(null)
    try {
      await api.post(`/auth/users/${resetFor.id}/reset-password`, { new_password: resetPw })
      setResetFor(null); setResetPw('')
      setMessage('Password reset')
    } catch (e) { setError(e.message) }
  }

  async function sendDigestNow() {
    setError(null)
    try {
      const res = await api.post('/settings/digest-now')
      const s = res.summary || {}
      if (res.sent) {
        setMessage(`Digest ${res.dry_run ? 'logged (dry-run)' : 'sent'} — `
          + `${s.pending} pending, ${s.expiring} expiring, ${s.milestones ?? 0} obligations, ${s.failed} failed`)
      } else {
        setMessage(`Digest not sent: ${res.reason}`)
      }
    } catch (e) { setError(e.message) }
  }

  async function sendEventWebhookTest() {
    setError(null)
    try {
      const res = await api.post('/settings/event-webhook-test')
      setMessage(`Test event delivered${res.signed ? ' (signed)' : ''}`)
    } catch (e) { setError(e.message) }
  }

  async function sendChatTest(channel) {
    setError(null)
    try {
      await api.post(`/settings/notify-test?channel=${channel}`)
      setMessage(`Test message sent to ${channel}`)
    } catch (e) { setError(e.message) }
  }

  async function sendTestEmail() {
    setError(null)
    try {
      const res = await api.post('/settings/email-test', { to: emailTestTo })
      setMessage(res.detail || 'Test email sent')
    } catch (e) { setError(e.message) }
  }

  // The AI features fall back silently when the provider fails, which leaves an
  // administrator unable to tell a bad key from a withdrawn model from a
  // firewalled network. This asks the provider directly and shows its answer.
  async function testAiProvider() {
    setError(null); setAiTest(null); setAiTesting(true)
    try {
      setAiTest(await api.post('/settings/ai-test'))
    } catch (e) {
      setAiTest({ ok: false, provider: values.extraction_provider, model: '', error: e.message })
    } finally { setAiTesting(false) }
  }

  async function createTag() {
    setError(null)
    try {
      await api.post('/tags', { name: newTag.name.trim(), color: newTag.color || null })
      setNewTag({ name: '', color: '' })
      api.get('/tags').then(setTags)
    } catch (e) { setError(e.message) }
  }

  async function deleteTag(t) {
    if (!await confirmDialog(`Delete tag "${t.name}"? It will be removed from ${t.contract_count} contract(s).`)) return
    setError(null)
    try {
      await api.del(`/tags/${t.id}`)
      api.get('/tags').then(setTags)
    } catch (e) { setError(e.message) }
  }

  async function createDept() {
    try {
      await api.post('/departments', {
        name: newDept.name,
        default_recipient_email: newDept.default_recipient_email || null,
      })
      setNewDept({ name: '', default_recipient_email: '' })
      load()
    } catch (e) { setError(e.message) }
  }

  async function saveDept() {
    try {
      await api.put(`/departments/${editDept.id}`, {
        name: editDept.name,
        default_recipient_email: editDept.default_recipient_email || null,
        default_recipient_name: editDept.default_recipient_name || null,
        approval_require_legal: editDept.approval_require_legal === '' ? null : editDept.approval_require_legal === 'true',
        approval_value_threshold: editDept.approval_value_threshold === '' ? null : Number(editDept.approval_value_threshold),
        default_signers: parseSigners(editDept.default_signers_text),
      })
      setEditDept(null)
      load()
    } catch (e) { setError(e.message) }
  }

  async function deleteDept(d) {
    if (!await confirmDialog(`Delete department "${d.name}"? Existing contracts keep their data but lose this mapping.`)) return
    setError(null)
    try {
      await api.del(`/departments/${d.id}`)
      load()
    } catch (e) { setError(e.message) }
  }

  if (!values) return <p>Loading…</p>

  const set = (key) => (e) => setValues({ ...values, [key]: e.target.value })

  return (
    <div>
      <h2>{t('settings.title')}</h2>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="settings-tabs">
        {SETTINGS_TABS.map((key) => (
          <button key={key} className={`tab${tab === key ? ' active' : ''}`} onClick={() => setTab(key)}>
            {t(`tab.${key}`)}
          </button>
        ))}
      </div>

      {tab === 'general' && (<>
      <BrandingCard onSaved={setMessage} onError={setError} />
      <CertificatesCard onSaved={setMessage} onError={setError} />
      {systemStatus && (
        <div className="card">
          <div className="toolbar" style={{ margin: 0 }}>
            <h3 style={{ margin: 0 }}>{t('sys.title')}</h3>
            <span className="spacer" />
            {systemStatus.ingestion && (systemStatus.ingestion.paused_all || systemStatus.ingestion.can_resume
              ? <button className="secondary" onClick={resumeIngestion}>▶ {t('sys.resume')}</button>
              : <button className="danger" onClick={pauseIngestion}>⏸ {t('sys.pause')}</button>)}
          </div>
          <p className="hint">{t('sys.intro')}</p>
          <table className="grid">
            <thead><tr><th>{t('sys.colService')}</th><th>{t('sys.colState')}</th><th>{t('sys.colDetail')}</th></tr></thead>
            <tbody>
              <tr>
                <td>{t('sys.watcher')}</td>
                <td><StatusBadge on={systemStatus.watcher.running} onText={t('sys.running')} offText={t(systemStatus.watcher.enabled ? 'sys.stopped' : 'common.disabled')} /></td>
                <td>{(systemStatus.watcher.roots || '—').split('\n').join(', ')}</td>
              </tr>
              {systemStatus.extraction && (
                <tr>
                  <td>{t('sys.extraction')}</td>
                  <td><StatusBadge on={systemStatus.extraction.enabled} onText={t('sys.running')} offText={t('sys.paused')} /></td>
                  <td>{systemStatus.extraction.queued ? t('sys.queued', { count: systemStatus.extraction.queued }) : t('sys.idle')}</td>
                </tr>
              )}
              <tr>
                <td>{t('sys.drivePoller')}</td>
                <td><StatusBadge on={systemStatus.gdrive.running && !(systemStatus.gdrive.last_poll && !systemStatus.gdrive.last_poll.ok)} onText={t('sys.running')} offText={t(systemStatus.gdrive.enabled ? (systemStatus.gdrive.running ? 'sys.failing' : 'sys.stopped') : 'common.disabled')} /></td>
                <td>{pollerHealth(systemStatus.gdrive, 'health.driveNotConfigured', t, fmt)}</td>
              </tr>
              <tr>
                <td>{t('sys.digest')}</td>
                <td><StatusBadge on={systemStatus.digest.enabled} onText={t('common.enabled')} offText={t('common.disabled')} /></td>
                <td>{systemStatus.digest.enabled ? t('sys.digestDetail', { frequency: systemStatus.digest.frequency, time: systemStatus.digest.time }) : '—'}</td>
              </tr>
              {(systemStatus.jobs || []).map((j) => (
                <tr key={j.id}>
                  <td>{j.label}</td>
                  <td><span className="badge VALIDATED">{t('sys.scheduled')}</span></td>
                  <td>{t('sys.nextRun', { when: j.next_run ? fmt.dateTime(j.next_run) : '—' })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <h3>{t('folders.title')}</h3>
        <label htmlFor="settings-watched-folders-one-per">{t('folders.watched')}</label>
        <textarea id="settings-watched-folders-one-per" rows={3} value={values.watch_roots} onChange={set('watch_roots')}
          placeholder={'/data/contracts\n/mnt/shared/legal-agreements'} />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-watching-enabled">{t('folders.watchingEnabled')}</label>
            <select id="settings-watching-enabled" value={values.watch_enabled} onChange={set('watch_enabled')}>
              <option value="true">{t('common.enabled')}</option><option value="false">{t('common.disabled')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-file-type-filters-extensions">{t('folders.extensions')}</label>
            <input id="settings-file-type-filters-extensions" value={values.supported_extensions} onChange={set('supported_extensions')} />
          </div>
          <div>
            <label htmlFor="settings-file-stability-wait-seconds">{t('folders.stability')}</label>
            <input id="settings-file-stability-wait-seconds" value={values.file_stability_seconds} onChange={set('file_stability_seconds')} />
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <label htmlFor="settings-ai-extraction">{t('sys.extraction')}</label>
          <select id="settings-ai-extraction" value={values.extraction_enabled} onChange={set('extraction_enabled')} style={{ maxWidth: 220 }}>
            <option value="true">{t('common.enabled')}</option><option value="false">{t('folders.extractionPaused')}</option>
          </select>
          <p className="hint">{t('folders.hint')}</p>
        </div>
      </div>

      </>)}

      {tab === 'google' && (<>
      <div className="card">
        <h3>{t('sso.googleTitle')}</h3>
        <p className="hint">{t('sso.googleIntro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-google-sign-in">{t('sso.googleSignIn')}</label>
            <select id="settings-google-sign-in" value={values.google_auth_enabled} onChange={set('google_auth_enabled')}>
              <option value="false">{t('common.disabled')}</option><option value="true">{t('common.enabled')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-oauth-client-id">{t('sso.clientId')}</label>
            <input id="settings-oauth-client-id" value={values.google_client_id} onChange={set('google_client_id')}
              placeholder="1234567890-abc.apps.googleusercontent.com" />
          </div>
          <div>
            <label htmlFor="settings-allowed-email-domain-optional">{t('sso.allowedDomain')}</label>
            <input id="settings-allowed-email-domain-optional" value={values.google_allowed_domain} onChange={set('google_allowed_domain')} placeholder="example.com" />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-auto-provision-unknown-users">{t('sso.autoProvision')}</label>
              <select id="settings-auto-provision-unknown-users" value={values.google_auto_provision} onChange={set('google_auto_provision')}>
                <option value="false">{t('sso.off')}</option><option value="true">{t('sso.onRequiresDomain')}</option>
              </select>
            </div>
            <div>
              <label htmlFor="settings-default-role-for-new">{t('sso.defaultRole')}</label>
              {/* The role sent is the server's own value. */}
              <select id="settings-default-role-for-new" value={values.google_default_role} onChange={set('google_default_role')}>
                {PROVISION_ROLES.filter((r) => r !== 'REQUESTER').map((r) => <option key={r} value={r}>{t(`role.${r}`)}</option>)}
              </select>
            </div>
          </div>
        </div>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>{t('sso.saveGoogle')}</button></div>
      </div>

      <div className="card">
        <h3>{t('sso.oidcTitle')}</h3>
        <p className="hint">{t('sso.oidcIntro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-sso-enabled">{t('sso.ssoEnabled')}</label>
            <select id="settings-sso-enabled" value={values.oidc_enabled} onChange={set('oidc_enabled')}>
              <option value="false">{t('sso.off')}</option><option value="true">{t('sso.on')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-button-label">{t('sso.buttonLabel')}</label>
            <input id="settings-button-label" value={values.oidc_button_label || ''} onChange={set('oidc_button_label')} placeholder={t('sso.buttonLabelPlaceholder')} />
          </div>
          <div>
            <label htmlFor="settings-client-id">{t('sso.oidcClientId')}</label>
            <input id="settings-client-id" value={values.oidc_client_id || ''} onChange={set('oidc_client_id')} />
          </div>
          <div>
            <label htmlFor="settings-client-secret">{t('sso.clientSecret')}</label>
            <input id="settings-client-secret" type="password" value={values.oidc_client_secret || ''} onChange={set('oidc_client_secret')} autoComplete="new-password" />
          </div>
          <div>
            <label htmlFor="settings-authorization-endpoint">{t('sso.authEndpoint')}</label>
            <input id="settings-authorization-endpoint" value={values.oidc_authorization_endpoint || ''} onChange={set('oidc_authorization_endpoint')} placeholder="https://idp.internal/authorize" />
          </div>
          <div>
            <label htmlFor="settings-token-endpoint">{t('sso.tokenEndpoint')}</label>
            <input id="settings-token-endpoint" value={values.oidc_token_endpoint || ''} onChange={set('oidc_token_endpoint')} placeholder="https://idp.internal/token" />
          </div>
          <div>
            <label htmlFor="settings-userinfo-endpoint">{t('sso.userinfoEndpoint')}</label>
            <input id="settings-userinfo-endpoint" value={values.oidc_userinfo_endpoint || ''} onChange={set('oidc_userinfo_endpoint')} placeholder="https://idp.internal/userinfo" />
          </div>
          <div>
            <label htmlFor="settings-redirect-uri">{t('sso.redirectUri')}</label>
            <input id="settings-redirect-uri" value={values.oidc_redirect_uri || ''} onChange={set('oidc_redirect_uri')} placeholder="https://cms.internal/api/auth/oidc/callback" />
          </div>
          <div>
            <label htmlFor="settings-scopes">{t('sso.scopes')}</label>
            <input id="settings-scopes" value={values.oidc_scopes || ''} onChange={set('oidc_scopes')} placeholder="openid email profile" />
          </div>
          <div>
            <label htmlFor="settings-allowed-email-domain-span">{t('sso.allowedDomainShort')} <span className="hint">{t('sso.optional')}</span></label>
            <input id="settings-allowed-email-domain-span" value={values.oidc_allowed_domain || ''} onChange={set('oidc_allowed_domain')} placeholder="example.com" />
          </div>
          <div>
            <label htmlFor="settings-auto-provision-unknown-users-2">{t('sso.autoProvision')}</label>
            <select id="settings-auto-provision-unknown-users-2" value={values.oidc_auto_provision} onChange={set('oidc_auto_provision')}>
              <option value="false">{t('sso.off')}</option><option value="true">{t('sso.on')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-default-role-for-new-2">{t('sso.defaultRole')}</label>
            <select id="settings-default-role-for-new-2" value={values.oidc_default_role} onChange={set('oidc_default_role')}>
              {PROVISION_ROLES.map((r) => <option key={r} value={r}>{t(`role.${r}`)}</option>)}
            </select>
          </div>
        </div>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>{t('sso.saveSso')}</button></div>
      </div>

      <div className="card">
        <h3>{t('dir.title')}</h3>
        <p className="hint">{t('dir.intro1')}</p>
        <p className="hint">{t('dir.intro2')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="dir-enabled">{t('dir.sync')}</label>
            <select id="dir-enabled" value={values.directory_enabled} onChange={set('directory_enabled')}>
              <option value="false">{t('sso.off')}</option><option value="true">{t('sso.on')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="dir-uri">{t('dir.server')}</label>
            <input id="dir-uri" value={values.directory_server_uri || ''} onChange={set('directory_server_uri')}
                   placeholder="ldaps://dc01.internal:636" />
          </div>
          <div>
            <label htmlFor="dir-bind">{t('dir.bindDn')} <span className="hint">{t('dir.bindDnHint')}</span></label>
            <input id="dir-bind" value={values.directory_bind_dn || ''} onChange={set('directory_bind_dn')}
                   placeholder="CN=svc-cms,OU=Service,DC=example,DC=com" />
          </div>
          <div>
            <label htmlFor="dir-pass">{t('dir.bindPassword')}</label>
            <input id="dir-pass" type="password" autoComplete="new-password"
                   value={values.directory_bind_password || ''} onChange={set('directory_bind_password')} />
          </div>
          <div>
            <label htmlFor="dir-base">{t('dir.searchBase')}</label>
            <input id="dir-base" value={values.directory_base_dn || ''} onChange={set('directory_base_dn')}
                   placeholder="OU=Staff,DC=example,DC=com" />
          </div>
          <div>
            <label htmlFor="dir-filter">{t('dir.userFilter')}</label>
            <input id="dir-filter" value={values.directory_user_filter || ''} onChange={set('directory_user_filter')}
                   placeholder="(&(objectClass=user)(objectCategory=person))" />
          </div>
          <div>
            <label htmlFor="dir-mail">{t('dir.attrEmail')}</label>
            <input id="dir-mail" value={values.directory_attr_email || ''} onChange={set('directory_attr_email')} placeholder="mail" />
          </div>
          <div>
            <label htmlFor="dir-name">{t('dir.attrName')}</label>
            <input id="dir-name" value={values.directory_attr_name || ''} onChange={set('directory_attr_name')} placeholder="displayName" />
          </div>
          <div>
            <label htmlFor="dir-dept">{t('dir.attrDepartment')}</label>
            <input id="dir-dept" value={values.directory_attr_department || ''} onChange={set('directory_attr_department')} placeholder="department" />
          </div>
          <div>
            <label htmlFor="dir-groups">{t('dir.attrGroups')}</label>
            <input id="dir-groups" value={values.directory_attr_groups || ''} onChange={set('directory_attr_groups')} placeholder="memberOf" />
          </div>
          <div>
            <label htmlFor="dir-role">{t('dir.defaultRole')}</label>
            <select id="dir-role" value={values.directory_default_role} onChange={set('directory_default_role')}>
              {PROVISION_ROLES.map((r) => <option key={r} value={r}>{t(`role.${r}`)}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="dir-deprov">{t('dir.leavers')}</label>
            <select id="dir-deprov" value={values.directory_deprovision} onChange={set('directory_deprovision')}>
              <option value="disable">{t('dir.closeAccount')}</option>
              <option value="report">{t('dir.onlyReport')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="dir-ceiling">{t('dir.ceiling')}</label>
            <input id="dir-ceiling" type="number" min="0" max="100"
                   value={values.directory_max_disable_percent || ''}
                   onChange={set('directory_max_disable_percent')} />
            <span className="hint">{t('dir.ceilingHint')}</span>
          </div>
          <div>
            <label htmlFor="dir-nightly">{t('dir.nightly')}</label>
            <select id="dir-nightly" value={values.directory_sync_enabled} onChange={set('directory_sync_enabled')}>
              <option value="false">{t('sso.off')}</option><option value="true">{t('sso.on')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="dir-time">{t('dir.at')}</label>
            <input id="dir-time" type="time" value={values.directory_sync_time || ''} onChange={set('directory_sync_time')} />
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <label htmlFor="dir-map">{t('dir.groupMap')} <span className="hint">{t('dir.groupMapHint')}</span></label>
          <textarea id="dir-map" rows={4} value={values.directory_group_map || ''}
                    onChange={set('directory_group_map')}
                    placeholder='[{"group": "CN=CMS-Admins,OU=Groups,DC=example,DC=com", "role": "ADMIN"}]' />
          <p className="hint">{t('dir.noSuperAdmin')}</p>
        </div>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>{t('dir.save')}</button></div>
      </div>

      <DirectorySync />
      <AccessReview />

      <div className="card">
        <h3>{t('mb.title')}</h3>
        <p className="hint">{t('mb.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="mb-enabled">{t('mb.monitoring')}</label>
            <select id="mb-enabled" value={values.mailbox_enabled} onChange={set('mailbox_enabled')}>
              <option value="false">{t('common.disabled')}</option><option value="true">{t('common.enabled')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="mb-host">{t('mb.imapServer')}</label>
            <input id="mb-host" value={values.mailbox_host} onChange={set('mailbox_host')}
              placeholder="mail.example.com" />
          </div>
          <div>
            <label htmlFor="mb-port">{t('mb.port')}</label>
            <input id="mb-port" type="number" value={values.mailbox_port} onChange={set('mailbox_port')} />
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="mb-ssl">{t('mb.connection')}</label>
            <select id="mb-ssl" value={values.mailbox_ssl} onChange={set('mailbox_ssl')}>
              <option value="true">{t('mb.ssl')}</option>
              <option value="false">{t('mb.plain')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="mb-user">{t('mb.username')}</label>
            <input id="mb-user" value={values.mailbox_username} onChange={set('mailbox_username')}
              placeholder="contracts@example.com" autoComplete="off" />
          </div>
          <div>
            <label htmlFor="mb-pass">{t('mb.password')}</label>
            <input id="mb-pass" type="password" value={values.mailbox_password}
              onChange={set('mailbox_password')} autoComplete="off" />
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="mb-folder">{t('mb.folder')}</label>
            <input id="mb-folder" value={values.mailbox_folder} onChange={set('mailbox_folder')}
              placeholder="INBOX" />
          </div>
          <div>
            <label htmlFor="mb-interval">{t('mb.interval')}</label>
            <input id="mb-interval" type="number" min="30" step="30"
              value={values.mailbox_poll_seconds} onChange={set('mailbox_poll_seconds')} />
          </div>
          <div>
            <label htmlFor="mb-max">{t('mb.maxAttachment')}</label>
            <input id="mb-max" type="number" min="1" value={values.mailbox_max_attachment_mb}
              onChange={set('mailbox_max_attachment_mb')} />
          </div>
        </div>
        <label htmlFor="mb-senders">{t('mb.senders')}</label>
        <textarea id="mb-senders" rows={2} value={values.mailbox_allowed_senders}
          onChange={set('mailbox_allowed_senders')} placeholder={'@example.com\ndeals@vendor.com'} />
        <p className="hint">{t('mb.sendersHint')}</p>
        {systemStatus?.mailbox && (
          <p className="hint" style={{ marginTop: 6 }}>
            <strong>{t('sys.colState')}:</strong> {pollerHealth(systemStatus.mailbox, 'health.mailboxNotConfigured', t, fmt)}
          </p>
        )}
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>{t('mb.save')}</button>
          <button className="secondary" onClick={pollMailboxNow}>{t('mb.pollNow')}</button>
        </div>
        {mailReport && (
          <div className="card" style={{ marginTop: 10, background: mailReport.ok ? '#f2f8f2' : '#fff6f4', borderColor: mailReport.ok ? '#bfe0bf' : '#f2c4bb' }}>
            <div className="toolbar" style={{ margin: 0 }}>
              <strong>{t('mb.pollResult')}</strong>
              <span className="hint">
                {t('mb.imported', { count: mailReport.messages, imported: mailReport.imported, messages: mailReport.messages })}
                {mailReport.skipped_sender ? t('mb.refused', { count: mailReport.skipped_sender }) : ''}
              </span>
            </div>
            <p style={{ margin: '6px 0 0' }}>{mailReport.message}</p>
            {(mailReport.skipped || []).length > 0 && (
              <ul className="hint" style={{ marginTop: 6 }}>
                {mailReport.skipped.slice(0, 8).map((s, i) => <li key={i}>{s}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="card">
        <h3>{t('gd.title')}</h3>
        <p className="hint">{t('gd.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-drive-monitoring">{t('gd.monitoring')}</label>
            <select id="settings-drive-monitoring" value={values.gdrive_enabled} onChange={set('gdrive_enabled')}>
              <option value="false">{t('common.disabled')}</option><option value="true">{t('common.enabled')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-poll-interval-seconds-min">{t('gd.interval')}</label>
            <input id="settings-poll-interval-seconds-min" type="number" min="30" step="30" value={values.gdrive_poll_seconds}
              onChange={set('gdrive_poll_seconds')} />
          </div>
          <div>
            <label htmlFor="settings-local-staging-folder-for">{t('gd.staging')}</label>
            <input id="settings-local-staging-folder-for" value={values.gdrive_staging_dir} onChange={set('gdrive_staging_dir')} />
          </div>
        </div>
        <label htmlFor="settings-drive-folder-ids-one">{t('gd.folderIds')}</label>
        <textarea id="settings-drive-folder-ids-one" rows={2} value={values.gdrive_folder_ids} onChange={set('gdrive_folder_ids')}
          placeholder={'1AbCdEfGhIjKlMnOpQrStUvWxYz'} />
        <label htmlFor="settings-service-account-credentials-json">{t('gd.credentials')} {values.gdrive_credentials_json ? t('common.configuredMasked') : ''}</label>
        <textarea id="settings-service-account-credentials-json" rows={4} value={values.gdrive_credentials_json} onChange={set('gdrive_credentials_json')}
          placeholder='{"type":"service_account", ...}' style={{ fontFamily: 'monospace' }} autoComplete="off" />
        <p className="hint">{t('gd.credentialsHint')}</p>
        {systemStatus?.gdrive && (
          <p className="hint" style={{ marginTop: 6 }}>
            <strong>{t('sys.colState')}:</strong> {pollerHealth(systemStatus.gdrive, 'health.driveNotConfigured', t, fmt)}
          </p>
        )}
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>{t('gd.save')}</button>
          <button className="secondary" onClick={pollDriveNow}>{t('gd.pollNow')}</button>
        </div>
        {driveReport && (
          <div className="card" style={{ marginTop: 10, background: driveReport.ok ? '#f2f8f2' : '#fff6f4', borderColor: driveReport.ok ? '#bfe0bf' : '#f2c4bb' }}>
            <div className="toolbar" style={{ margin: 0 }}>
              <strong>{t('mb.pollResult')}</strong>
              <span className="hint">{t('gd.pollSummary', {
                imported: driveReport.imported, candidates: driveReport.candidates ?? 0,
                seen: driveReport.seen, folders: driveReport.folders.length,
              })}</span>
            </div>
            {driveReport.service_account_email && (
              <p className="hint" style={{ margin: '6px 0 0' }}>
                {t('gd.serviceAccount', { email: driveReport.service_account_email })}
              </p>
            )}
            {driveReport.folders.length > 0 && (
              <table className="grid" style={{ marginTop: 8 }}>
                <thead><tr><th>{t('gd.colFolderId')}</th><th>{t('gd.colListed')}</th>
                  <th>{t('gd.colImportable')}</th><th>{t('gd.colImported')}</th>
                  <th>{t('gd.colProblem')}</th></tr></thead>
                <tbody>
                  {driveReport.folders.map((f) => (
                    <tr key={f.id}>
                      <td><code>{f.id}</code></td>
                      <td>{f.listed}</td>
                      <td>{f.candidates}</td>
                      <td>{f.imported}</td>
                      <td>{f.error ? <span className="badge REJECTED">{f.error}</span> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {driveReport.errors.length > 0 && (
              <ul style={{ margin: '8px 0 0' }}>
                {driveReport.errors.map((e, i) => <li key={i} className="hint" style={{ color: '#b5361f' }}>{e}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="card">
        <h3>{t('ai.title')}</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-extraction-provider">{t('ai.provider')}</label>
            {/* The provider sent is the server's own value. */}
            <select id="settings-extraction-provider" value={values.extraction_provider} onChange={set('extraction_provider')}>
              <option value="claude">{t('ai.claude')}</option>
              <option value="openai">{t('ai.openai')}</option>
              <option value="gemini">{t('ai.gemini')}</option>
              <option value="custom">{t('ai.custom')}</option>
            </select>
            <p className="hint">{t('ai.providerHint')}</p>
          </div>
          <div />
        </div>

        {values.extraction_provider === 'claude' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-anthropic-api-key">{t('ai.anthropicKey')} {t(values.anthropic_api_key ? 'common.configuredMasked' : 'ai.usingEnv')}</label>
              <input id="settings-anthropic-api-key" type="password" value={values.anthropic_api_key} onChange={set('anthropic_api_key')}
                placeholder="sk-ant-…" autoComplete="new-password" />
            </div>
            <div>
              <label htmlFor="model-claude">{t('ai.claudeModel')}</label>
              <ModelSelect id="model-claude" options={MODEL_OPTIONS.claude} value={values.claude_model}
                onChange={(v) => setValues({ ...values, claude_model: v })} />
            </div>
          </div>
        )}
        {values.extraction_provider === 'openai' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-openai-api-key">{t('ai.openaiKey')} {values.openai_api_key ? t('common.configuredMasked') : ''}</label>
              <input id="settings-openai-api-key" type="password" value={values.openai_api_key} onChange={set('openai_api_key')}
                placeholder="sk-…" autoComplete="new-password" />
            </div>
            <div>
              <label htmlFor="model-openai">{t('ai.openaiModel')}</label>
              <ModelSelect id="model-openai" options={MODEL_OPTIONS.openai} value={values.openai_model}
                onChange={(v) => setValues({ ...values, openai_model: v })} />
            </div>
          </div>
        )}
        {values.extraction_provider === 'gemini' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-gemini-api-key">{t('ai.geminiKey')} {values.gemini_api_key ? t('common.configuredMasked') : ''}</label>
              <input id="settings-gemini-api-key" type="password" value={values.gemini_api_key} onChange={set('gemini_api_key')}
                placeholder="AIza…" autoComplete="new-password" />
            </div>
            <div>
              <label htmlFor="model-gemini">{t('ai.geminiModel')}</label>
              <ModelSelect id="model-gemini" options={MODEL_OPTIONS.gemini} value={values.gemini_model}
                onChange={(v) => setValues({ ...values, gemini_model: v })} />
            </div>
          </div>
        )}
        {values.extraction_provider === 'custom' && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label htmlFor="settings-base-url-openai-compatible">{t('ai.baseUrl')}</label>
                <input id="settings-base-url-openai-compatible" value={values.custom_api_base} onChange={set('custom_api_base')}
                  placeholder="http://localhost:8000/v1" />
              </div>
              <div>
                <label htmlFor="settings-model-name">{t('ai.modelName')}</label>
                <input id="settings-model-name" value={values.custom_model} onChange={set('custom_model')}
                  placeholder="my-model-7b" />
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label htmlFor="settings-api-key">{t('ai.apiKey')} {t(values.custom_api_key ? 'common.configuredMasked' : 'ai.optional')}</label>
                <input id="settings-api-key" type="password" value={values.custom_api_key} onChange={set('custom_api_key')}
                  placeholder={t('ai.noKeyPlaceholder')} autoComplete="new-password" />
              </div>
              <div />
            </div>
            <p className="hint">{t('ai.customHint')}</p>
          </>
        )}
        <p className="hint">{t('ai.keysServerSide')}</p>

        <div className="toolbar" style={{ marginTop: 6 }}>
          <button className="secondary" disabled={aiTesting} onClick={testAiProvider}
            title={t('ai.testTitle')}>
            {aiTesting ? t('ai.testing') : t('ai.test')}
          </button>
          <span className="hint">{t('ai.saveFirst')}</span>
        </div>
        {aiTest && (
          <div className={aiTest.ok ? 'success' : 'error'} style={{ marginTop: 6 }}>
            <strong>{t('ai.testResult', {
              outcome: t(aiTest.ok ? 'ai.reached' : 'ai.failed'),
              provider: aiTest.provider, model: aiTest.model || t('ai.noModel'),
            })}</strong>
            {aiTest.error && <div style={{ marginTop: 4, fontFamily: 'monospace', fontSize: '0.75rem', wordBreak: 'break-word' }}>{aiTest.error}</div>}
            {aiTest.hint && <div style={{ marginTop: 4 }}>{aiTest.hint}</div>}
            {aiTest.ok && aiTest.reply && <div className="hint" style={{ marginTop: 4 }}>{t('ai.replied', { reply: aiTest.reply })}</div>}
          </div>
        )}

        <div style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
          <label>
            <input type="checkbox" style={{ width: 'auto', marginRight: 6 }}
              checked={values.secondary_extraction_enabled === 'true'}
              onChange={(e) => setValues({ ...values, secondary_extraction_enabled: e.target.checked ? 'true' : 'false' })} />
            {t('ai.secondExtractor')}
          </label>
          <p className="hint">{t('ai.secondHint')}</p>
          {values.secondary_extraction_enabled === 'true' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
              <div>
                <label htmlFor="settings-second-extractor-provider">{t('ai.secondProvider')}</label>
                <select id="settings-second-extractor-provider" value={values.secondary_extraction_provider} onChange={set('secondary_extraction_provider')}>
                  <option value="claude">{t('ai.claude')}</option>
                  <option value="openai">{t('ai.openai')}</option>
                  <option value="gemini">{t('ai.gemini')}</option>
                  <option value="custom">{t('ai.custom')}</option>
                </select>
              </div>
              <div><p className="hint">{t('ai.secondProviderHint')}</p></div>
            </div>
          )}
        </div>

        <div style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
          <label>
            <input type="checkbox" style={{ width: 'auto', marginRight: 6 }}
              checked={values.clause_ai_enabled === 'true'}
              onChange={(e) => setValues({ ...values, clause_ai_enabled: e.target.checked ? 'true' : 'false' })} />
            {t('ai.forAuthoring')}
          </label>
          <p className="hint">{t('ai.forAuthoringHint')}</p>
        </div>

        <div style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
          <label>
            <input type="checkbox" style={{ width: 'auto', marginRight: 6 }}
              checked={values.clause_autolearn !== 'false'}
              onChange={(e) => setValues({ ...values, clause_autolearn: e.target.checked ? 'true' : 'false' })} />
            {t('ai.autolearn')}
          </label>
          <p className="hint">{t('ai.autolearnHint')}</p>
        </div>

        <div style={{ marginTop: 8 }}><button onClick={saveSettings}>{t('ai.saveProvider')}</button></div>

        <InternalEntitiesCard />
      </div>

      </>)}

      {tab === 'signatures' && (<>
      <div className="card">
        <h3>{t('esign.title')}</h3>
        <p className="hint">{t('esign.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-provider">{t('esign.provider')}</label>
            <select id="settings-provider" value={values.esign_provider} onChange={set('esign_provider')}>
              <option value="mock">{t('esign.mock')}</option>
              <option value="docusign">{t('esign.docusign')}</option>
              <option value="dsc">{t('esign.dsc')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-environment-base-url">{t('esign.baseUrl')}</label>
            <input id="settings-environment-base-url" value={values.docusign_base_url} onChange={set('docusign_base_url')} placeholder="https://demo.docusign.net" />
          </div>
        </div>
        {values.esign_provider === 'dsc' && (
          <>
            <p className="hint" style={{ marginTop: 10 }}>{t('esign.dscIntro')}</p>
            <div style={{ maxWidth: 420 }}>
              <label htmlFor="settings-how-contracts-are-signed">{t('esign.howSigned')}</label>
              <select id="settings-how-contracts-are-signed" value={values.dsc_mode} onChange={set('dsc_mode')}>
                <option value="server">{t('esign.dscServer')}</option>
                <option value="token">{t('esign.dscToken')}</option>
              </select>
            </div>
            {values.dsc_mode === 'token'
              ? <p className="hint">{t('esign.dscTokenHint')}</p>
              : <SigningCertificate />}
          </>
        )}
        {values.esign_provider === 'docusign' && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div><label htmlFor="settings-oauth-host">{t('esign.oauthHost')}</label><input id="settings-oauth-host" value={values.docusign_oauth_host} onChange={set('docusign_oauth_host')} placeholder="account-d.docusign.com" /></div>
              <div><label htmlFor="settings-account-id">{t('esign.accountId')}</label><input id="settings-account-id" value={values.docusign_account_id} onChange={set('docusign_account_id')} /></div>
              <div><label htmlFor="settings-integration-key-client-id">{t('esign.integrationKey')}</label><input id="settings-integration-key-client-id" value={values.docusign_integration_key} onChange={set('docusign_integration_key')} /></div>
              <div><label htmlFor="settings-impersonated-user-id">{t('esign.userId')}</label><input id="settings-impersonated-user-id" value={values.docusign_user_id} onChange={set('docusign_user_id')} /></div>
            </div>
            <label htmlFor="settings-rsa-private-key-jwt">{t('esign.privateKey')} {values.docusign_private_key ? t('common.configuredMasked') : ''}</label>
            <textarea id="settings-rsa-private-key-jwt" rows={3} value={values.docusign_private_key} onChange={set('docusign_private_key')}
              placeholder="-----BEGIN RSA PRIVATE KEY-----" style={{ fontFamily: 'monospace' }} autoComplete="off" />
            <label htmlFor="settings-connect-webhook-hmac-secret">{t('esign.webhookSecret')} {values.docusign_webhook_secret ? t('common.configuredMasked') : ''}</label>
            <input id="settings-connect-webhook-hmac-secret" value={values.docusign_webhook_secret} onChange={set('docusign_webhook_secret')} placeholder={t('esign.webhookSecretPlaceholder')} autoComplete="off" />
            <p className="hint">{t('esign.webhookHint', { url: `${window.location.origin}/api/esign/webhook` })}</p>
          </>
        )}
        <div style={{ marginTop: 8 }}><button onClick={saveSettings}>{t('esign.save')}</button></div>

        <div style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
          <h4 style={{ margin: '0 0 6px' }}>{t('esign.gates')}</h4>
          <p className="hint">{t('esign.gatesHint')}</p>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-require-legal-sign-off">{t('esign.requireLegal')}</label>
              <select id="settings-require-legal-sign-off" value={values.approval_require_legal} onChange={set('approval_require_legal')}>
                <option value="false">{t('common.no')}</option><option value="true">{t('common.yes')}</option>
              </select>
            </div>
            <div>
              <label htmlFor="settings-finance-sign-off-above">{t('esign.financeAbove')}</label>
              <input id="settings-finance-sign-off-above" type="number" value={values.approval_value_threshold} onChange={set('approval_value_threshold')} />
            </div>
            <div>
              <label htmlFor="settings-require-approval-before-sharing">{t('esign.requireBeforeShare')}</label>
              <select id="settings-require-approval-before-sharing" value={values.require_approval_before_share} onChange={set('require_approval_before_share')}>
                <option value="false">{t('esign.onlyBeforeSignature')}</option><option value="true">{t('common.yes')}</option>
              </select>
            </div>
            <div>
              <label htmlFor="settings-separation-of-duties">{t('approval.separation')}</label>
              <select id="settings-separation-of-duties" value={values.approval_separation || 'off'}
                onChange={set('approval_separation')}>
                <option value="off">{t('approval.separationOff')}</option>
                <option value="author">{t('approval.separationAuthor')}</option>
                <option value="strict">{t('approval.separationStrict')}</option>
              </select>
              {/* Administrators are not exempt, which is the whole point and
                  also the thing that surprises people — so it is said here
                  rather than discovered when a gate refuses. */}
              <p className="hint">{t('approval.separationHint')}</p>
            </div>
          </div>
          <ApprovalWorkflowEditor value={values.approval_policy || ''}
            onChange={(v) => setValues({ ...values, approval_policy: v })} />
          <div style={{ marginTop: 8 }}><button onClick={saveSettings}>{t('approval.saveSettings')}</button></div>
          <div style={{ marginTop: 10 }}>
            <label htmlFor="settings-restricted-authoring-fields-span">{t('approval.restrictedAuthoring')} <span className="hint">{t('approval.restrictedAuthoringHint')}</span></label>
            <input id="settings-restricted-authoring-fields-span" value={values.restricted_authoring_fields || ''} onChange={set('restricted_authoring_fields')} placeholder={t('approval.restrictedAuthoringExample')} />
          </div>
          <div style={{ marginTop: 10 }}>
            <label htmlFor="settings-restricted-contract-register-fields">{t('approval.restrictedRegister')} <span className="hint">{t('approval.restrictedRegisterHint')}</span></label>
            <input id="settings-restricted-contract-register-fields" value={values.restricted_contract_fields || ''} onChange={set('restricted_contract_fields')} placeholder={t('approval.restrictedRegisterExample')} />
          </div>
          <div style={{ marginTop: 8 }}><button onClick={saveSettings}>{t('approval.saveApproval')}</button></div>
        </div>
      </div>

      </>)}

      {tab === 'notifications' && (<>
      <div className="card">
        <h3>{t('smtp.title')}</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div><label htmlFor="settings-smtp-host">{t('smtp.host')}</label><input id="settings-smtp-host" value={values.smtp_host} onChange={set('smtp_host')} /></div>
          <div><label htmlFor="settings-smtp-port">{t('smtp.port')}</label><input id="settings-smtp-port" value={values.smtp_port} onChange={set('smtp_port')} /></div>
          <div><label htmlFor="settings-from-address">{t('smtp.from')}</label><input id="settings-from-address" value={values.smtp_from} onChange={set('smtp_from')} /></div>
          <div><label htmlFor="settings-smtp-user">{t('smtp.user')}</label><input id="settings-smtp-user" value={values.smtp_user} onChange={set('smtp_user')} /></div>
          <div>
            <label htmlFor="settings-smtp-password">{t('smtp.password')} {values.smtp_password ? t('smtp.configured') : ''}</label>
            <input id="settings-smtp-password" type="password" value={values.smtp_password} onChange={set('smtp_password')} autoComplete="new-password" />
          </div>
          <div>
            <label htmlFor="settings-tls">{t('smtp.tls')}</label>
            <select id="settings-tls" value={values.smtp_tls} onChange={set('smtp_tls')}>
              <option value="false">{t('smtp.tlsOff')}</option><option value="true">{t('smtp.starttls')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-delivery-mode">{t('smtp.deliveryMode')}</label>
            <select id="settings-delivery-mode" value={values.email_dry_run} onChange={set('email_dry_run')}>
              <option value="true">{t('smtp.dryRun')}</option>
              <option value="false">{t('smtp.send')}</option>
            </select>
          </div>
        </div>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>{t('smtp.save')}</button>
          <span className="spacer" />
          <input placeholder={t('smtp.testTo')} value={emailTestTo} onChange={(e) => setEmailTestTo(e.target.value)} style={{ minWidth: 220 }} />
          <button className="secondary" disabled={!emailTestTo} onClick={sendTestEmail}>{t('smtp.sendTest')}</button>
        </div>
      </div>

      <div className="card">
        <h3>{t('hook.title')}</h3>
        <p className="hint">{t('hook.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-event-webhooks">{t('hook.webhooks')}</label>
            <select id="settings-event-webhooks" value={values.event_webhook_enabled} onChange={set('event_webhook_enabled')}>
              <option value="false">{t('common.disabled')}</option><option value="true">{t('common.enabled')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-webhook-url">{t('hook.url')} {values.event_webhook_url ? t('common.configuredMasked') : ''}</label>
            <input id="settings-webhook-url" type="password" value={values.event_webhook_url} onChange={set('event_webhook_url')}
              placeholder="https://api.example.com/cms-events" autoComplete="new-password" />
          </div>
          <div>
            <label htmlFor="settings-signing-secret-optional">{t('hook.secret')} {values.event_webhook_secret ? t('smtp.configured') : ''}</label>
            <input id="settings-signing-secret-optional" type="password" value={values.event_webhook_secret} onChange={set('event_webhook_secret')} autoComplete="new-password" />
          </div>
          <div>
            <label htmlFor="settings-events-comma-separated-blank">{t('hook.events')}</label>
            <input id="settings-events-comma-separated-blank" value={values.event_webhook_events} onChange={set('event_webhook_events')}
              placeholder="contract.validated, contract.terminated" />
          </div>
        </div>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>{t('hook.save')}</button>
          <button className="secondary" onClick={sendEventWebhookTest}>{t('hook.sendTest')}</button>
        </div>
      </div>

      <div className="card">
        <h3>{t('chat.title')}</h3>
        <p className="hint">{t('chat.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 10, alignItems: 'end' }}>
          <div>
            <label htmlFor="settings-slack-webhook-url">{t('chat.slackUrl')} {values.slack_webhook_url ? t('common.configuredMasked') : ''}</label>
            <input id="settings-slack-webhook-url" type="password" value={values.slack_webhook_url} onChange={set('slack_webhook_url')}
              placeholder="https://hooks.slack.com/services/…" autoComplete="new-password" />
          </div>
          <button className="secondary" onClick={() => sendChatTest('slack')}>{t('chat.testSlack')}</button>
          <div>
            <label htmlFor="settings-microsoft-teams-webhook-url">{t('chat.teamsUrl')} {values.teams_webhook_url ? t('common.configuredMasked') : ''}</label>
            <input id="settings-microsoft-teams-webhook-url" type="password" value={values.teams_webhook_url} onChange={set('teams_webhook_url')}
              placeholder="https://outlook.office.com/webhook/…" autoComplete="new-password" />
          </div>
          <button className="secondary" onClick={() => sendChatTest('teams')}>{t('chat.testTeams')}</button>
        </div>
        <label style={{ marginTop: 10 }} htmlFor="settings-also-post-the-scheduled">{t('chat.digestToChat')}</label>
        <select id="settings-also-post-the-scheduled" value={values.digest_chat_enabled} onChange={set('digest_chat_enabled')}>
          <option value="false">{t('chat.emailOnly')}</option>
          <option value="true">{t('chat.emailAndChat')}</option>
        </select>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>{t('chat.save')}</button></div>
      </div>

      <div className="card">
        <h3>{t('alerts.title')}</h3>
        <p className="hint">{t('alerts.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-failure-alerts">{t('alerts.failureAlerts')}</label>
            <select id="settings-failure-alerts" value={values.failure_alerts_enabled} onChange={set('failure_alerts_enabled')}>
              <option value="true">{t('common.enabled')}</option><option value="false">{t('common.disabled')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-alert-recipients-comma-separated">{t('alerts.recipients')}</label>
            <input id="settings-alert-recipients-comma-separated" value={values.failure_alert_emails} onChange={set('failure_alert_emails')} placeholder="ops@example.com, lead@example.com" />
          </div>
        </div>
        <label htmlFor="settings-webhook-url-optional-receives">{t('alerts.webhookUrl')}</label>
        <input id="settings-webhook-url-optional-receives" value={values.failure_alert_webhook} onChange={set('failure_alert_webhook')} placeholder="https://hooks.example.com/cms-failures" />
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>{t('alerts.save')}</button></div>
      </div>

      <div className="card">
        <h3>{t('rem.title')}</h3>
        <p className="hint" style={{ marginTop: 0 }}>{t('rem.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-daily-reminder-run-time">{t('rem.runTime')}</label>
            <input id="settings-daily-reminder-run-time" value={values.reminder_run_time} onChange={set('reminder_run_time')} />
          </div>
          <div>
            <label htmlFor="settings-remind-for">{t('rem.remindFor')}</label>
            <select id="settings-remind-for" value={values.reminders_include_unvalidated}
                    onChange={set('reminders_include_unvalidated')}>
              <option value="false">{t('rem.validatedOnly')}</option>
              <option value="true">{t('rem.validatedAndNot')}</option>
            </select>
          </div>
        </div>
        <p className="hint">
          {t(values.reminders_include_unvalidated === 'true'
            ? 'rem.includingUnvalidated'
            : 'rem.validatedOnlyHint')}
        </p>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>{t('rem.save')}</button></div>
      </div>

      <div className="card">
        <h3>{t('digest.title')}</h3>
        <p className="hint">{t('digest.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-digest">{t('digest.digest')}</label>
            <select id="settings-digest" value={values.digest_enabled} onChange={set('digest_enabled')}>
              <option value="false">{t('common.disabled')}</option><option value="true">{t('common.enabled')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-frequency">{t('digest.frequency')}</label>
            {/* The frequency sent is the server's own value. */}
            <select id="settings-frequency" value={values.digest_frequency} onChange={set('digest_frequency')}>
              <option value="daily">{t('digest.daily')}</option><option value="weekly">{t('digest.weekly')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-day-weekly-only">{t('digest.day')}</label>
            {/* The value is the server's day number; only the name is translated. */}
            <select id="settings-day-weekly-only" value={values.digest_day_of_week} onChange={set('digest_day_of_week')}
              disabled={values.digest_frequency !== 'weekly'}>
              {[0, 1, 2, 3, 4, 5, 6].map((d) => <option key={d} value={d}>{t(`weekday.${d}`)}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="settings-send-time-hh-mm">{t('digest.sendTime')}</label>
            <input id="settings-send-time-hh-mm" value={values.digest_time} onChange={set('digest_time')} placeholder="08:00" />
          </div>
        </div>
        <label htmlFor="settings-recipients-comma-separated-blank">{t('digest.recipients')}</label>
        <input id="settings-recipients-comma-separated-blank" value={values.digest_recipients} onChange={set('digest_recipients')} placeholder="manager@example.com, ops@example.com" />
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>{t('digest.save')}</button>
          <button className="secondary" onClick={sendDigestNow}>{t('digest.sendNow')}</button>
        </div>
      </div>

      </>)}

      {tab === 'workflow' && (<>
      <div className="card">
        <h3>{t('val.title')}</h3>
        <p className="hint" style={{ marginTop: 0 }}>
          {t('val.remindersElsewhere')}{' '}
          <button className="linklike" onClick={() => setTab('notifications')}>
            {t('val.goToNotifications')}
          </button>
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-low-confidence-highlight-threshold">{t('val.threshold')}</label>
            <input id="settings-low-confidence-highlight-threshold" value={values.confidence_threshold} onChange={set('confidence_threshold')} />
          </div>
          <div>
            <label htmlFor="settings-rule-mapping-changes-apply">{t('val.ruleScope')}</label>
            {/* The scope sent is the server's own value. */}
            <select id="settings-rule-mapping-changes-apply" value={values.rule_change_scope} onChange={set('rule_change_scope')}>
              <option value="existing_and_new">{t('val.existingAndNew')}</option>
              <option value="new_only">{t('val.newOnly')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-auto-draft-renewals">{t('val.autoDraft')}</label>
            <select id="settings-auto-draft-renewals" value={values.auto_renewal_enabled} onChange={set('auto_renewal_enabled')}>
              <option value="false">{t('sso.off')}</option>
              <option value="true">{t('sso.on')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-this-many-days-before">{t('val.leadDays')}</label>
            <input id="settings-this-many-days-before" type="number" value={values.auto_renewal_lead_days} onChange={set('auto_renewal_lead_days')}
              disabled={values.auto_renewal_enabled !== 'true'} />
          </div>
        </div>
        <p className="hint">{t('val.autoDraftHint')}</p>
        <div style={{ marginTop: 12 }}><button onClick={saveSettings}>{t('approval.saveSettings')}</button></div>
      </div>

      <div className="card">
        <h3>{t('types.title')}</h3>
        <label htmlFor="settings-contract-type-vocabulary-comma">{t('types.vocabulary')}</label>
        <textarea id="settings-contract-type-vocabulary-comma" rows={2} value={values.contract_types} onChange={set('contract_types')}
          placeholder="NDA, MSA, SOW, Service Agreement, Purchase Order, Lease" />
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>{t('types.save')}</button></div>

        <h4 style={{ marginTop: 18, marginBottom: 6 }}>{t('types.tags')}</h4>
        <p className="hint">{t('types.tagsHint')}</p>
        <table className="grid">
          <thead><tr><th>{t('types.colTag')}</th><th>{t('types.colColor')}</th><th>{t('types.colInUse')}</th><th></th></tr></thead>
          <tbody>
            {tags.map((tag) => (
              <tr key={tag.id}>
                <td><span className="tag-chip" style={tag.color ? { borderColor: tag.color, color: tag.color } : undefined}>{tag.name}</span></td>
                <td>{tag.color || t('common.none')}</td>
                <td>{tag.contract_count}</td>
                <td><button className="danger" onClick={() => deleteTag(tag)}>{t('action.delete')}</button></td>
              </tr>
            ))}
            {tags.length === 0 && <tr><td colSpan={4} className="hint">{t('types.noTags')}</td></tr>}
          </tbody>
        </table>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <input placeholder={t('types.newTagName')} value={newTag.name} onChange={(e) => setNewTag({ ...newTag, name: e.target.value })} />
          <input placeholder={t('types.newTagColor')} value={newTag.color} onChange={(e) => setNewTag({ ...newTag, color: e.target.value })} />
          <button disabled={!newTag.name.trim()} onClick={createTag}>{t('types.addTag')}</button>
        </div>
      </div>

      <div className="card">
        <h3>{t('master.title')}</h3>
        <p className="hint">{t('master.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          <div>
            <span className="field-label" id="master-currencies-label">{t('master.currencies')}</span>
            <div role="group" aria-labelledby="master-currencies-label" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '4px 0 8px' }}>
              {masterLists.currencies.map((c) => (
                <span key={c} className="tag-chip">
                  {c}
                  <button className="secondary" title={t('action.remove')} style={{ padding: '0 6px', marginLeft: 6 }}
                    onClick={() => saveMasterLists({ ...masterLists, currencies: masterLists.currencies.filter((x) => x !== c) })}>×</button>
                </span>
              ))}
              {masterLists.currencies.length === 0 && <span className="hint">{t('master.noneYet')}</span>}
            </div>
            <div className="toolbar" style={{ margin: 0 }}>
              <input placeholder={t('master.currencyExample')} value={newCurrency} onChange={(e) => setNewCurrency(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addCurrency() }} style={{ maxWidth: 120 }} />
              <button className="secondary" onClick={addCurrency}>{t('master.addCurrency')}</button>
            </div>
          </div>
          <div>
            <span className="field-label" id="master-bus-label">{t('master.businessUnits')}</span>
            <div role="group" aria-labelledby="master-bus-label" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '4px 0 8px' }}>
              {masterLists.business_units.map((b) => (
                <span key={b} className="tag-chip">
                  {b}
                  <button className="secondary" title={t('action.remove')} style={{ padding: '0 6px', marginLeft: 6 }}
                    onClick={() => saveMasterLists({ ...masterLists, business_units: masterLists.business_units.filter((x) => x !== b) })}>×</button>
                </span>
              ))}
              {masterLists.business_units.length === 0 && <span className="hint">{t('master.noneYet')}</span>}
            </div>
            <div className="toolbar" style={{ margin: 0 }}>
              <input placeholder={t('master.buExample')} value={newBU} onChange={(e) => setNewBU(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addBU() }} />
              <button className="secondary" onClick={addBU}>{t('master.addBU')}</button>
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <h3>{t('master.letterheads')}</h3>
        <LetterheadSettings businessUnits={masterLists.business_units}
          onSaved={setMessage} onError={setError} />
      </div>

      </>)}

      {tab === 'prompts' && (<>
      <div className="card">
        <h3>{t('prompt.extractionTitle')}</h3>
        <p className="hint">
          {t('prompt.versions', {
            versions: prompts
              .map((v) => `v${v.version}${v.is_active ? ` (${t('prompt.active')})` : ''}`)
              .join(', ') || t('prompt.noVersions'),
            placeholder: '{document_text}',
          })}
        </p>
        <textarea rows={12} value={newPrompt} onChange={(e) => setNewPrompt(e.target.value)} style={{ fontFamily: 'monospace' }} />
        <div style={{ marginTop: 10 }}><button onClick={savePromptVersion}>{t('prompt.saveVersion')}</button></div>
      </div>

      <div className="card">
        <h3>{t('prompt.authoringTitle')}</h3>
        <p className="hint">{t('prompt.authoringIntro')}</p>
        <AuthoringPromptEditor onSaved={() => setMessage(t('prompt.saved'))} onError={setError} />
      </div>

      <div className="card">
        <h3>{t('prompt.templatesTitle')}</h3>
        <p className="hint">{t('prompt.templatesIntro')}</p>
        <EmailTemplateEditor templates={emailTemplates} onSaved={() => { setMessage(t('prompt.templateSaved')); load() }} onError={setError} />
      </div>

      </>)}

      {tab === 'accounts' && (<>
        <div className="pane card">
          <h3>{t('dept.title')}</h3>
          <table className="grid">
            <thead><tr><th>{t('dept.colName')}</th><th>{t('dept.colRecipient')}</th><th>{t('dept.colGates')}</th><th>{t('dept.colActions')}</th></tr></thead>
            <tbody>
              {departments.map((d) => (
                editDept && editDept.id === d.id ? (
                  <tr key={d.id}>
                    <td>
                      <input value={editDept.name}
                        onChange={(e) => setEditDept({ ...editDept, name: e.target.value })} />
                    </td>
                    <td>
                      <input placeholder={t('dept.emailsPlaceholder')} value={editDept.default_recipient_email}
                        onChange={(e) => setEditDept({ ...editDept, default_recipient_email: e.target.value })} />
                    </td>
                    <td>
                      <label style={{ margin: 0 }} htmlFor="settings-legal-sign-off">{t('dept.legalSignoff')}</label>
                      <select id="settings-legal-sign-off" value={editDept.approval_require_legal}
                        onChange={(e) => setEditDept({ ...editDept, approval_require_legal: e.target.value })}>
                        <option value="">{t('dept.inheritGlobal')}</option>
                        <option value="true">{t('dept.required')}</option>
                        <option value="false">{t('dept.notRequired')}</option>
                      </select>
                      <label style={{ margin: '6px 0 0' }} htmlFor="settings-finance-threshold-blank-inherit">{t('dept.financeThreshold')}</label>
                      <input id="settings-finance-threshold-blank-inherit" type="number" placeholder={t('dept.thresholdExample')} value={editDept.approval_value_threshold}
                        onChange={(e) => setEditDept({ ...editDept, approval_value_threshold: e.target.value })} />
                      <label style={{ margin: '6px 0 0' }} htmlFor="settings-default-signers-one-name">{t('dept.defaultSigners')}</label>
                      <textarea id="settings-default-signers-one-name" rows={2} placeholder={'Jane Doe | jane@iks.com | Signer\nVendor Rep | rep@vendor.com | Signer'}
                        value={editDept.default_signers_text}
                        onChange={(e) => setEditDept({ ...editDept, default_signers_text: e.target.value })} />
                    </td>
                    <td>
                      <div className="toolbar" style={{ margin: 0 }}>
                        <button disabled={!editDept.name} onClick={saveDept}>{t('action.save')}</button>
                        <button className="secondary" onClick={() => setEditDept(null)}>{t('action.cancel')}</button>
                      </div>
                    </td>
                  </tr>
                ) : (
                  <tr key={d.id}>
                    <td>{d.name}</td>
                    <td>{d.default_recipient_email || t('common.none')}</td>
                    <td className="hint">
                      {t('dept.gateLegal', {
                        value: t(d.approval_require_legal == null
                          ? 'dept.gateInherit'
                          : d.approval_require_legal ? 'dept.gateRequired' : 'dept.gateOff'),
                      })}
                      {' · '}
                      {t('dept.gateFinance', {
                        value: d.approval_value_threshold == null
                          ? t('dept.gateInherit')
                          : (d.approval_value_threshold === 0
                            ? t('dept.gateOff')
                            : fmt.number(d.approval_value_threshold)),
                      })}
                      {d.default_signers && d.default_signers.length > 0
                        && <> · {t('dept.signerCount', { count: d.default_signers.length })}</>}
                    </td>
                    <td>
                      <div className="toolbar" style={{ margin: 0 }}>
                        <button className="secondary" onClick={() => setEditDept({
                          id: d.id,
                          name: d.name,
                          default_recipient_email: d.default_recipient_email || '',
                          default_recipient_name: d.default_recipient_name || '',
                          approval_require_legal: d.approval_require_legal == null ? '' : String(d.approval_require_legal),
                          approval_value_threshold: d.approval_value_threshold == null ? '' : String(d.approval_value_threshold),
                          default_signers_text: formatSigners(d.default_signers),
                        })}>{t('action.edit')}</button>
                        <button className="danger" onClick={() => deleteDept(d)}>{t('action.remove')}</button>
                      </div>
                    </td>
                  </tr>
                )
              ))}
            </tbody>
          </table>
          <div className="toolbar" style={{ marginTop: 10 }}>
            <input placeholder={t('dept.namePlaceholder')} value={newDept.name} onChange={(e) => setNewDept({ ...newDept, name: e.target.value })} />
            <input placeholder={t('dept.emailsPlaceholder')} value={newDept.default_recipient_email} onChange={(e) => setNewDept({ ...newDept, default_recipient_email: e.target.value })} />
            <button disabled={!newDept.name} onClick={createDept}>{t('action.add')}</button>
          </div>
          <p className="hint">{t('dept.recipientHint')}</p>
        </div>

        <div className="pane card">
          <h3>{t('users.title')}</h3>
          <table className="grid">
            <thead><tr><th>{t('users.colName')}</th><th>{t('users.colEmail')}</th><th>{t('users.colRole')}</th>
              <th>{t('users.colDepartment')}</th><th>{t('users.colStatus')}</th><th>{t('users.colActions')}</th></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>{u.name}</td>
                  <td>{u.email}</td>
                  <td>
                    <MultiSelect allLabel={t('users.roles')} options={roleOptions}
                      value={u.roles && u.roles.length ? u.roles : [u.role]}
                      onChange={(next) => { if (next.length) updateUser(u.id, { roles: next }) }} />
                  </td>
                  <td>
                    {/* A person's department decides which confidential
                        contracts they can read, so it is set here beside the
                        role rather than hidden in a profile screen. */}
                    <select
                      aria-label={t('users.departmentFor', { who: u.name || u.email })}
                      value={u.department_id ?? ''}
                      onChange={(e) => updateUser(u.id, {
                        department_id: e.target.value === '' ? null : Number(e.target.value),
                      })}>
                      <option value="">{t('users.noDepartment')}</option>
                      {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                  </td>
                  <td>
                    <span className={`badge ${u.is_active ? 'VALIDATED' : 'REJECTED'}`}>
                      {t(u.is_active ? 'users.active' : 'users.inactive')}
                    </span>
                  </td>
                  <td>
                    <div className="toolbar" style={{ margin: 0 }}>
                      <button className="secondary" onClick={() => updateUser(u.id, { is_active: !u.is_active })}>
                        {t(u.is_active ? 'users.deactivate' : 'users.activate')}
                      </button>
                      <button className="secondary" onClick={() => { setResetFor(u); setResetPw('') }}>{t('users.resetPassword')}</button>
                      <button className="secondary" title={t('users.reset2faTitle')}
                        onClick={() => resetMfa(u)}>{t('users.reset2fa')}</button>
                      <button className="danger" onClick={() => deleteUser(u)}>{t('action.remove')}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ marginTop: 10 }}>
            <div className="toolbar">
              <input placeholder={t('users.namePlaceholder')} value={newUser.name} onChange={(e) => setNewUser({ ...newUser, name: e.target.value })} />
              <input placeholder={t('users.emailPlaceholder')} value={newUser.email} onChange={(e) => setNewUser({ ...newUser, email: e.target.value })} />
            </div>
            <div className="toolbar">
              <input placeholder={t('users.passwordPlaceholder')} type="password" value={newUser.password} onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} />
              <PasswordRules policy={pwPolicy} />
              <MultiSelect allLabel={t('users.roles')} options={roleOptions}
                value={newUser.roles} onChange={(next) => setNewUser({ ...newUser, roles: next })} />
              <select aria-label={t('users.departmentForNew')} value={newUser.department_id ?? ''}
                onChange={(e) => setNewUser({
                  ...newUser,
                  department_id: e.target.value === '' ? null : Number(e.target.value),
                })}>
                <option value="">{t('users.noDepartment')}</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              {/* The minimum the server will enforce, not the 8 this form used
                  to assume — an administrator can raise it. */}
              <button disabled={!newUser.email || newUser.password.length < (pwPolicy?.min_length || 8) || newUser.roles.length === 0} onClick={createUser}>{t('users.add')}</button>
            </div>
          </div>
        </div>

        <div className="pane card">
          <h3>{t('sec.title')}</h3>
          <p className="hint">{t('sec.intro')}</p>
          <span className="field-label" id="bypass-roles-label">{t('sec.bypassRoles')}</span>
          <div role="group" aria-labelledby="bypass-roles-label">
          <MultiSelect allLabel={t('users.roles')} options={roleOptions}
            value={(values.confidentiality_bypass_roles || '').split(',').map((r) => r.trim()).filter(Boolean)}
            onChange={(next) => setValues({ ...values, confidentiality_bypass_roles: next.join(',') })} />
          </div>
          <p className="hint">{t('sec.bypassHint')}</p>
          <span className="field-label" id="mfa-roles-label" style={{ marginTop: 12 }}>{t('sec.mfaRoles')}</span>
          <div role="group" aria-labelledby="mfa-roles-label">
          <MultiSelect allLabel={t('users.roles')} options={roleOptions}
            value={(values.mfa_required_roles || '').split(',').map((r) => r.trim()).filter(Boolean)}
            onChange={(next) => setValues({ ...values, mfa_required_roles: next.join(',') })} />
          </div>
          <p className="hint">{t('sec.mfaHint')}</p>

          <div style={{ marginTop: 14, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
            <h4 style={{ margin: '0 0 6px' }}>{t('pw.title')}</h4>
            <p className="hint">{t('pw.intro')}</p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label htmlFor="settings-password-min-length">{t('pw.minLength')}</label>
                <input id="settings-password-min-length" type="number" min="8" max="128"
                  value={values.password_min_length ?? '8'} onChange={set('password_min_length')} />
                <p className="hint">{t('pw.minLengthHint')}</p>
              </div>
              <div>
                <label htmlFor="settings-password-block-common">{t('pw.blockCommon')}</label>
                <select id="settings-password-block-common"
                  value={values.password_block_common ?? 'true'} onChange={set('password_block_common')}>
                  <option value="true">{t('common.yes')}</option>
                  <option value="false">{t('common.no')}</option>
                </select>
                <p className="hint">{t('pw.blockCommonHint')}</p>
              </div>
            </div>
            <span className="field-label" style={{ marginTop: 10 }}>{t('pw.mustContain')}</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
              {['lower', 'upper', 'digit', 'symbol'].map((kind) => (
                <label key={kind} style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
                  <input type="checkbox" style={{ width: 'auto' }}
                    checked={(values[`password_require_${kind}`] ?? 'false') === 'true'}
                    onChange={(e) => setValues({ ...values, [`password_require_${kind}`]: String(e.target.checked) })} />
                  {t(`pw.class.${kind}`)}
                </label>
              ))}
            </div>
            {/* Worth saying, because the obvious reading of a composition
                checkbox is that ticking it makes passwords stronger. */}
            <p className="hint">{t('pw.compositionHint')}</p>
            <p className="hint">{t('pw.noRotationHint')}</p>
          </div>

          <div className="toolbar" style={{ marginTop: 10 }}>
            <button onClick={saveSettings}>{t('sec.save')}</button>
          </div>
        </div>

        <div className="pane card">
          <h3>{t('pageAccess.title')}</h3>
          <p className="hint">{t('pageAccess.intro')}</p>
          {pageAccess ? (
            <>
              <div style={{ overflowX: 'auto' }}>
                <table className="grid">
                  <thead>
                    <tr>
                      <th>{t('pageAccess.colPage')}</th>
                      {/* A role name is an identifier the API checks, so the
                          column heading shows the name people know it by. */}
                      {pageAccess.roles.map((r) => (
                        <th key={r} style={{ textAlign: 'center' }}>{roleLabel(r)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {pageAccess.pages.map((p) => (
                      <tr key={p.key}>
                        <td data-i18n="data">{p.label}</td>
                        {pageAccess.roles.map((r) => (
                          <td key={r} style={{ textAlign: 'center' }}>
                            <input
                              type="checkbox"
                              aria-label={t('pageAccess.roleOnPage', { role: roleLabel(r), page: p.label })}
                              checked={(pageAccess.access[p.key] || []).includes(r)}
                              onChange={() => togglePageRole(p.key, r)}
                            />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="toolbar" style={{ marginTop: 10 }}>
                <button onClick={savePageAccess}>{t('pageAccess.save')}</button>
              </div>
            </>
          ) : <p className="hint">{t('common.loading')}</p>}
        </div>
      </>)}

      <div className="card">
        <h3>{t('retr.title')}</h3>
        <p className="hint">{t('retr.intro')}</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-embedding-provider">{t('retr.provider')}</label>
            {/* The provider sent is the server's own value. */}
            <select id="settings-embedding-provider" value={values.embedding_provider} onChange={set('embedding_provider')}>
              <option value="concept">{t('retr.concept')}</option>
              <option value="hashing">{t('retr.hashing')}</option>
              <option value="sentence_transformers">{t('retr.neural')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-neural-model-name">{t('retr.modelName')}</label>
            <input id="settings-neural-model-name" value={values.embedding_model || ''} onChange={set('embedding_model')}
              placeholder="all-MiniLM-L6-v2" />
          </div>
          <div>
            <label htmlFor="settings-vector-weight-in-hybrid">{t('retr.vectorWeight')} <span className="hint">{t('retr.zeroToOne')}</span></label>
            <input id="settings-vector-weight-in-hybrid" type="number" step="0.05" min="0" max="1"
              value={values.hybrid_vector_weight || ''} onChange={set('hybrid_vector_weight')} />
          </div>
        </div>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>{t('retr.save')}</button></div>
      </div>

      <CustomFieldsAdmin />
      <FxRatesAdmin />
      <ApiTokensAdmin />

      {resetFor && (
        <Modal onClose={() => setResetFor(null)} label={t('reset.label', { email: resetFor.email })} style={{ maxWidth: 420 }}>
          <h3 data-i18n="data">{t('reset.title', { email: resetFor.email })}</h3>
          <label htmlFor="settings-new-password-min-8">{t('reset.newPassword')}</label>
          <input id="settings-new-password-min-8" type="password" value={resetPw} onChange={(e) => setResetPw(e.target.value)} autoComplete="new-password" />
          <PasswordRules policy={pwPolicy} />
          <div className="toolbar" style={{ marginTop: 12 }}>
            <button disabled={resetPw.length < (pwPolicy?.min_length || 8)} onClick={submitReset}>{t('reset.submit')}</button>
            <button className="secondary" onClick={() => setResetFor(null)}>{t('action.cancel')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}

/**
 * The deployment's own name and mark.
 *
 * The logo sits at the top because it is the part nobody knows is settable:
 * the interface draws a placeholder when there is none, and this card is where
 * that placeholder turns out to have been an invitation.
 */
function BrandingCard({ onSaved, onError }) {
  const t = useT()
  const brand = useBrand()
  const input = useRef(null)
  const [names, setNames] = useState(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    api.get('/settings')
      .then((v) => {
        if (cancelled) return
        setNames({ brand_name: v.brand_name || '', brand_short_name: v.brand_short_name || '' })
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  async function saveNames() {
    setBusy(true)
    try {
      await api.put('/settings', { values: names })
      // The sidebar and the tab title read the brand from its own context, not
      // from this form, so they only change once that context is refetched.
      brand.reload()
      onSaved(t('brand.saved'))
    } catch (e) { onError(e.message) } finally { setBusy(false) }
  }

  async function upload(file) {
    setBusy(true)
    try {
      const form = new FormData()
      form.append('file', file)
      // Raw fetch rather than api.post: this is multipart, and the api layer
      // JSON-encodes bodies. uploadHeaders() supplies the CSRF token.
      const res = await fetch('/api/settings/brand-logo', {
        method: 'POST', headers: api.uploadHeaders(), credentials: 'same-origin', body: form,
      })
      if (!res.ok) {
        let detail = res.statusText
        try { detail = (await res.json()).detail || detail } catch { /* not json */ }
        throw new Error(detail)
      }
      brand.reload()
      onSaved(t('brand.logoSaved'))
    } catch (e) { onError(e.message) } finally { setBusy(false) }
  }

  async function removeLogo() {
    if (!await confirmDialog(t('brand.confirmRemove'))) return
    setBusy(true)
    try {
      await api.del('/settings/brand-logo')
      brand.reload()
      onSaved(t('brand.logoRemoved'))
    } catch (e) { onError(e.message) } finally { setBusy(false) }
  }

  if (!names) return null
  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>{t('brand.title')}</h3>
      <p className="hint" style={{ marginTop: 0 }}>{t('brand.intro')}</p>

      <span className="field-label" id="brand-logo-label">{t('brand.logo')}</span>
      <div role="group" aria-labelledby="brand-logo-label"
           className="toolbar" style={{ margin: '4px 0 0', alignItems: 'center' }}>
        <span className="brand-preview" aria-label={t('brand.preview')}>
          <BrandMark size={40} maxWidth={200} title={t('brand.preview')} />
        </span>
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif"
               style={{ display: 'none' }}
               onChange={(e) => {
                 const f = e.target.files?.[0]
                 e.target.value = ''
                 if (f) upload(f)
               }} />
        <button className="secondary" disabled={busy} onClick={() => input.current?.click()}>
          {busy ? t('brand.uploading') : t(brand.hasLogo ? 'brand.replace' : 'brand.choose')}
        </button>
        {brand.hasLogo && (
          <button className="danger" disabled={busy} onClick={removeLogo}>{t('brand.remove')}</button>
        )}
      </div>
      {!brand.hasLogo && <p className="hint" style={{ margin: '6px 0 0' }}>{t('brand.noLogo')}</p>}
      <p className="hint">{t('brand.logoHint')}</p>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <div>
          <label htmlFor="brand-name">{t('brand.name')}</label>
          <input id="brand-name" value={names.brand_name}
                 placeholder={t('brand.namePlaceholder')}
                 onChange={(e) => setNames({ ...names, brand_name: e.target.value })} />
        </div>
        <div>
          <label htmlFor="brand-short-name">{t('brand.shortName')}</label>
          <input id="brand-short-name" value={names.brand_short_name}
                 placeholder={t('brand.shortNamePlaceholder')}
                 onChange={(e) => setNames({ ...names, brand_short_name: e.target.value })} />
        </div>
      </div>
      <p className="hint">{t('brand.nameHint')}</p>
      <div><button disabled={busy} onClick={saveNames}>{t('brand.save')}</button></div>
    </div>
  )
}

function CustomFieldsAdmin() {
  const t = useT()
  const [fields, setFields] = useState([])
  const [form, setForm] = useState({ label: '', field_type: 'text', options: '', applies_to_type: '', required: false })
  const [types, setTypes] = useState([])
  const [error, setError] = useState(null)

  const load = () => api.get('/custom-fields?include_inactive=true').then(setFields).catch(() => {})
  useEffect(() => { load(); api.get('/contracts/types').then((r) => setTypes(r.types)).catch(() => {}) }, [])

  async function create() {
    if (!form.label.trim()) return
    setError(null)
    try {
      await api.post('/custom-fields', {
        label: form.label.trim(), field_type: form.field_type,
        options: form.field_type === 'select' ? form.options.split(',').map((s) => s.trim()).filter(Boolean) : null,
        applies_to_type: form.applies_to_type || null, required: form.required,
      })
      setForm({ label: '', field_type: 'text', options: '', applies_to_type: '', required: false })
      load()
    } catch (e) { setError(e.message) }
  }
  async function toggleActive(f) {
    try { await api.put(`/custom-fields/${f.id}`, { active: !f.active }); load() } catch (e) { setError(e.message) }
  }
  async function remove(id) {
    try { await api.del(`/custom-fields/${id}`); load() } catch (e) { setError(e.message) }
  }

  return (
    <div className="card">
      <h3>{t('customFields.title')} <span className="hint">{t('customFields.subtitle')}</span></h3>
      {error && <div className="error">{error}</div>}
      {fields.length > 0 && (
        <table className="grid">
          <thead><tr><th>{t('customFields.colLabel')}</th><th>{t('customFields.colKey')}</th>
            <th>{t('customFields.colType')}</th><th>{t('customFields.colAppliesTo')}</th>
            <th>{t('customFields.colRequired')}</th><th>{t('customFields.colActive')}</th><th></th></tr></thead>
          <tbody>
            {fields.map((f) => (
              <tr key={f.id}>
                <td data-i18n="data">{f.label}</td>
                <td className="hint">{f.key}</td>
                <td>{fieldTypeLabel(f.field_type, t)}{f.field_type === 'select' && f.options.length ? ` (${f.options.join(', ')})` : ''}</td>
                <td>{f.applies_to_type || <span className="hint">{t('customFields.allTypesCell')}</span>}</td>
                <td>{f.required ? '✓' : ''}</td>
                <td><button className="secondary" onClick={() => toggleActive(f)}>{t(f.active ? 'customFields.active' : 'customFields.inactive')}</button></td>
                <td><button className="danger" aria-label={t('action.remove')} onClick={() => remove(f.id)}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="toolbar" style={{ marginTop: 8, flexWrap: 'wrap' }}>
        <input placeholder={t('customFields.labelPlaceholder')} value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
        {/* The field type sent is the server's own value. */}
        <select aria-label={t('customFields.fieldType')} value={form.field_type} onChange={(e) => setForm({ ...form, field_type: e.target.value })}>
          {FIELD_TYPES.map((kind) => (
            <option key={kind} value={kind}>{t(FIELD_TYPE_KEYS[kind])}</option>
          ))}
        </select>
        {form.field_type === 'select' && (
          <input placeholder={t('customFields.optionsPlaceholder')} value={form.options} onChange={(e) => setForm({ ...form, options: e.target.value })} style={{ minWidth: 180 }} />
        )}
        <select aria-label={t('customFields.typesFilter')} value={form.applies_to_type} onChange={(e) => setForm({ ...form, applies_to_type: e.target.value })}>
          <option value="">{t('customFields.allTypes')}</option>
          {types.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
        </select>
        <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={form.required} onChange={(e) => setForm({ ...form, required: e.target.checked })} /> {t('customFields.required')}
        </label>
        <button disabled={!form.label.trim()} onClick={create}>{t('customFields.add')}</button>
      </div>
    </div>
  )
}

function FxRatesAdmin() {
  const { t, fmt } = useI18n()
  const [base, setBase] = useState('INR')
  const [rates, setRates] = useState([])
  const [form, setForm] = useState({ currency: '', rate_to_base: '' })
  const [error, setError] = useState(null)

  const load = () => api.get('/fx/rates').then((r) => { setBase(r.base_currency); setRates(r.rates) }).catch(() => {})
  useEffect(() => { load() }, [])

  async function saveBase() {
    try { await api.put('/settings', { values: { base_currency: base } }) } catch (e) { setError(e.message) }
  }
  async function upsert() {
    if (!form.currency.trim() || !form.rate_to_base) return
    setError(null)
    try { await api.put('/fx/rates', { currency: form.currency.trim(), rate_to_base: Number(form.rate_to_base) }); setForm({ currency: '', rate_to_base: '' }); load() }
    catch (e) { setError(e.message) }
  }
  async function remove(cur) {
    try { await api.del(`/fx/rates/${cur}`); load() } catch (e) { setError(e.message) }
  }

  return (
    <div className="card">
      <h3>{t('fx.title')} <span className="hint">{t('fx.subtitle')}</span></h3>
      {error && <div className="error">{error}</div>}
      <div className="toolbar" style={{ margin: '0 0 10px' }}>
        <label style={{ margin: 0 }} htmlFor="settings-base-currency">{t('fx.baseCurrency')}</label>
        <input id="settings-base-currency" value={base} onChange={(e) => setBase(e.target.value.toUpperCase())} style={{ maxWidth: 100 }} />
        <button className="secondary" onClick={saveBase}>{t('fx.saveBase')}</button>
        <span className="hint">{t('fx.baseHint', { base })}</span>
      </div>
      {rates.length > 0 && (
        <table className="grid">
          <thead><tr><th>{t('fx.colCurrency')}</th><th>{t('fx.colRate', { base })}</th>
            <th>{t('fx.colUpdated')}</th><th></th></tr></thead>
          <tbody>
            {rates.map((r) => (
              <tr key={r.currency}>
                <td>{r.currency}</td><td>{r.rate_to_base}</td>
                <td className="hint">{fmt.date(r.updated_at)}</td>
                <td><button className="danger" aria-label={t('action.remove')} onClick={() => remove(r.currency)}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="toolbar" style={{ marginTop: 8 }}>
        <input placeholder={t('fx.currencyPlaceholder')} value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })} style={{ maxWidth: 140 }} />
        <input type="number" step="0.0001" placeholder={t('fx.colRate', { base })} value={form.rate_to_base} onChange={(e) => setForm({ ...form, rate_to_base: e.target.value })} style={{ maxWidth: 140 }} />
        <button disabled={!form.currency.trim() || !form.rate_to_base} onClick={upsert}>{t('fx.setRate')}</button>
      </div>
    </div>
  )
}

/**
 * Test, then plan, then run — in that order, with the plan on the screen first.
 *
 * The first sync against a real directory is where the search base turns out to
 * be one OU too high, and the difference between meeting that as a list of
 * names and meeting it as a queue of people who cannot sign in is the whole
 * value of this panel. Nothing here submits a plan: the server recomputes it,
 * so what the browser is showing can only ever be out of date, never wrong.
 */
function DirectorySync() {
  const { t, fmt } = useI18n()
  const [status, setStatus] = useState(null)
  const [tested, setTested] = useState(null)
  const [plan, setPlan] = useState(null)
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)

  const load = useCallback(() => {
    api.get('/directory/status').then(setStatus).catch(() => {})
  }, [])
  useEffect(() => {
    let cancelled = false
    api.get('/directory/status')
      .then((d) => { if (!cancelled) setStatus(d) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  async function run(what, fn) {
    setError(null); setBusy(what)
    try { return await fn() } catch (e) { setError(e.message); return null } finally { setBusy(null) }
  }

  const test = () => run('test', async () => { setTested(await api.post('/directory/test')) })
  const preview = () => run('plan', async () => { setPlan(await api.get('/directory/plan')) })
  const sync = () => run('sync', async () => {
    const ok = await confirmDialog({
      title: t('sync.confirmTitle'),
      message: plan
        ? t('sync.confirmPlan', { create: plan.create.length, disable: plan.disable.length })
        : t('sync.confirmBlind'),
      confirmText: t('sync.confirmRun'),
    })
    if (!ok) return
    await api.post('/directory/sync')
    setPlan(null)
    load()
  })

  if (!status) return null
  const last = status.last_sync

  return (
    <div className="card">
      <h3>{t('sync.title')}</h3>
      {error && <div className="error">{error}</div>}
      {!status.configured && (
        <p className="hint">{t('sync.notConfigured')}</p>
      )}
      <div className="toolbar" style={{ margin: '6px 0' }}>
        <button className="secondary" disabled={busy !== null} onClick={test}>
          {t(busy === 'test' ? 'sync.checking' : 'sync.testConnection')}
        </button>
        <button className="secondary" disabled={busy !== null} onClick={preview}>
          {t(busy === 'plan' ? 'sync.workingOut' : 'sync.preview')}
        </button>
        <button disabled={busy !== null || !status.enabled} onClick={sync}>
          {t(busy === 'sync' ? 'sync.running' : 'sync.runNow')}
        </button>
      </div>

      {tested && (
        <div className={tested.ok ? 'success' : 'error'}>{tested.message}</div>
      )}

      {plan && (
        <div style={{ marginTop: 10 }}>
          {plan.blocked && <div className="error">{plan.blocked}</div>}
          <p className="hint">
            {t('sync.counts', {
              directory: fmt.number(plan.directory_count),
              governed: fmt.number(plan.governed_count),
            })}
          </p>
          <PlanList title={t('sync.wouldCreate')} rows={plan.create}
                    render={(r) => `${r.email} — ${r.name} (${r.role})`} />
          <PlanList title={t('sync.wouldUpdate')} rows={plan.update}
                    render={(r) => `${r.email} — ${Object.keys(r.changes).join(', ')}`} />
          <PlanList
            title={t(plan.deprovision === 'disable' ? 'sync.wouldClose' : 'sync.leaversOnly')}
            rows={plan.disable} render={(r) => `${r.email} — ${r.why}`} />
          <PlanList title={t('sync.protected')} rows={plan.protected}
                    render={(r) => `${r.email} — ${r.reason}`} />
          <PlanList title={t('sync.closedLocally')}
                    rows={plan.closed_locally} render={(r) => r.email} />
          <PlanList title={t('sync.unmanaged')}
                    rows={plan.unmanaged} render={(r) => `${r.email} (${r.role})`} />
        </div>
      )}

      {last && (
        <p className="hint" style={{ marginTop: 10 }}>
          {/* The outcome sentence is the server's own words either way; only
              the frame around it and the "did not run" prefix are translated. */}
          {t('sync.lastRun', {
            when: fmt.dateTime(last.at),
            outcome: last.ok ? last.message : t('sync.didNotRun', { message: last.message }),
          })}
        </p>
      )}
    </div>
  )
}

function PlanList({ title, rows, render }) {
  const t = useT()
  if (!rows || rows.length === 0) return null
  return (
    <div style={{ marginTop: 8 }}>
      <strong>{t('sync.planCount', { title, count: rows.length })}</strong>
      <ul style={{ margin: '4px 0 0 18px' }}>
        {rows.map((r, i) => <li key={r.email || i}>{render(r)}</li>)}
      </ul>
    </div>
  )
}

/**
 * The annual "who can get into this system, and should they still" question.
 *
 * Assembling it by hand from three screens is slow enough that it gets done
 * once a year and stale enough that it is wrong by February. The counts here
 * are the ones a reviewer actually chases; the export is the artifact they were
 * asked for.
 */
function AccessReview() {
  const { t, fmt } = useI18n()
  const [summary, setSummary] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    let cancelled = false
    api.get('/directory/access-review')
      .then((d) => { if (!cancelled) setSummary(d.summary) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [])

  if (!summary) return error ? <div className="card"><div className="error">{error}</div></div> : null

  return (
    <div className="card">
      <h3>{t('review.title')}</h3>
      <p className="hint">{t('review.intro')}</p>
      <table className="grid">
        <tbody>
          <tr><th style={{ width: 280 }}>{t('review.accounts')}</th>
            <td>{t('review.openOf', {
              open: fmt.number(summary.active_users), total: fmt.number(summary.users),
            })}</td></tr>
          <tr><th>{t('review.administrators')}</th><td>{fmt.number(summary.privileged)}</td></tr>
          <tr>
            <th>{t('review.dormant', { days: fmt.number(summary.dormant_days) })}</th>
            <td>{fmt.number(summary.dormant)}</td>
          </tr>
          <tr><th>{t('review.noSecondFactor')}</th><td>{fmt.number(summary.without_second_factor)}</td></tr>
          <tr>
            <th>{t('review.unmanaged')}</th>
            <td>{fmt.number(summary.unmanaged)} <span className="hint">{t('review.unmanagedHint')}</span></td>
          </tr>
          <tr>
            <th>{t('review.apiTokens')}</th>
            <td>{t('review.tokensWriting', {
              total: fmt.number(summary.api_tokens), writing: fmt.number(summary.writing_tokens),
            })}</td>
          </tr>
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 8 }}>
        <button onClick={() => api
          .download('/directory/access-review.csv', 'access-review.csv')
          .catch((e) => setError(e.message))}>
          {t('review.export')}
        </button>
      </div>
      <p className="hint">{t('review.auditNote')}</p>
    </div>
  )
}

/**
 * The write scopes, each with the sentence that says what it actually permits.
 *
 * An administrator issuing a token is deciding how much of the register an
 * outside system can change, and "write:obligations" on its own does not tell
 * them that — so the description is shown beside the box, not behind a tooltip.
 */
function ScopePicker({ options, selected, onToggle }) {
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      {options.map((s) => (
        // Both the scope's name and the sentence beside it come from
        // /api-tokens/scopes. The name is what the caller must send, and the
        // description is the server's own copy: this list is deliberately not
        // written out in the browser, so that a scope added to the server
        // cannot go missing from the form that grants it — which also means
        // there is no client catalogue to translate it against.
        <label key={s.scope} data-i18n="data"
               style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
          <input type="checkbox" checked={selected.includes(s.scope)}
                 onChange={() => onToggle(s.scope)} />
          <span>
            <code>{s.scope}</code> <span className="hint">— {s.description}</span>
          </span>
        </label>
      ))}
    </div>
  )
}

function ApiTokensAdmin() {
  const { t, fmt } = useI18n()
  const [tokens, setTokens] = useState([])
  const [name, setName] = useState('')
  const [expires, setExpires] = useState('')
  const [newToken, setNewToken] = useState(null)   // raw token shown once
  const [catalog, setCatalog] = useState(null)
  const [error, setError] = useState(null)
  // The scope list comes from the API rather than being written out here, so a
  // scope added to the server cannot go missing from the form that grants it.
  const [scopeCatalog, setScopeCatalog] = useState([])
  const [newScopes, setNewScopes] = useState([])
  const [editing, setEditing] = useState(null)     // token id whose scopes are open
  const [draftScopes, setDraftScopes] = useState([])

  const load = () => api.get('/api-tokens').then(setTokens).catch(() => {})
  useEffect(() => { load() }, [])
  useEffect(() => {
    let cancelled = false
    api.get('/api-tokens/scopes')
      .then((rows) => { if (!cancelled) setScopeCatalog(rows) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  // `read` is granted to every token and cannot be taken away, so it is shown
  // as a fact rather than offered as a choice.
  const grantable = scopeCatalog.filter((s) => !s.always)
  const toggle = (list, scope) => (
    list.includes(scope) ? list.filter((s) => s !== scope) : [...list, scope]
  )

  async function create() {
    if (!name.trim()) return
    setError(null)
    try {
      const created = await api.post('/api-tokens', {
        name: name.trim(), expires_on: expires || null, scopes: newScopes,
      })
      setNewToken(created.token); setName(''); setExpires(''); setNewScopes([]); load()
    } catch (e) { setError(e.message) }
  }
  async function saveScopes(id) {
    setError(null)
    try {
      await api.put(`/api-tokens/${id}/scopes`, { scopes: draftScopes })
      setEditing(null); load()
    } catch (e) { setError(e.message) }
  }
  async function revoke(id) {
    try { await api.post(`/api-tokens/${id}/revoke`); load() } catch (e) { setError(e.message) }
  }
  async function remove(id) {
    try { await api.del(`/api-tokens/${id}`); load() } catch (e) { setError(e.message) }
  }
  async function showCatalog() {
    // Catalog requires an API token; if the admin has none, explain.
    if (tokens.length === 0) { setCatalog('need-token'); return }
    setCatalog(t('tokens.catalogAt'))
  }

  return (
    <div className="card">
      <h3>{t('tokens.title')} <span className="hint">{t('tokens.subtitle')}</span></h3>
      {error && <div className="error">{error}</div>}
      <p className="hint">{t('tokens.intro')}</p>
      <p className="hint">{t('tokens.scopesIntro')}</p>
      {newToken && (
        <div className="success" style={{ wordBreak: 'break-all' }}>
          {t('tokens.newToken')} <code>{newToken}</code>
          <div><button className="secondary" style={{ marginTop: 6 }} onClick={() => setNewToken(null)}>{t('tokens.dismiss')}</button></div>
        </div>
      )}
      {tokens.length > 0 && (
        <table className="grid">
          <thead><tr><th>{t('tokens.colName')}</th><th>{t('tokens.colPrefix')}</th><th>{t('tokens.colCanDo')}</th>
            <th>{t('tokens.colLastUsed')}</th><th>{t('tokens.colExpires')}</th><th>{t('tokens.colStatus')}</th><th></th></tr></thead>
          <tbody>
            {tokens.map((tok) => (
              <Fragment key={tok.id}>
                <tr>
                  <td data-i18n="data">{tok.name}</td>
                  <td className="hint">{tok.prefix}…</td>
                  <td className="hint">
                    {/* A scope name is what the API checks, so it is shown as
                        the caller must send it. */}
                    {(tok.scopes || ['read']).filter((s) => s !== 'read').length === 0
                      ? t('tokens.readOnly')
                      : (tok.scopes || []).filter((s) => s !== 'read').join(', ')}
                  </td>
                  <td className="hint">{tok.last_used_at ? fmt.dateTime(tok.last_used_at) : t('tokens.never')}</td>
                  <td className="hint">{fmt.date(tok.expires_at)}</td>
                  <td>{tok.active
                    ? <span className="badge VALIDATED">{t('tokens.active')}</span>
                    : <span className="badge REJECTED">{t('tokens.revoked')}</span>}</td>
                  <td>
                    <div className="toolbar" style={{ margin: 0 }}>
                      <button className="secondary" onClick={() => {
                        setEditing(editing === tok.id ? null : tok.id)
                        setDraftScopes((tok.scopes || []).filter((s) => s !== 'read'))
                      }}>{t(editing === tok.id ? 'action.cancel' : 'tokens.scopes')}</button>
                      {tok.active && <button className="secondary" onClick={() => revoke(tok.id)}>{t('tokens.revoke')}</button>}
                      <button className="danger" aria-label={t('action.remove')} onClick={() => remove(tok.id)}>×</button>
                    </div>
                  </td>
                </tr>
                {editing === tok.id && (
                  <tr>
                    <td colSpan={7}>
                      <ScopePicker options={grantable} selected={draftScopes}
                                   onToggle={(s) => setDraftScopes(toggle(draftScopes, s))} />
                      <button style={{ marginTop: 6 }} onClick={() => saveScopes(tok.id)}>
                        {t('tokens.saveScopes', { name: tok.name })}
                      </button>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
      <div className="toolbar" style={{ marginTop: 8, flexWrap: 'wrap' }}>
        <input placeholder={t('tokens.namePlaceholder')} value={name} onChange={(e) => setName(e.target.value)} />
        <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} title={t('tokens.expiryTitle')} />
        <button disabled={!name.trim()} onClick={create}>{t('tokens.create')}</button>
        <span className="spacer" />
        <button className="secondary" onClick={showCatalog}>{t('tokens.catalog')}</button>
      </div>
      {grantable.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div className="hint">{t('tokens.newScopesHint')}</div>
          <ScopePicker options={grantable} selected={newScopes}
                       onToggle={(s) => setNewScopes(toggle(newScopes, s))} />
        </div>
      )}
      {catalog && (
        <p className="hint" style={{ marginTop: 6 }}>
          {catalog === 'need-token' ? t('tokens.catalogNeedToken') : catalog}
        </p>
      )}
    </div>
  )
}

function StatusBadge({ on, onText, offText }) {
  return <span className={`badge ${on ? 'VALIDATED' : 'REJECTED'}`}>{on ? onText : offText}</span>
}

function AuthoringPromptEditor({ onSaved, onError }) {
  const t = useT()
  const [catalog, setCatalog] = useState([])
  const [name, setName] = useState('clause_polish')
  const [content, setContent] = useState('')
  const current = catalog.find((c) => c.name === name) || catalog[0]

  const reload = () => api.get('/settings/prompt-catalog').then(setCatalog).catch(() => {})
  useEffect(() => { reload() }, [])
  useEffect(() => {
    if (current) { setName(current.name); setContent(current.content || '') }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.name, catalog])

  async function save(value) {
    try { await api.post('/settings/prompts', { name, content: value, activate: true }); await reload(); setContent(''); onSaved() }
    catch (e) { onError(e.message) }
  }

  const placeholders = current?.placeholders || []
  // Always show text: the edited buffer, else the active/default prompt.
  const shown = content || current?.content || current?.default || ''
  const dirty = current && content !== '' && content !== current.content
  if (catalog.length === 0) {
    return <p className="hint">{t('authorPrompt.loadFailed')}</p>
  }
  return (
    <div>
      <div className="toolbar" style={{ margin: '0 0 8px' }}>
        <label style={{ margin: 0 }} htmlFor="settings-prompt">{t('authorPrompt.prompt')}</label>
        {/* The prompt's own name and description are the server's copy. */}
        <select id="settings-prompt" value={name} onChange={(e) => { setName(e.target.value); setContent('') }}>
          {catalog.map((c) => (
            <option key={c.name} value={c.name}>
              {c.customized ? t('authorPrompt.customizedOption', { label: c.label }) : c.label}
            </option>
          ))}
        </select>
      </div>
      {current?.description && <p className="hint">{current.description}</p>}
      {placeholders.length > 0 && (
        <p className="hint">
          {t('authorPrompt.placeholders', { list: placeholders.map((ph) => `{${ph}}`).join(' ') })}
        </p>
      )}
      <textarea rows={8} value={shown} onChange={(e) => setContent(e.target.value)} style={{ fontFamily: 'monospace' }} />
      <div className="toolbar" style={{ marginTop: 10 }}>
        <button onClick={() => save(shown)} disabled={!dirty}>{t('prompt.saveVersion')}</button>
        <button className="secondary" onClick={() => current && setContent(current.default || '')}>{t('authorPrompt.loadDefault')}</button>
        {current?.customized && <span className="badge">{t('authorPrompt.customized')}</span>}
      </div>
    </div>
  )
}

function EmailTemplateEditor({ templates, onSaved, onError }) {
  const t = useT()
  const [name, setName] = useState('expiry_reminder')
  const current = templates.find((tpl) => tpl.name === name) || templates[0]
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')

  // Reflect the selected template (server merges built-in defaults with overrides).
  useEffect(() => {
    if (current) { setName(current.name); setSubject(current.subject || ''); setBody(current.body || '') }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.name, templates])

  async function save() {
    try { await api.put(`/settings/email-templates/${name}`, { subject, body }); onSaved() }
    catch (e) { onError(e.message) }
  }
  async function reset() {
    if (!await confirmDialog(t('tpl.resetConfirm'))) return
    try { await api.del(`/settings/email-templates/${name}`); onSaved() }
    catch (e) { onError(e.message) }
  }
  function resetToDefaultLocal() {
    if (current) { setSubject(current.default_subject || ''); setBody(current.default_body || '') }
  }

  const placeholders = current?.placeholders || []
  const dirty = current && (subject !== current.subject || body !== current.body)

  return (
    <div>
      <div className="toolbar" style={{ margin: '0 0 8px' }}>
        <label style={{ margin: 0 }} htmlFor="settings-template">{t('tpl.template')}</label>
        {/* The template's own name and description are the server's copy. */}
        <select id="settings-template" value={name} onChange={(e) => setName(e.target.value)}>
          {templates.map((tpl) => (
            <option key={tpl.name} value={tpl.name}>
              {tpl.customized
                ? t('authorPrompt.customizedOption', { label: tpl.label || tpl.name })
                : (tpl.label || tpl.name)}
            </option>
          ))}
        </select>
      </div>
      {current?.description && <p className="hint">{current.description}</p>}
      {placeholders.length > 0 && (
        <p className="hint">
          {t('authorPrompt.placeholders', { list: placeholders.map((ph) => `{${ph}}`).join(' ') })}
        </p>
      )}
      <label htmlFor="settings-subject">{t('tpl.subject')}</label>
      <input id="settings-subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
      <label htmlFor="settings-body-html">{t('tpl.body')}</label>
      <textarea id="settings-body-html" rows={8} value={body} onChange={(e) => setBody(e.target.value)} style={{ fontFamily: 'monospace' }} />
      <div className="toolbar" style={{ marginTop: 10 }}>
        <button onClick={save} disabled={!dirty}>{t('tpl.save')}</button>
        <button className="secondary" onClick={resetToDefaultLocal}>{t('tpl.loadDefault')}</button>
        {current?.customized && <button className="danger" onClick={reset}>{t('tpl.resetToDefault')}</button>}
        {current?.customized && <span className="badge">{t('authorPrompt.customized')}</span>}
      </div>
    </div>
  )
}

/** Certificates: what HTTPS is serving, and uploading a replacement.
 *
 * It uploads and validates; it does not install. The backend runs as `cms`,
 * cannot write to /etc/nginx/ssl and cannot reload nginx — deliberately, since
 * a web application able to replace its host's certificate is one whose worst
 * day is much worse. So the card is explicit that applying is a separate
 * privileged step, and hands over the exact command rather than implying the
 * upload was the whole job.
 */
function CertificatesCard({ onSaved, onError }) {
  const { t, fmt } = useI18n()
  const [status, setStatus] = useState(null)
  const [cert, setCert] = useState(null)
  const [key, setKey] = useState(null)
  const [inter, setInter] = useState(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)

  const load = useCallback(() => {
    api.get('/settings/tls').then(setStatus).catch(() => setStatus({ live: null, staged: null }))
  }, [])
  useEffect(load, [load])

  async function upload() {
    if (!cert || !key) return
    setBusy(true); setResult(null)
    try {
      const form = new FormData()
      form.append('certificate', cert)
      form.append('private_key', key)
      if (inter) form.append('intermediate', inter)
      // Raw fetch: multipart, which the api layer would JSON-encode.
      const res = await fetch('/api/settings/tls', {
        method: 'POST', headers: api.uploadHeaders(), credentials: 'same-origin', body: form,
      })
      if (!res.ok) {
        let detail = res.statusText
        try { detail = (await res.json()).detail || detail } catch { /* not json */ }
        throw new Error(detail)
      }
      setResult(await res.json())
      setCert(null); setKey(null); setInter(null)
      onSaved(t('tls.staged'))
      load()
    } catch (e) { onError(e.message) } finally { setBusy(false) }
  }

  async function discard() {
    if (!await confirmDialog(t('tls.discardConfirm'))) return
    try { await api.del('/settings/tls'); setResult(null); onSaved(t('tls.discarded')); load() }
    catch (e) { onError(e.message) }
  }

  // Days remaining is the number somebody actually acts on, so it is coloured
  // rather than buried in a date.
  const expiryClass = (days) => (days == null ? '' : days < 0 ? 'error' : days < 21 ? 'warn' : 'success')

  return (
    <div className="card">
      <h3>{t('tls.title')}</h3>
      <p className="hint">{t('tls.intro')}</p>

      <span className="field-label">{t('tls.nowServing')}</span>
      {!status ? <p className="hint">{t('common.loading')}</p>
        : !status.live ? (
          <p className="hint">{t('tls.noneInstalled', { path: status.live_path })}</p>
        ) : (
          <table className="grid">
            <tbody>
              <tr><td>{t('tls.colSubject')}</td><td data-i18n="data">{status.live.subject}</td></tr>
              <tr><td>{t('tls.colHostnames')}</td><td data-i18n="data">{(status.live.hostnames || []).join(', ') || '—'}</td></tr>
              <tr><td>{t('tls.colIssuer')}</td><td data-i18n="data">{status.live.issuer}</td></tr>
              <tr>
                <td>{t('tls.colExpires')}</td>
                <td>
                  {status.live.expires_at ? fmt.date(status.live.expires_at) : '—'}
                  {status.live.days_remaining != null && (
                    <span className={expiryClass(status.live.days_remaining)} style={{ marginLeft: 8 }}>
                      {status.live.days_remaining < 0
                        ? t('tls.expiredAgo', { days: Math.abs(status.live.days_remaining) })
                        : t('tls.daysLeft', { days: status.live.days_remaining })}
                    </span>
                  )}
                </td>
              </tr>
              <tr>
                <td>{t('tls.colChain')}</td>
                <td>
                  {status.live.chain_complete
                    ? t('tls.chainComplete', { count: status.live.chain_length })
                    : <span className="error">{t('tls.chainLeafOnly')}</span>}
                </td>
              </tr>
            </tbody>
          </table>
        )}

      {status?.staged && (
        <div className="card" style={{ background: 'var(--risk-bg, #fff6f4)', marginTop: 10 }}>
          {/* Uploaded is not installed. Saying so is the point of showing it. */}
          <strong>{t('tls.stagedHeading')}</strong>
          <p className="hint" data-i18n="data">
            {status.staged.certificate.subject} — {t('tls.stagedExpires', {
              date: status.staged.certificate.not_after,
            })}
          </p>
          <p className="hint">{t('tls.applyWith')}</p>
          <pre className="doc-render" style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}
            data-i18n="data">{status.staged.apply_command}</pre>
          <p className="hint">{t('tls.applyAlso')}</p>
          <button className="danger" onClick={discard}>{t('tls.discard')}</button>
        </div>
      )}

      <div style={{ marginTop: 14, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
        <strong>{t('tls.uploadHeading')}</strong>
        <p className="hint">{t('tls.uploadHint')}</p>
        <label htmlFor="tls-cert">{t('tls.fileCertificate')}</label>
        <input id="tls-cert" type="file" accept=".crt,.pem,.cer" onChange={(e) => setCert(e.target.files[0] || null)} />
        <label htmlFor="tls-key" style={{ marginTop: 8 }}>{t('tls.fileKey')}</label>
        <input id="tls-key" type="file" accept=".key,.pem,.txt" onChange={(e) => setKey(e.target.files[0] || null)} />
        <p className="hint">{t('tls.keyHint')}</p>
        <label htmlFor="tls-inter" style={{ marginTop: 8 }}>{t('tls.fileIntermediate')}</label>
        <input id="tls-inter" type="file" accept=".crt,.pem,.cer,.ca-bundle" onChange={(e) => setInter(e.target.files[0] || null)} />
        <p className="hint">{t('tls.intermediateHint')}</p>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button disabled={!cert || !key || busy} onClick={upload}>
            {busy ? t('tls.checking') : t('tls.upload')}
          </button>
        </div>
      </div>

      {result && (result.warnings || []).length > 0 && (
        <div className="card" style={{ marginTop: 10 }}>
          <strong>{t('tls.worthKnowing')}</strong>
          <ul style={{ margin: '6px 0 0' }}>
            {result.warnings.map((w, i) => <li key={i} className="hint" data-i18n="data">{w}</li>)}
          </ul>
        </div>
      )}
    </div>
  )
}
