import { Fragment, useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { confirmDialog } from '../confirm'
import LetterheadSettings from '../components/LetterheadSettings'
import SigningCertificate from '../components/SigningCertificate'
import MultiSelect from '../components/MultiSelect'
import Modal from '../components/Modal'

const ROLE_OPTIONS = ['SUPER_ADMIN', 'ADMIN', 'VALIDATOR', 'VIEWER', 'AUTHOR', 'LEGAL', 'APPROVER', 'REQUESTER']

// Suggested models per provider, roughly most→least capable. Larger models give
// better extraction accuracy; "Custom…" allows any other model id.
const MODEL_OPTIONS = {
  claude: ['claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5-20251001'],
  openai: ['gpt-4o', 'gpt-4.1', 'gpt-4o-mini', 'gpt-4.1-mini'],
  // The 1.5 series was withdrawn from the Gemini API — offering it here only
  // gets a 404 back at extraction time.
  gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'],
}

// One line describing what the Drive poller last did. "Running" alone was
// unfalsifiable: a poller failing on every cycle looked exactly like a healthy
// one, so a misconfiguration could sit there for weeks importing nothing.
function driveHealth(gdrive) {
  if (!gdrive.enabled) return 'Disabled'
  if (!gdrive.configured) return 'Not configured — add a folder ID and credentials JSON'
  const last = gdrive.last_poll
  if (!last) return 'No poll has completed yet'
  const when = new Date(last.at)
  const stamp = Number.isNaN(when.getTime()) ? last.at : when.toLocaleString()
  return `Last poll ${stamp} — ${last.message}`
}

// One line describing what the mailbox poller last did, for the same reason the
// Drive one has it: "Enabled" alone cannot distinguish a working poller from one
// whose password changed three weeks ago.
function mailboxHealth(mailbox) {
  if (!mailbox.enabled) return 'Disabled'
  if (!mailbox.configured) return 'Not configured — add a server and username'
  const last = mailbox.last_poll
  if (!last) return 'No poll has completed yet'
  const when = new Date(last.at)
  const stamp = Number.isNaN(when.getTime()) ? last.at : when.toLocaleString()
  return `Last poll ${stamp} — ${last.message}`
}

// Admin Settings is split into tabs so each configuration area is uncluttered.
const SETTINGS_TABS = [
  ['general', 'General'],
  ['google', 'Google & AI'],
  ['signatures', 'Signatures'],
  ['notifications', 'Notifications'],
  ['workflow', 'Workflow'],
  ['prompts', 'Prompts & Templates'],
  ['accounts', 'Users & Access'],
]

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
      if (res.contracts_repointed > 0) setMsg(`Renamed to ${res.name}; ${res.contracts_repointed} contract(s) re-pointed to the new name.`)
      setEdit(null); load()
    } catch (e) { setErr(e.message) }
  }
  async function remove(id) {
    if (!await confirmDialog('Delete this internal entity?')) return
    try { await api.del(`/internal-entities/${id}`); load() } catch (e) { setErr(e.message) }
  }
  async function doMerge() {
    setErr(null); setMsg(null)
    const sources = selected.filter((id) => id !== mergeTarget)
    try {
      const res = await api.post(`/internal-entities/${mergeTarget}/merge`, { source_ids: sources })
      setMsg(`Merged ${res.absorbed.length} entity(ies) into ${res.target.name}; ${res.contracts_moved} contract(s) re-pointed.`)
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
      setMsg(`Re-pointed ${res.contracts_moved} contract(s) to ${capTarget}${res.aliases_learned.length ? `; learned ${res.aliases_learned.length} alias(es)` : ''}.`)
      setCaptured((await api.get('/internal-entities/captured-values')).values)
      setCapSel([]); load()
    } catch (e) { setErr(e.message) }
  }

  return (
    <div role="group" aria-labelledby="org-entities-label" style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
      <span className="field-label" id="org-entities-label">Internal (organization) entities — recognized as the signing entity, never the vendor</span>
      <p className="hint">
        Define each of your own entities once, with its aliases/abbreviations. During extraction the AI
        is given these names and normalizes similar‑looking names in the document to the exact canonical
        name (e.g. “IKS”, “Inventurus Knowledge Sol Pvt Ltd” → “Inventurus Knowledge Solutions”).
      </p>
      {err && <div className="error">{err}</div>}
      {msg && <div className="success">{msg}</div>}
      {selected.length >= 2 && (
        <div className="toolbar" style={{ margin: '0 0 8px' }}>
          <button onClick={() => setMergeTarget(selected[0])}>Merge {selected.length} entities…</button>
          <button className="secondary" onClick={() => setSelected([])}>Clear selection</button>
        </div>
      )}
      <table className="grid">
        <thead><tr><th></th><th>Canonical name</th><th>Aliases / variants</th><th>Actions</th></tr></thead>
        <tbody>
          {rows.map((e) => (edit && edit.id === e.id ? (
            <tr key={e.id}>
              <td></td>
              <td><input value={edit.name} onChange={(ev) => setEdit({ ...edit, name: ev.target.value })} /></td>
              <td><input value={edit.aliases_text} placeholder="IKS, Inventurus, Inventurus Knowledge Sol"
                onChange={(ev) => setEdit({ ...edit, aliases_text: ev.target.value })} /></td>
              <td><div className="toolbar" style={{ margin: 0 }}>
                <button disabled={!edit.name.trim()} onClick={save}>Save</button>
                <button className="secondary" onClick={() => setEdit(null)}>Cancel</button>
              </div></td>
            </tr>
          ) : (
            <tr key={e.id}>
              <td><input type="checkbox" style={{ width: 'auto' }} aria-label={`Select ${e.name}`}
                checked={selected.includes(e.id)} onChange={() => toggle(e.id)} /></td>
              <td>{e.name}</td>
              <td className="hint">{(e.aliases || []).join(', ') || '—'}</td>
              <td><div className="toolbar" style={{ margin: 0 }}>
                <button className="secondary" onClick={() => setEdit({ id: e.id, name: e.name, aliases_text: (e.aliases || []).join(', ') })}>Edit</button>
                <button className="danger" onClick={() => remove(e.id)}>×</button>
              </div></td>
            </tr>
          )))}
          {rows.length === 0 && <tr><td colSpan="4" className="hint">No internal entities yet — add yours below.</td></tr>}
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 10 }}>
        <input placeholder="Canonical name (e.g. Inventurus Knowledge Solutions)" value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input placeholder="Aliases, comma-separated (IKS, Inventurus)" value={form.aliases}
          onChange={(e) => setForm({ ...form, aliases: e.target.value })} />
        <button disabled={!form.name.trim()} onClick={create}>Add entity</button>
        <span className="spacer" />
        <button className="secondary" onClick={captured === null ? openConsolidate : () => setCaptured(null)}>
          {captured === null ? 'Consolidate captured names…' : 'Hide consolidation'}
        </button>
      </div>

      {captured !== null && (
        <div role="group" aria-labelledby="consolidate-entities-label" style={{ marginTop: 12, borderTop: '1px dashed var(--border)', paddingTop: 12 }}>
          <span className="field-label" id="consolidate-entities-label">Consolidate signing-entity names captured on contracts</span>
          <p className="hint">
            These are the distinct signing-entity strings currently on contracts. Variant spellings of the
            same entity (extra spaces/punctuation) show as separate rows on the dashboard. Tick the variants,
            pick the canonical entity to keep, and re-point every matching contract to it in one go. Each
            re-pointed spelling is also learned as an alias so future extraction snaps to the canonical name.
          </p>
          <table className="grid">
            <thead><tr><th></th><th>Captured value</th><th>On contracts</th><th>Resolves to</th></tr></thead>
            <tbody>
              {captured.length === 0 && <tr><td colSpan="4" className="hint">No signing-entity values on contracts yet.</td></tr>}
              {captured.map((v) => (
                <tr key={v.value}>
                  <td><input type="checkbox" style={{ width: 'auto' }} aria-label={`Select ${v.value}`}
                    checked={capSel.includes(v.value)}
                    onChange={() => setCapSel((s) => s.includes(v.value) ? s.filter((x) => x !== v.value) : [...s, v.value])} /></td>
                  <td>{v.value}{v.is_canonical && <span className="badge VALIDATED" style={{ marginLeft: 6 }}>canonical</span>}</td>
                  <td>{v.count}</td>
                  <td className="hint">{v.canonical || <span className="badge warn">no match</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="toolbar" style={{ marginTop: 8 }}>
            <span className="hint">{capSel.length} selected → re-point to</span>
            <select aria-label="— canonical entity —" value={capTarget} onChange={(e) => setCapTarget(e.target.value)}>
              <option value="">— canonical entity —</option>
              {rows.map((e) => <option key={e.id} value={e.name}>{e.name}</option>)}
            </select>
            <button disabled={capSel.length === 0 || !capTarget} onClick={repoint}>Re-point contracts</button>
          </div>
        </div>
      )}

      {mergeTarget && (
        <Modal onClose={() => setMergeTarget(null)} label="Merge internal entities" style={{ maxWidth: 520 }}>
          <h3>Merge internal entities</h3>
          <p className="hint">
            Choose the entity to <b>keep</b>. The others are folded into it: contracts signed
            under them are re-pointed to the survivor, their names become aliases, and they are archived.
          </p>
          <label htmlFor="settings-keep-survivor">Keep (survivor)</label>
          <select id="settings-keep-survivor" value={mergeTarget} onChange={(e) => setMergeTarget(Number(e.target.value))}>
            {selectedEntities.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
          <p style={{ marginTop: 10 }}>
            Folding in: {selectedEntities.filter((e) => e.id !== mergeTarget).map((e) => e.name).join(', ')}
          </p>
          <div className="toolbar" style={{ marginTop: 12 }}>
            <button onClick={doMerge}>Merge</button>
            <button className="secondary" onClick={() => setMergeTarget(null)}>Cancel</button>
          </div>
        </Modal>
      )}
    </div>
  )
}

function ModelSelect({ options, value, onChange, id }) {
  const known = options.includes(value)
  const [custom, setCustom] = useState(value !== '' && value != null && !known)

  if (custom) {
    return (
      <div className="toolbar" style={{ margin: 0 }}>
        <input id={id} value={value || ''} onChange={(e) => onChange(e.target.value)} placeholder="model id" />
        <button type="button" className="secondary" onClick={() => { setCustom(false); onChange(options[0]) }}>
          Pick from list
        </button>
      </div>
    )
  }
  return (
    <select id={id} value={known ? value : ''} onChange={(e) => {
      if (e.target.value === '__custom__') { setCustom(true); onChange('') }
      else onChange(e.target.value)
    }}>
      {!known && <option value="" disabled>— select a model —</option>}
      {options.map((m) => <option key={m} value={m}>{m}</option>)}
      <option value="__custom__">Custom / other…</option>
    </select>
  )
}

const APPROVER_ROLES = ['LEGAL', 'APPROVER', 'ADMIN', 'VALIDATOR']
const COND_TYPES = [
  ['always', 'Always'], ['value_gte', 'Value ≥'], ['contract_type', 'Contract type ='], ['department', 'Department id ='],
]

// Editor for the configurable multi-stage approval workflow. Serializes to the
// `approval_policy` JSON setting; empty = legacy legal/finance gates.
function ApprovalWorkflowEditor({ value, onChange }) {
  let stages = []
  try { stages = value ? JSON.parse(value) : [] } catch { stages = [] }
  if (!Array.isArray(stages)) stages = []
  const push = (next) => onChange(next.length ? JSON.stringify(next) : '')
  const update = (i, patch) => push(stages.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const add = () => push([...stages, {
    key: `stage${stages.length + 1}`, name: `Stage ${stages.length + 1}`,
    approver_role: 'APPROVER', order: stages.length + 1, condition: { type: 'always' }, sla_days: null,
  }])
  const remove = (i) => push(stages.filter((_, j) => j !== i))

  return (
    <div style={{ marginTop: 14, borderTop: '1px solid var(--border, #e6ebf0)', paddingTop: 12 }}>
      <h4 style={{ margin: '0 0 4px' }}>Approval workflow (multi-stage)</h4>
      <p className="hint">
        Ordered, conditional, role-based approval stages required before signature. Same order number = parallel;
        lower order runs first. Leave empty to use the simple Legal/Finance gates above.
      </p>
      {stages.length > 0 && (
        <table className="grid">
          <thead><tr><th>Stage name</th><th>Approver role</th><th>Order</th><th>Applies when</th><th>SLA days</th><th></th></tr></thead>
          <tbody>
            {stages.map((s, i) => (
              <tr key={i}>
                <td><input value={s.name || ''} onChange={(e) => update(i, { name: e.target.value, key: (e.target.value || `stage${i + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '_') })} /></td>
                <td><select aria-label={`Approver role for step ${i + 1}`} value={s.approver_role || 'APPROVER'} onChange={(e) => update(i, { approver_role: e.target.value })}>
                  {APPROVER_ROLES.map((r) => <option key={r} value={r}>{r}</option>)}</select></td>
                <td><input type="number" min="1" style={{ maxWidth: 70 }} value={s.order ?? i + 1} onChange={(e) => update(i, { order: Number(e.target.value) })} /></td>
                <td><div className="toolbar" style={{ margin: 0 }}>
                  <select aria-label={`Condition for step ${i + 1}`} value={(s.condition || {}).type || 'always'} onChange={(e) => update(i, { condition: { type: e.target.value, value: (s.condition || {}).value } })}>
                    {COND_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                  {(s.condition || {}).type && (s.condition.type !== 'always') && (
                    <input style={{ maxWidth: 120 }} value={(s.condition || {}).value ?? ''}
                      onChange={(e) => update(i, { condition: { type: s.condition.type, value: e.target.value } })}
                      placeholder={s.condition.type === 'value_gte' ? 'amount' : s.condition.type === 'department' ? 'dept id' : 'e.g. MSA'} />
                  )}
                </div></td>
                <td><input type="number" min="0" style={{ maxWidth: 70 }} value={s.sla_days ?? ''} onChange={(e) => update(i, { sla_days: e.target.value === '' ? null : Number(e.target.value) })} /></td>
                <td><button className="danger" onClick={() => remove(i)}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="toolbar" style={{ marginTop: 8 }}>
        <button className="secondary" onClick={add}>+ Add stage</button>
        <span className="hint">Remember to Save settings below.</span>
      </div>
    </div>
  )
}

export default function SettingsPage() {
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
      <h2>Admin Settings</h2>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="settings-tabs">
        {SETTINGS_TABS.map(([key, label]) => (
          <button key={key} className={`tab${tab === key ? ' active' : ''}`} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'general' && (<>
      {systemStatus && (
        <div className="card">
          <div className="toolbar" style={{ margin: 0 }}>
            <h3 style={{ margin: 0 }}>System status</h3>
            <span className="spacer" />
            {systemStatus.ingestion && (systemStatus.ingestion.paused_all || systemStatus.ingestion.can_resume
              ? <button className="secondary" onClick={resumeIngestion}>▶ Resume ingestion</button>
              : <button className="danger" onClick={pauseIngestion}>⏸ Pause all ingestion</button>)}
          </div>
          <p className="hint">Live state of the background services and scheduled jobs.</p>
          <table className="grid">
            <thead><tr><th>Service</th><th>State</th><th>Detail</th></tr></thead>
            <tbody>
              <tr>
                <td>Local folder watcher</td>
                <td><StatusBadge on={systemStatus.watcher.running} onText="Running" offText={systemStatus.watcher.enabled ? 'Stopped' : 'Disabled'} /></td>
                <td>{(systemStatus.watcher.roots || '—').split('\n').join(', ')}</td>
              </tr>
              {systemStatus.extraction && (
                <tr>
                  <td>AI extraction</td>
                  <td><StatusBadge on={systemStatus.extraction.enabled} onText="Running" offText="Paused" /></td>
                  <td>{systemStatus.extraction.queued ? `${systemStatus.extraction.queued} file(s) queued` : 'Idle'}</td>
                </tr>
              )}
              <tr>
                <td>Google Drive poller</td>
                <td><StatusBadge on={systemStatus.gdrive.running && !(systemStatus.gdrive.last_poll && !systemStatus.gdrive.last_poll.ok)} onText="Running" offText={systemStatus.gdrive.enabled ? (systemStatus.gdrive.running ? 'Failing' : 'Stopped') : 'Disabled'} /></td>
                <td>{driveHealth(systemStatus.gdrive)}</td>
              </tr>
              <tr>
                <td>Scheduled digest</td>
                <td><StatusBadge on={systemStatus.digest.enabled} onText="Enabled" offText="Disabled" /></td>
                <td>{systemStatus.digest.enabled ? `${systemStatus.digest.frequency} at ${systemStatus.digest.time}` : '—'}</td>
              </tr>
              {(systemStatus.jobs || []).map((j) => (
                <tr key={j.id}>
                  <td>{j.label}</td>
                  <td><span className="badge VALIDATED">Scheduled</span></td>
                  <td>Next run: {j.next_run ? new Date(j.next_run).toLocaleString() : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <h3>Folder monitoring</h3>
        <label htmlFor="settings-watched-folders-one-per">Watched folders — one per line, each monitored recursively (new subfolders included)</label>
        <textarea id="settings-watched-folders-one-per" rows={3} value={values.watch_roots} onChange={set('watch_roots')}
          placeholder={'/data/contracts\n/mnt/shared/legal-agreements'} />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-watching-enabled">Watching enabled</label>
            <select id="settings-watching-enabled" value={values.watch_enabled} onChange={set('watch_enabled')}>
              <option value="true">Enabled</option><option value="false">Disabled</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-file-type-filters-extensions">File-type filters (extensions)</label>
            <input id="settings-file-type-filters-extensions" value={values.supported_extensions} onChange={set('supported_extensions')} />
          </div>
          <div>
            <label htmlFor="settings-file-stability-wait-seconds">File stability wait (seconds)</label>
            <input id="settings-file-stability-wait-seconds" value={values.file_stability_seconds} onChange={set('file_stability_seconds')} />
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <label htmlFor="settings-ai-extraction">AI extraction</label>
          <select id="settings-ai-extraction" value={values.extraction_enabled} onChange={set('extraction_enabled')} style={{ maxWidth: 220 }}>
            <option value="true">Enabled</option><option value="false">Paused (stop extraction)</option>
          </select>
          <p className="hint">
            Set <b>Watching</b> to Disabled to stop monitoring folders, and <b>AI extraction</b> to Paused to
            stop processing. Paused files stay queued and are extracted when you re-enable — nothing is lost.
          </p>
        </div>
      </div>

      </>)}

      {tab === 'google' && (<>
      <div className="card">
        <h3>Google Sign-In (SSO)</h3>
        <p className="hint">
          Lets users sign in with their Google account. Create an OAuth 2.0 Client
          ID (type “Web application”) in Google Cloud Console with this app's URL
          as an authorized JavaScript origin, and paste the Client ID below. The
          Client ID is public. Existing users are matched by email; unknown emails
          are only created when auto-provision is on and an allowed domain is set.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-google-sign-in">Google Sign-In</label>
            <select id="settings-google-sign-in" value={values.google_auth_enabled} onChange={set('google_auth_enabled')}>
              <option value="false">Disabled</option><option value="true">Enabled</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-oauth-client-id">OAuth Client ID</label>
            <input id="settings-oauth-client-id" value={values.google_client_id} onChange={set('google_client_id')}
              placeholder="1234567890-abc.apps.googleusercontent.com" />
          </div>
          <div>
            <label htmlFor="settings-allowed-email-domain-optional">Allowed email domain (optional, restricts sign-in)</label>
            <input id="settings-allowed-email-domain-optional" value={values.google_allowed_domain} onChange={set('google_allowed_domain')} placeholder="example.com" />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-auto-provision-unknown-users">Auto-provision unknown users</label>
              <select id="settings-auto-provision-unknown-users" value={values.google_auto_provision} onChange={set('google_auto_provision')}>
                <option value="false">Off</option><option value="true">On (requires domain)</option>
              </select>
            </div>
            <div>
              <label htmlFor="settings-default-role-for-new">Default role for new users</label>
              <select id="settings-default-role-for-new" value={values.google_default_role} onChange={set('google_default_role')}>
                <option>VIEWER</option><option>VALIDATOR</option><option>ADMIN</option><option>AUTHOR</option><option>LEGAL</option><option>APPROVER</option>
              </select>
            </div>
          </div>
        </div>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>Save Google Sign-In settings</button></div>
      </div>

      <div className="card">
        <h3>On-prem SSO (OIDC)</h3>
        <p className="hint">Sign in against an internal identity provider (Keycloak, ADFS, Entra internal) via OpenID Connect. Local password login always remains available.</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-sso-enabled">SSO enabled</label>
            <select id="settings-sso-enabled" value={values.oidc_enabled} onChange={set('oidc_enabled')}>
              <option value="false">Off</option><option value="true">On</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-button-label">Button label</label>
            <input id="settings-button-label" value={values.oidc_button_label || ''} onChange={set('oidc_button_label')} placeholder="Sign in with SSO" />
          </div>
          <div>
            <label htmlFor="settings-client-id">Client ID</label>
            <input id="settings-client-id" value={values.oidc_client_id || ''} onChange={set('oidc_client_id')} />
          </div>
          <div>
            <label htmlFor="settings-client-secret">Client secret</label>
            <input id="settings-client-secret" type="password" value={values.oidc_client_secret || ''} onChange={set('oidc_client_secret')} autoComplete="new-password" />
          </div>
          <div>
            <label htmlFor="settings-authorization-endpoint">Authorization endpoint</label>
            <input id="settings-authorization-endpoint" value={values.oidc_authorization_endpoint || ''} onChange={set('oidc_authorization_endpoint')} placeholder="https://idp.internal/authorize" />
          </div>
          <div>
            <label htmlFor="settings-token-endpoint">Token endpoint</label>
            <input id="settings-token-endpoint" value={values.oidc_token_endpoint || ''} onChange={set('oidc_token_endpoint')} placeholder="https://idp.internal/token" />
          </div>
          <div>
            <label htmlFor="settings-userinfo-endpoint">Userinfo endpoint</label>
            <input id="settings-userinfo-endpoint" value={values.oidc_userinfo_endpoint || ''} onChange={set('oidc_userinfo_endpoint')} placeholder="https://idp.internal/userinfo" />
          </div>
          <div>
            <label htmlFor="settings-redirect-uri">Redirect URI</label>
            <input id="settings-redirect-uri" value={values.oidc_redirect_uri || ''} onChange={set('oidc_redirect_uri')} placeholder="https://cms.internal/api/auth/oidc/callback" />
          </div>
          <div>
            <label htmlFor="settings-scopes">Scopes</label>
            <input id="settings-scopes" value={values.oidc_scopes || ''} onChange={set('oidc_scopes')} placeholder="openid email profile" />
          </div>
          <div>
            <label htmlFor="settings-allowed-email-domain-span">Allowed email domain <span className="hint">(optional)</span></label>
            <input id="settings-allowed-email-domain-span" value={values.oidc_allowed_domain || ''} onChange={set('oidc_allowed_domain')} placeholder="example.com" />
          </div>
          <div>
            <label htmlFor="settings-auto-provision-unknown-users-2">Auto-provision unknown users</label>
            <select id="settings-auto-provision-unknown-users-2" value={values.oidc_auto_provision} onChange={set('oidc_auto_provision')}>
              <option value="false">Off</option><option value="true">On</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-default-role-for-new-2">Default role for new users</label>
            <select id="settings-default-role-for-new-2" value={values.oidc_default_role} onChange={set('oidc_default_role')}>
              {['REQUESTER', 'VIEWER', 'VALIDATOR', 'AUTHOR', 'LEGAL', 'APPROVER', 'ADMIN'].map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </div>
        </div>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>Save SSO settings</button></div>
      </div>

      <div className="card">
        <h3>Directory sync (LDAP / Active Directory)</h3>
        <p className="hint">
          Accounts could be created three ways here and closed none, so somebody
          who left kept working access until a person remembered to switch it off
          — and because local password login always remains available, disabling
          them in Active Directory did not close this door. Point this at the
          directory the organisation already runs and leavers are closed here too.
        </p>
        <p className="hint">
          Nothing is ever deleted, only closed: a user is referenced by the
          contracts they validated and every audit entry they wrote. Accounts the
          directory has never matched — the break-glass administrator, a service
          account — are reported and left alone.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="dir-enabled">Directory sync</label>
            <select id="dir-enabled" value={values.directory_enabled} onChange={set('directory_enabled')}>
              <option value="false">Off</option><option value="true">On</option>
            </select>
          </div>
          <div>
            <label htmlFor="dir-uri">Server</label>
            <input id="dir-uri" value={values.directory_server_uri || ''} onChange={set('directory_server_uri')}
                   placeholder="ldaps://dc01.internal:636" />
          </div>
          <div>
            <label htmlFor="dir-bind">Bind DN <span className="hint">(read-only service account)</span></label>
            <input id="dir-bind" value={values.directory_bind_dn || ''} onChange={set('directory_bind_dn')}
                   placeholder="CN=svc-cms,OU=Service,DC=example,DC=com" />
          </div>
          <div>
            <label htmlFor="dir-pass">Bind password</label>
            <input id="dir-pass" type="password" autoComplete="new-password"
                   value={values.directory_bind_password || ''} onChange={set('directory_bind_password')} />
          </div>
          <div>
            <label htmlFor="dir-base">Search base</label>
            <input id="dir-base" value={values.directory_base_dn || ''} onChange={set('directory_base_dn')}
                   placeholder="OU=Staff,DC=example,DC=com" />
          </div>
          <div>
            <label htmlFor="dir-filter">User filter</label>
            <input id="dir-filter" value={values.directory_user_filter || ''} onChange={set('directory_user_filter')}
                   placeholder="(&(objectClass=user)(objectCategory=person))" />
          </div>
          <div>
            <label htmlFor="dir-mail">Email attribute</label>
            <input id="dir-mail" value={values.directory_attr_email || ''} onChange={set('directory_attr_email')} placeholder="mail" />
          </div>
          <div>
            <label htmlFor="dir-name">Name attribute</label>
            <input id="dir-name" value={values.directory_attr_name || ''} onChange={set('directory_attr_name')} placeholder="displayName" />
          </div>
          <div>
            <label htmlFor="dir-dept">Department attribute</label>
            <input id="dir-dept" value={values.directory_attr_department || ''} onChange={set('directory_attr_department')} placeholder="department" />
          </div>
          <div>
            <label htmlFor="dir-groups">Groups attribute</label>
            <input id="dir-groups" value={values.directory_attr_groups || ''} onChange={set('directory_attr_groups')} placeholder="memberOf" />
          </div>
          <div>
            <label htmlFor="dir-role">Default role</label>
            <select id="dir-role" value={values.directory_default_role} onChange={set('directory_default_role')}>
              {['REQUESTER', 'VIEWER', 'VALIDATOR', 'AUTHOR', 'LEGAL', 'APPROVER', 'ADMIN'].map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="dir-deprov">People no longer in the directory</label>
            <select id="dir-deprov" value={values.directory_deprovision} onChange={set('directory_deprovision')}>
              <option value="disable">Close their account</option>
              <option value="report">Only report them</option>
            </select>
          </div>
          <div>
            <label htmlFor="dir-ceiling">Stop if a run would close more than</label>
            <input id="dir-ceiling" type="number" min="0" max="100"
                   value={values.directory_max_disable_percent || ''}
                   onChange={set('directory_max_disable_percent')} />
            <span className="hint">% of directory accounts. 0 turns the guard off.</span>
          </div>
          <div>
            <label htmlFor="dir-nightly">Run every night</label>
            <select id="dir-nightly" value={values.directory_sync_enabled} onChange={set('directory_sync_enabled')}>
              <option value="false">Off</option><option value="true">On</option>
            </select>
          </div>
          <div>
            <label htmlFor="dir-time">At</label>
            <input id="dir-time" type="time" value={values.directory_sync_time || ''} onChange={set('directory_sync_time')} />
          </div>
        </div>
        <div style={{ marginTop: 10 }}>
          <label htmlFor="dir-map">Group → role mapping <span className="hint">(JSON; the first matching group wins)</span></label>
          <textarea id="dir-map" rows={4} value={values.directory_group_map || ''}
                    onChange={set('directory_group_map')}
                    placeholder='[{"group": "CN=CMS-Admins,OU=Groups,DC=example,DC=com", "role": "ADMIN"}]' />
          <p className="hint">
            A group cannot be mapped to Super Admin: whoever administers the
            directory groups would otherwise be able to take the top of this
            application by editing a membership.
          </p>
        </div>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>Save directory settings</button></div>
      </div>

      <DirectorySync />
      <AccessReview />

      <div className="card">
        <h3>Mailbox monitoring</h3>
        <p className="hint">
          Watches a mailbox for contract attachments and runs them through the same
          pipeline as the watched folders — executed contracts arrive by email almost
          everywhere, and saving them to a folder by hand is where they go missing.
          Who sent it and under what subject is recorded against each file.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="mb-enabled">Mailbox monitoring</label>
            <select id="mb-enabled" value={values.mailbox_enabled} onChange={set('mailbox_enabled')}>
              <option value="false">Disabled</option><option value="true">Enabled</option>
            </select>
          </div>
          <div>
            <label htmlFor="mb-host">IMAP server</label>
            <input id="mb-host" value={values.mailbox_host} onChange={set('mailbox_host')}
              placeholder="mail.example.com" />
          </div>
          <div>
            <label htmlFor="mb-port">Port</label>
            <input id="mb-port" type="number" value={values.mailbox_port} onChange={set('mailbox_port')} />
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="mb-ssl">Connection</label>
            <select id="mb-ssl" value={values.mailbox_ssl} onChange={set('mailbox_ssl')}>
              <option value="true">SSL/TLS (usually port 993)</option>
              <option value="false">Plain, or STARTTLS (usually port 143)</option>
            </select>
          </div>
          <div>
            <label htmlFor="mb-user">Username</label>
            <input id="mb-user" value={values.mailbox_username} onChange={set('mailbox_username')}
              placeholder="contracts@example.com" autoComplete="off" />
          </div>
          <div>
            <label htmlFor="mb-pass">Password</label>
            <input id="mb-pass" type="password" value={values.mailbox_password}
              onChange={set('mailbox_password')} autoComplete="off" />
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="mb-folder">Folder</label>
            <input id="mb-folder" value={values.mailbox_folder} onChange={set('mailbox_folder')}
              placeholder="INBOX" />
          </div>
          <div>
            <label htmlFor="mb-interval">Poll interval (seconds, min 30)</label>
            <input id="mb-interval" type="number" min="30" step="30"
              value={values.mailbox_poll_seconds} onChange={set('mailbox_poll_seconds')} />
          </div>
          <div>
            <label htmlFor="mb-max">Largest attachment (MB)</label>
            <input id="mb-max" type="number" min="1" value={values.mailbox_max_attachment_mb}
              onChange={set('mailbox_max_attachment_mb')} />
          </div>
        </div>
        <label htmlFor="mb-senders">Accept contracts from — one address or @domain per line</label>
        <textarea id="mb-senders" rows={2} value={values.mailbox_allowed_senders}
          onChange={set('mailbox_allowed_senders')} placeholder={'@example.com\ndeals@vendor.com'} />
        <p className="hint">
          Leave blank to accept from anyone who knows the address — which is an open
          door onto the extraction pipeline. A domain entry admits everyone at that
          domain, which is usually the rule you want.
        </p>
        {systemStatus?.mailbox && (
          <p className="hint" style={{ marginTop: 6 }}>
            <strong>Status:</strong> {mailboxHealth(systemStatus.mailbox)}
          </p>
        )}
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>Save mailbox settings</button>
          <button className="secondary" onClick={pollMailboxNow}>Poll mailbox now</button>
        </div>
        {mailReport && (
          <div className="card" style={{ marginTop: 10, background: mailReport.ok ? '#f2f8f2' : '#fff6f4', borderColor: mailReport.ok ? '#bfe0bf' : '#f2c4bb' }}>
            <div className="toolbar" style={{ margin: 0 }}>
              <strong>Poll result</strong>
              <span className="hint">
                imported {mailReport.imported} from {mailReport.messages} unread message(s)
                {mailReport.skipped_sender ? ` · ${mailReport.skipped_sender} refused on the sender list` : ''}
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
        <h3>Google Drive monitoring</h3>
        <p className="hint">
          Monitors Drive folder(s) with a Google service account (read-only). New
          files are downloaded and run through the same ingestion pipeline as the
          local watched folders. Share each Drive folder with the service
          account's email, then paste its credentials JSON below.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-drive-monitoring">Drive monitoring</label>
            <select id="settings-drive-monitoring" value={values.gdrive_enabled} onChange={set('gdrive_enabled')}>
              <option value="false">Disabled</option><option value="true">Enabled</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-poll-interval-seconds-min">Poll interval (seconds, min 30)</label>
            <input id="settings-poll-interval-seconds-min" type="number" min="30" step="30" value={values.gdrive_poll_seconds}
              onChange={set('gdrive_poll_seconds')} />
          </div>
          <div>
            <label htmlFor="settings-local-staging-folder-for">Local staging folder for downloads</label>
            <input id="settings-local-staging-folder-for" value={values.gdrive_staging_dir} onChange={set('gdrive_staging_dir')} />
          </div>
        </div>
        <label htmlFor="settings-drive-folder-ids-one">Drive folder IDs — one per line (the ID is the last path segment of the folder URL)</label>
        <textarea id="settings-drive-folder-ids-one" rows={2} value={values.gdrive_folder_ids} onChange={set('gdrive_folder_ids')}
          placeholder={'1AbCdEfGhIjKlMnOpQrStUvWxYz'} />
        <label htmlFor="settings-service-account-credentials-json">Service-account credentials JSON {values.gdrive_credentials_json ? '(configured — leave masked to keep)' : ''}</label>
        <textarea id="settings-service-account-credentials-json" rows={4} value={values.gdrive_credentials_json} onChange={set('gdrive_credentials_json')}
          placeholder='{"type":"service_account", ...}' style={{ fontFamily: 'monospace' }} autoComplete="off" />
        <p className="hint">
          Stored server-side only, never returned to the browser. This must be a
          <strong> service-account key</strong> (its JSON has <code>"type": "service_account"</code>
          {' '}and a <code>client_email</code>) — not an OAuth client ID file.
        </p>
        {systemStatus?.gdrive && (
          <p className="hint" style={{ marginTop: 6 }}>
            <strong>Status:</strong> {driveHealth(systemStatus.gdrive)}
          </p>
        )}
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>Save Drive settings</button>
          <button className="secondary" onClick={pollDriveNow}>Poll Drive now</button>
        </div>
        {driveReport && (
          <div className="card" style={{ marginTop: 10, background: driveReport.ok ? '#f2f8f2' : '#fff6f4', borderColor: driveReport.ok ? '#bfe0bf' : '#f2c4bb' }}>
            <div className="toolbar" style={{ margin: 0 }}>
              <strong>Poll result</strong>
              <span className="hint">
                imported {driveReport.imported} · {driveReport.candidates ?? 0} importable of {driveReport.seen} file(s) seen across {driveReport.folders.length} folder(s)
              </span>
            </div>
            {driveReport.service_account_email && (
              <p className="hint" style={{ margin: '6px 0 0' }}>
                Service account: <code>{driveReport.service_account_email}</code> — each Drive folder must be shared with this address.
              </p>
            )}
            {driveReport.folders.length > 0 && (
              <table className="grid" style={{ marginTop: 8 }}>
                <thead><tr><th>Folder ID</th><th>Listed</th><th>Importable</th><th>Imported</th><th>Problem</th></tr></thead>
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
        <h3>AI document processing</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-extraction-provider">Extraction provider</label>
            <select id="settings-extraction-provider" value={values.extraction_provider} onChange={set('extraction_provider')}>
              <option value="claude">Claude (Anthropic)</option>
              <option value="openai">ChatGPT (OpenAI)</option>
              <option value="gemini">Gemini (Google)</option>
              <option value="custom">Custom (self-hosted LLM)</option>
            </select>
            <p className="hint">Documents are processed with the selected provider using its API key below.
              For better accuracy, pick a larger model — then re-run any low-confidence files from the Ingestion Log (Retry).</p>
          </div>
          <div />
        </div>

        {values.extraction_provider === 'claude' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-anthropic-api-key">Anthropic API key {values.anthropic_api_key ? '(configured — leave masked to keep)' : '(currently using ANTHROPIC_API_KEY env var)'}</label>
              <input id="settings-anthropic-api-key" type="password" value={values.anthropic_api_key} onChange={set('anthropic_api_key')}
                placeholder="sk-ant-…" autoComplete="new-password" />
            </div>
            <div>
              <label htmlFor="model-claude">Claude model</label>
              <ModelSelect id="model-claude" options={MODEL_OPTIONS.claude} value={values.claude_model}
                onChange={(v) => setValues({ ...values, claude_model: v })} />
            </div>
          </div>
        )}
        {values.extraction_provider === 'openai' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-openai-api-key">OpenAI API key {values.openai_api_key ? '(configured — leave masked to keep)' : ''}</label>
              <input id="settings-openai-api-key" type="password" value={values.openai_api_key} onChange={set('openai_api_key')}
                placeholder="sk-…" autoComplete="new-password" />
            </div>
            <div>
              <label htmlFor="model-openai">OpenAI model</label>
              <ModelSelect id="model-openai" options={MODEL_OPTIONS.openai} value={values.openai_model}
                onChange={(v) => setValues({ ...values, openai_model: v })} />
            </div>
          </div>
        )}
        {values.extraction_provider === 'gemini' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-gemini-api-key">Gemini API key {values.gemini_api_key ? '(configured — leave masked to keep)' : ''}</label>
              <input id="settings-gemini-api-key" type="password" value={values.gemini_api_key} onChange={set('gemini_api_key')}
                placeholder="AIza…" autoComplete="new-password" />
            </div>
            <div>
              <label htmlFor="model-gemini">Gemini model</label>
              <ModelSelect id="model-gemini" options={MODEL_OPTIONS.gemini} value={values.gemini_model}
                onChange={(v) => setValues({ ...values, gemini_model: v })} />
            </div>
          </div>
        )}
        {values.extraction_provider === 'custom' && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label htmlFor="settings-base-url-openai-compatible">Base URL (OpenAI-compatible endpoint)</label>
                <input id="settings-base-url-openai-compatible" value={values.custom_api_base} onChange={set('custom_api_base')}
                  placeholder="http://localhost:8000/v1" />
              </div>
              <div>
                <label htmlFor="settings-model-name">Model name</label>
                <input id="settings-model-name" value={values.custom_model} onChange={set('custom_model')}
                  placeholder="my-model-7b" />
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label htmlFor="settings-api-key">API key {values.custom_api_key ? '(configured — leave masked to keep)' : '(optional)'}</label>
                <input id="settings-api-key" type="password" value={values.custom_api_key} onChange={set('custom_api_key')}
                  placeholder="leave blank if your server needs no key" autoComplete="new-password" />
              </div>
              <div />
            </div>
            <p className="hint">
              Point this at your own model server exposing the OpenAI Chat Completions API
              (vLLM, Ollama, LM Studio, LocalAI, TGI, …). The base URL usually ends in <code>/v1</code>.
            </p>
          </>
        )}
        <p className="hint">API keys are stored server-side only and never returned to the browser.</p>

        <div className="toolbar" style={{ marginTop: 6 }}>
          <button className="secondary" disabled={aiTesting} onClick={testAiProvider}
            title="Send one short prompt to the configured provider and report what comes back">
            {aiTesting ? 'Testing…' : 'Test AI connection'}
          </button>
          <span className="hint">Save first — the test uses the stored settings.</span>
        </div>
        {aiTest && (
          <div className={aiTest.ok ? 'success' : 'error'} style={{ marginTop: 6 }}>
            <strong>{aiTest.ok ? '✓ Reached' : '✗ Failed'}: {aiTest.provider} / {aiTest.model || '(no model)'}</strong>
            {aiTest.error && <div style={{ marginTop: 4, fontFamily: 'monospace', fontSize: '0.75rem', wordBreak: 'break-word' }}>{aiTest.error}</div>}
            {aiTest.hint && <div style={{ marginTop: 4 }}>{aiTest.hint}</div>}
            {aiTest.ok && aiTest.reply && <div className="hint" style={{ marginTop: 4 }}>Replied: “{aiTest.reply}”</div>}
          </div>
        )}

        <div style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
          <label>
            <input type="checkbox" style={{ width: 'auto', marginRight: 6 }}
              checked={values.secondary_extraction_enabled === 'true'}
              onChange={(e) => setValues({ ...values, secondary_extraction_enabled: e.target.checked ? 'true' : 'false' })} />
            Enable a second AI extractor
          </label>
          <p className="hint">A different provider you can re-run a document through on demand (“Retry with 2nd AI” in the Ingestion Log) when the first extraction came out poorly.</p>
          {values.secondary_extraction_enabled === 'true' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
              <div>
                <label htmlFor="settings-second-extractor-provider">Second extractor provider</label>
                <select id="settings-second-extractor-provider" value={values.secondary_extraction_provider} onChange={set('secondary_extraction_provider')}>
                  <option value="claude">Claude (Anthropic)</option>
                  <option value="openai">ChatGPT (OpenAI)</option>
                  <option value="gemini">Gemini (Google)</option>
                  <option value="custom">Custom (self-hosted LLM)</option>
                </select>
              </div>
              <div><p className="hint">Reuses the API key and model configured above for the chosen provider — pick a different provider than your primary for a useful second opinion.</p></div>
            </div>
          )}
        </div>

        <div style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
          <label>
            <input type="checkbox" style={{ width: 'auto', marginRight: 6 }}
              checked={values.clause_ai_enabled === 'true'}
              onChange={(e) => setValues({ ...values, clause_ai_enabled: e.target.checked ? 'true' : 'false' })} />
            Use this AI model for the Authoring module
          </label>
          <p className="hint">Powers AI gap analysis, clause-difference summaries and vendor change-risk commentary using the primary provider/model above. Falls back to the built-in deterministic engine when off or when no key is configured.</p>
        </div>

        <div style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
          <label>
            <input type="checkbox" style={{ width: 'auto', marginRight: 6 }}
              checked={values.clause_autolearn !== 'false'}
              onChange={(e) => setValues({ ...values, clause_autolearn: e.target.checked ? 'true' : 'false' })} />
            Auto-feed the clause library on validation
          </label>
          <p className="hint">When a contract is validated, its clauses are segmented and added to the library automatically, so it grows without a manual “Learn” run. Curate the top versions from the Clause Library page.</p>
        </div>

        <div style={{ marginTop: 8 }}><button onClick={saveSettings}>Save provider settings</button></div>

        <InternalEntitiesCard />
      </div>

      </>)}

      {tab === 'signatures' && (<>
      <div className="card">
        <h3>E-signature</h3>
        <p className="hint">Credentials are stored server-side only (the private key, certificate and webhook secret are write-only).</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-provider">Provider</label>
            <select id="settings-provider" value={values.esign_provider} onChange={set('esign_provider')}>
              <option value="mock">Mock (testing — drive status via webhook)</option>
              <option value="docusign">DocuSign (cloud)</option>
              <option value="dsc">Digital Signature Certificate (on this server)</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-environment-base-url">Environment base URL</label>
            <input id="settings-environment-base-url" value={values.docusign_base_url} onChange={set('docusign_base_url')} placeholder="https://demo.docusign.net" />
          </div>
        </div>
        {values.esign_provider === 'dsc' && (
          <>
            <p className="hint" style={{ marginTop: 10 }}>
              Signs contracts here with a Digital Signature Certificate — the form
              recognised under the IT Act 2000, and the only option that works with no
              internet connection.
            </p>
            <div style={{ maxWidth: 420 }}>
              <label htmlFor="settings-how-contracts-are-signed">How contracts are signed</label>
              <select id="settings-how-contracts-are-signed" value={values.dsc_mode} onChange={set('dsc_mode')}>
                <option value="server">With the organisation’s certificate, on this server</option>
                <option value="token">By each signatory, on their own USB token</option>
              </select>
            </div>
            {values.dsc_mode === 'token' ? (
              <p className="hint">
                The signatory downloads the contract, signs it with their own DSC utility,
                and uploads the signed file. It is checked for a valid signature covering
                the whole document before the contract is marked executed.
              </p>
            ) : <SigningCertificate />}
          </>
        )}
        {values.esign_provider === 'docusign' && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div><label htmlFor="settings-oauth-host">OAuth host</label><input id="settings-oauth-host" value={values.docusign_oauth_host} onChange={set('docusign_oauth_host')} placeholder="account-d.docusign.com" /></div>
              <div><label htmlFor="settings-account-id">Account ID</label><input id="settings-account-id" value={values.docusign_account_id} onChange={set('docusign_account_id')} /></div>
              <div><label htmlFor="settings-integration-key-client-id">Integration key (client ID)</label><input id="settings-integration-key-client-id" value={values.docusign_integration_key} onChange={set('docusign_integration_key')} /></div>
              <div><label htmlFor="settings-impersonated-user-id">Impersonated user ID</label><input id="settings-impersonated-user-id" value={values.docusign_user_id} onChange={set('docusign_user_id')} /></div>
            </div>
            <label htmlFor="settings-rsa-private-key-jwt">RSA private key (JWT grant) {values.docusign_private_key ? '(configured — leave masked to keep)' : ''}</label>
            <textarea id="settings-rsa-private-key-jwt" rows={3} value={values.docusign_private_key} onChange={set('docusign_private_key')}
              placeholder="-----BEGIN RSA PRIVATE KEY-----" style={{ fontFamily: 'monospace' }} autoComplete="off" />
            <label htmlFor="settings-connect-webhook-hmac-secret">Connect webhook HMAC secret {values.docusign_webhook_secret ? '(configured — leave masked to keep)' : ''}</label>
            <input id="settings-connect-webhook-hmac-secret" value={values.docusign_webhook_secret} onChange={set('docusign_webhook_secret')} placeholder="shared secret for X-DocuSign-Signature" autoComplete="off" />
            <p className="hint">Point DocuSign Connect at <code>{`${window.location.origin}/api/esign/webhook`}</code> and set the same HMAC secret there.</p>
          </>
        )}
        <div style={{ marginTop: 8 }}><button onClick={saveSettings}>Save e-signature settings</button></div>

        <div style={{ marginTop: 12, borderTop: '1px solid #e6ebf0', paddingTop: 12 }}>
          <h4 style={{ margin: '0 0 6px' }}>Approval gates (global defaults)</h4>
          <p className="hint">Per-department overrides live on each department; these are the org-wide defaults.</p>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="settings-require-legal-sign-off">Require Legal sign-off before signature</label>
              <select id="settings-require-legal-sign-off" value={values.approval_require_legal} onChange={set('approval_require_legal')}>
                <option value="false">No</option><option value="true">Yes</option>
              </select>
            </div>
            <div>
              <label htmlFor="settings-finance-sign-off-above">Finance sign-off above value (0 = never)</label>
              <input id="settings-finance-sign-off-above" type="number" value={values.approval_value_threshold} onChange={set('approval_value_threshold')} />
            </div>
            <div>
              <label htmlFor="settings-require-approval-before-sharing">Require approval before sharing externally</label>
              <select id="settings-require-approval-before-sharing" value={values.require_approval_before_share} onChange={set('require_approval_before_share')}>
                <option value="false">No (only before signature)</option><option value="true">Yes</option>
              </select>
            </div>
          </div>
          <ApprovalWorkflowEditor value={values.approval_policy || ''}
            onChange={(v) => setValues({ ...values, approval_policy: v })} />
          <div style={{ marginTop: 8 }}><button onClick={saveSettings}>Save settings</button></div>
          <div style={{ marginTop: 10 }}>
            <label htmlFor="settings-restricted-authoring-fields-span">Restricted authoring fields <span className="hint">(only Legal/Admin may edit — comma-separated field keys, e.g. contract_value,payment_term)</span></label>
            <input id="settings-restricted-authoring-fields-span" value={values.restricted_authoring_fields || ''} onChange={set('restricted_authoring_fields')} placeholder="e.g. contract_value, iks_signing_authority" />
          </div>
          <div style={{ marginTop: 10 }}>
            <label htmlFor="settings-restricted-contract-register-fields">Restricted contract register fields <span className="hint">(only Legal/Admin may edit on the contract/validation screen — comma-separated, e.g. contract_value,savings_amount)</span></label>
            <input id="settings-restricted-contract-register-fields" value={values.restricted_contract_fields || ''} onChange={set('restricted_contract_fields')} placeholder="e.g. contract_value, savings_amount" />
          </div>
          <div style={{ marginTop: 8 }}><button onClick={saveSettings}>Save approval settings</button></div>
        </div>
      </div>

      </>)}

      {tab === 'notifications' && (<>
      <div className="card">
        <h3>Email (SMTP)</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div><label htmlFor="settings-smtp-host">SMTP host</label><input id="settings-smtp-host" value={values.smtp_host} onChange={set('smtp_host')} /></div>
          <div><label htmlFor="settings-smtp-port">SMTP port</label><input id="settings-smtp-port" value={values.smtp_port} onChange={set('smtp_port')} /></div>
          <div><label htmlFor="settings-from-address">From address</label><input id="settings-from-address" value={values.smtp_from} onChange={set('smtp_from')} /></div>
          <div><label htmlFor="settings-smtp-user">SMTP user</label><input id="settings-smtp-user" value={values.smtp_user} onChange={set('smtp_user')} /></div>
          <div>
            <label htmlFor="settings-smtp-password">SMTP password {values.smtp_password ? '(configured)' : ''}</label>
            <input id="settings-smtp-password" type="password" value={values.smtp_password} onChange={set('smtp_password')} autoComplete="new-password" />
          </div>
          <div>
            <label htmlFor="settings-tls">TLS</label>
            <select id="settings-tls" value={values.smtp_tls} onChange={set('smtp_tls')}>
              <option value="false">Off</option><option value="true">STARTTLS</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-delivery-mode">Delivery mode</label>
            <select id="settings-delivery-mode" value={values.email_dry_run} onChange={set('email_dry_run')}>
              <option value="true">Dry run (log only)</option>
              <option value="false">Send emails</option>
            </select>
          </div>
        </div>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>Save email settings</button>
          <span className="spacer" />
          <input placeholder="test@recipient.com" value={emailTestTo} onChange={(e) => setEmailTestTo(e.target.value)} style={{ minWidth: 220 }} />
          <button className="secondary" disabled={!emailTestTo} onClick={sendTestEmail}>Send test email</button>
        </div>
      </div>

      <div className="card">
        <h3>Outbound event webhooks</h3>
        <p className="hint">
          POST a JSON event to an external system when a contract is validated,
          rejected, renewed or terminated. If a signing secret is set, each
          request carries an <code>X-CMS-Signature</code> (HMAC-SHA256) header so
          the receiver can verify it. URL and secret are stored write-only.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-event-webhooks">Event webhooks</label>
            <select id="settings-event-webhooks" value={values.event_webhook_enabled} onChange={set('event_webhook_enabled')}>
              <option value="false">Disabled</option><option value="true">Enabled</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-webhook-url">Webhook URL {values.event_webhook_url ? '(configured — leave masked to keep)' : ''}</label>
            <input id="settings-webhook-url" type="password" value={values.event_webhook_url} onChange={set('event_webhook_url')}
              placeholder="https://api.example.com/cms-events" autoComplete="new-password" />
          </div>
          <div>
            <label htmlFor="settings-signing-secret-optional">Signing secret (optional) {values.event_webhook_secret ? '(configured)' : ''}</label>
            <input id="settings-signing-secret-optional" type="password" value={values.event_webhook_secret} onChange={set('event_webhook_secret')} autoComplete="new-password" />
          </div>
          <div>
            <label htmlFor="settings-events-comma-separated-blank">Events (comma-separated; blank = all)</label>
            <input id="settings-events-comma-separated-blank" value={values.event_webhook_events} onChange={set('event_webhook_events')}
              placeholder="contract.validated, contract.terminated" />
          </div>
        </div>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>Save webhook settings</button>
          <button className="secondary" onClick={sendEventWebhookTest}>Send test event</button>
        </div>
      </div>

      <div className="card">
        <h3>Chat notifications (Slack / Teams)</h3>
        <p className="hint">
          Paste an incoming-webhook URL to deliver reminders (add the channel to a
          reminder rule) and, optionally, the scheduled digest. URLs are stored
          write-only and never returned to the browser.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 10, alignItems: 'end' }}>
          <div>
            <label htmlFor="settings-slack-webhook-url">Slack webhook URL {values.slack_webhook_url ? '(configured — leave masked to keep)' : ''}</label>
            <input id="settings-slack-webhook-url" type="password" value={values.slack_webhook_url} onChange={set('slack_webhook_url')}
              placeholder="https://hooks.slack.com/services/…" autoComplete="new-password" />
          </div>
          <button className="secondary" onClick={() => sendChatTest('slack')}>Test Slack</button>
          <div>
            <label htmlFor="settings-microsoft-teams-webhook-url">Microsoft Teams webhook URL {values.teams_webhook_url ? '(configured — leave masked to keep)' : ''}</label>
            <input id="settings-microsoft-teams-webhook-url" type="password" value={values.teams_webhook_url} onChange={set('teams_webhook_url')}
              placeholder="https://outlook.office.com/webhook/…" autoComplete="new-password" />
          </div>
          <button className="secondary" onClick={() => sendChatTest('teams')}>Test Teams</button>
        </div>
        <label style={{ marginTop: 10 }} htmlFor="settings-also-post-the-scheduled">Also post the scheduled digest to chat</label>
        <select id="settings-also-post-the-scheduled" value={values.digest_chat_enabled} onChange={set('digest_chat_enabled')}>
          <option value="false">Email only</option>
          <option value="true">Email + chat</option>
        </select>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>Save chat settings</button></div>
      </div>

      <div className="card">
        <h3>Extraction failure alerts</h3>
        <p className="hint">Notify admins by email (and optionally a webhook) when a document fails extraction.</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-failure-alerts">Failure alerts</label>
            <select id="settings-failure-alerts" value={values.failure_alerts_enabled} onChange={set('failure_alerts_enabled')}>
              <option value="true">Enabled</option><option value="false">Disabled</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-alert-recipients-comma-separated">Alert recipients (comma-separated; blank = all admins)</label>
            <input id="settings-alert-recipients-comma-separated" value={values.failure_alert_emails} onChange={set('failure_alert_emails')} placeholder="ops@example.com, lead@example.com" />
          </div>
        </div>
        <label htmlFor="settings-webhook-url-optional-receives">Webhook URL (optional — receives a JSON POST per failure)</label>
        <input id="settings-webhook-url-optional-receives" value={values.failure_alert_webhook} onChange={set('failure_alert_webhook')} placeholder="https://hooks.example.com/cms-failures" />
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>Save alert settings</button></div>
      </div>

      <div className="card">
        <h3>Expiry reminders</h3>
        <p className="hint" style={{ marginTop: 0 }}>
          The daily run that emails contract owners before a contract expires. Which contracts get
          reminders, and how far ahead, is set per rule on the Rules page.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-daily-reminder-run-time">Daily reminder run time (HH:MM, Asia/Kolkata)</label>
            <input id="settings-daily-reminder-run-time" value={values.reminder_run_time} onChange={set('reminder_run_time')} />
          </div>
          <div>
            <label htmlFor="settings-remind-for">Remind for</label>
            <select id="settings-remind-for" value={values.reminders_include_unvalidated}
                    onChange={set('reminders_include_unvalidated')}>
              <option value="false">Validated contracts only</option>
              <option value="true">Validated and not-yet-validated contracts</option>
            </select>
          </div>
        </div>
        <p className="hint">
          {values.reminders_include_unvalidated === 'true'
            ? 'Contracts still awaiting validation will also be reminded about. Their end dates come '
              + 'from automatic extraction and nobody has confirmed them, so those emails carry a notice '
              + 'saying so. Rejected and archived contracts are never reminded about.'
            : 'Only validated contracts are reminded about, so a contract sitting in the validation '
              + 'queue can pass its end date unnoticed. Switch to the second option to cover those too.'}
        </p>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>Save reminder settings</button></div>
      </div>

      <div className="card">
        <h3>Scheduled digest email</h3>
        <p className="hint">
          A recurring summary of what needs attention — contracts awaiting
          validation, contracts expiring within 30 days, and documents that
          failed extraction — emailed to the recipients below (blank = all
          admins). Uses the SMTP settings above.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-digest">Digest</label>
            <select id="settings-digest" value={values.digest_enabled} onChange={set('digest_enabled')}>
              <option value="false">Disabled</option><option value="true">Enabled</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-frequency">Frequency</label>
            <select id="settings-frequency" value={values.digest_frequency} onChange={set('digest_frequency')}>
              <option value="daily">Daily</option><option value="weekly">Weekly</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-day-weekly-only">Day (weekly only)</label>
            <select id="settings-day-weekly-only" value={values.digest_day_of_week} onChange={set('digest_day_of_week')}
              disabled={values.digest_frequency !== 'weekly'}>
              {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
                .map((d, i) => <option key={i} value={i}>{d}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="settings-send-time-hh-mm">Send time (HH:MM, Asia/Kolkata)</label>
            <input id="settings-send-time-hh-mm" value={values.digest_time} onChange={set('digest_time')} placeholder="08:00" />
          </div>
        </div>
        <label htmlFor="settings-recipients-comma-separated-blank">Recipients (comma-separated; blank = all admins)</label>
        <input id="settings-recipients-comma-separated-blank" value={values.digest_recipients} onChange={set('digest_recipients')} placeholder="manager@example.com, ops@example.com" />
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button onClick={saveSettings}>Save digest settings</button>
          <button className="secondary" onClick={sendDigestNow}>Send digest now</button>
        </div>
      </div>

      </>)}

      {tab === 'workflow' && (<>
      <div className="card">
        <h3>Validation &amp; renewals</h3>
        <p className="hint" style={{ marginTop: 0 }}>
          Expiry reminder delivery — when they run and which contracts they cover — is on the{' '}
          <button className="linklike" onClick={() => setTab('notifications')}>Notifications</button> tab.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-low-confidence-highlight-threshold">Low-confidence highlight threshold (0–1)</label>
            <input id="settings-low-confidence-highlight-threshold" value={values.confidence_threshold} onChange={set('confidence_threshold')} />
          </div>
          <div>
            <label htmlFor="settings-rule-mapping-changes-apply">Rule mapping changes apply to</label>
            <select id="settings-rule-mapping-changes-apply" value={values.rule_change_scope} onChange={set('rule_change_scope')}>
              <option value="existing_and_new">Existing and new contracts</option>
              <option value="new_only">New contracts only</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-auto-draft-renewals">Auto-draft renewals</label>
            <select id="settings-auto-draft-renewals" value={values.auto_renewal_enabled} onChange={set('auto_renewal_enabled')}>
              <option value="false">Off</option>
              <option value="true">On</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-this-many-days-before">…this many days before expiry</label>
            <input id="settings-this-many-days-before" type="number" value={values.auto_renewal_lead_days} onChange={set('auto_renewal_lead_days')}
              disabled={values.auto_renewal_enabled !== 'true'} />
          </div>
        </div>
        <p className="hint">When on, the daily job queues a renewal draft for each validated, active contract expiring within the lead window (deduped — no stacking).</p>
        <div style={{ marginTop: 12 }}><button onClick={saveSettings}>Save settings</button></div>
      </div>

      <div className="card">
        <h3>Contract types &amp; tags</h3>
        <label htmlFor="settings-contract-type-vocabulary-comma">Contract-type vocabulary (comma- or newline-separated) — suggested in the type dropdowns</label>
        <textarea id="settings-contract-type-vocabulary-comma" rows={2} value={values.contract_types} onChange={set('contract_types')}
          placeholder="NDA, MSA, SOW, Service Agreement, Purchase Order, Lease" />
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>Save contract types</button></div>

        <h4 style={{ marginTop: 18, marginBottom: 6 }}>Tags</h4>
        <p className="hint">Tags are free-form labels for organizing and filtering contracts. Deleting a tag removes it from all contracts.</p>
        <table className="grid">
          <thead><tr><th>Tag</th><th>Color</th><th>In use</th><th></th></tr></thead>
          <tbody>
            {tags.map((t) => (
              <tr key={t.id}>
                <td><span className="tag-chip" style={t.color ? { borderColor: t.color, color: t.color } : undefined}>{t.name}</span></td>
                <td>{t.color || '—'}</td>
                <td>{t.contract_count}</td>
                <td><button className="danger" onClick={() => deleteTag(t)}>Delete</button></td>
              </tr>
            ))}
            {tags.length === 0 && <tr><td colSpan={4} className="hint">No tags yet.</td></tr>}
          </tbody>
        </table>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <input placeholder="New tag name" value={newTag.name} onChange={(e) => setNewTag({ ...newTag, name: e.target.value })} />
          <input placeholder="Color (optional, e.g. #c0392b)" value={newTag.color} onChange={(e) => setNewTag({ ...newTag, color: e.target.value })} />
          <button disabled={!newTag.name.trim()} onClick={createTag}>Add tag</button>
        </div>
      </div>

      <div className="card">
        <h3>Master data — currencies &amp; business units</h3>
        <p className="hint">These populate the Currency and Business Unit (BU) pickers on the validation and authoring forms.</p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          <div>
            <span className="field-label" id="master-currencies-label">Currencies</span>
            <div role="group" aria-labelledby="master-currencies-label" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '4px 0 8px' }}>
              {masterLists.currencies.map((c) => (
                <span key={c} className="tag-chip">
                  {c}
                  <button className="secondary" title="Remove" style={{ padding: '0 6px', marginLeft: 6 }}
                    onClick={() => saveMasterLists({ ...masterLists, currencies: masterLists.currencies.filter((x) => x !== c) })}>×</button>
                </span>
              ))}
              {masterLists.currencies.length === 0 && <span className="hint">None yet.</span>}
            </div>
            <div className="toolbar" style={{ margin: 0 }}>
              <input placeholder="e.g. JPY" value={newCurrency} onChange={(e) => setNewCurrency(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addCurrency() }} style={{ maxWidth: 120 }} />
              <button className="secondary" onClick={addCurrency}>Add currency</button>
            </div>
          </div>
          <div>
            <span className="field-label" id="master-bus-label">Business units (BU)</span>
            <div role="group" aria-labelledby="master-bus-label" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '4px 0 8px' }}>
              {masterLists.business_units.map((b) => (
                <span key={b} className="tag-chip">
                  {b}
                  <button className="secondary" title="Remove" style={{ padding: '0 6px', marginLeft: 6 }}
                    onClick={() => saveMasterLists({ ...masterLists, business_units: masterLists.business_units.filter((x) => x !== b) })}>×</button>
                </span>
              ))}
              {masterLists.business_units.length === 0 && <span className="hint">None yet.</span>}
            </div>
            <div className="toolbar" style={{ margin: 0 }}>
              <input placeholder="e.g. North America" value={newBU} onChange={(e) => setNewBU(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addBU() }} />
              <button className="secondary" onClick={addBU}>Add business unit</button>
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <h3>Letterheads</h3>
        <LetterheadSettings businessUnits={masterLists.business_units}
          onSaved={setMessage} onError={setError} />
      </div>

      </>)}

      {tab === 'prompts' && (<>
      <div className="card">
        <h3>Claude extraction prompt (versioned)</h3>
        <p className="hint">
          Current versions: {prompts.map((p) => `v${p.version}${p.is_active ? ' (active)' : ''}`).join(', ') || 'none'}.
          Saving creates a new version and activates it. Use {'{document_text}'} as the placeholder.
        </p>
        <textarea rows={12} value={newPrompt} onChange={(e) => setNewPrompt(e.target.value)} style={{ fontFamily: 'monospace' }} />
        <div style={{ marginTop: 10 }}><button onClick={savePromptVersion}>Save as new version</button></div>
      </div>

      <div className="card">
        <h3>Authoring AI prompts (versioned)</h3>
        <p className="hint">Prompts the authoring module uses for clause polishing and difference summaries. Saving creates a new version and activates it; each falls back to a built-in default.</p>
        <AuthoringPromptEditor onSaved={() => setMessage('Prompt version saved')} onError={setError} />
      </div>

      <div className="card">
        <h3>Notification templates</h3>
        <p className="hint">Subjects and bodies for the emails the system sends — expiry reminders, approval requests, vendor decisions and access codes. Each falls back to a built-in default until you customize it.</p>
        <EmailTemplateEditor templates={emailTemplates} onSaved={() => { setMessage('Template saved'); load() }} onError={setError} />
      </div>

      </>)}

      {tab === 'accounts' && (<>
        <div className="pane card">
          <h3>Departments (master list)</h3>
          <table className="grid">
            <thead><tr><th>Name</th><th>Default recipient</th><th>Approval gates</th><th>Actions</th></tr></thead>
            <tbody>
              {departments.map((d) => (
                editDept && editDept.id === d.id ? (
                  <tr key={d.id}>
                    <td>
                      <input value={editDept.name}
                        onChange={(e) => setEditDept({ ...editDept, name: e.target.value })} />
                    </td>
                    <td>
                      <input placeholder="email1@x.com, email2@x.com" value={editDept.default_recipient_email}
                        onChange={(e) => setEditDept({ ...editDept, default_recipient_email: e.target.value })} />
                    </td>
                    <td>
                      <label style={{ margin: 0 }} htmlFor="settings-legal-sign-off">Legal sign-off</label>
                      <select id="settings-legal-sign-off" value={editDept.approval_require_legal}
                        onChange={(e) => setEditDept({ ...editDept, approval_require_legal: e.target.value })}>
                        <option value="">Inherit global</option>
                        <option value="true">Required</option>
                        <option value="false">Not required</option>
                      </select>
                      <label style={{ margin: '6px 0 0' }} htmlFor="settings-finance-threshold-blank-inherit">Finance threshold (blank = inherit, 0 = none)</label>
                      <input id="settings-finance-threshold-blank-inherit" type="number" placeholder="e.g. 1000000" value={editDept.approval_value_threshold}
                        onChange={(e) => setEditDept({ ...editDept, approval_value_threshold: e.target.value })} />
                      <label style={{ margin: '6px 0 0' }} htmlFor="settings-default-signers-one-name">Default signers — one “Name | email | Role” per line</label>
                      <textarea id="settings-default-signers-one-name" rows={2} placeholder={'Jane Doe | jane@iks.com | Signer\nVendor Rep | rep@vendor.com | Signer'}
                        value={editDept.default_signers_text}
                        onChange={(e) => setEditDept({ ...editDept, default_signers_text: e.target.value })} />
                    </td>
                    <td>
                      <div className="toolbar" style={{ margin: 0 }}>
                        <button disabled={!editDept.name} onClick={saveDept}>Save</button>
                        <button className="secondary" onClick={() => setEditDept(null)}>Cancel</button>
                      </div>
                    </td>
                  </tr>
                ) : (
                  <tr key={d.id}>
                    <td>{d.name}</td>
                    <td>{d.default_recipient_email || '—'}</td>
                    <td className="hint">
                      Legal: {d.approval_require_legal == null ? 'inherit' : d.approval_require_legal ? 'required' : 'off'}
                      {' · '}Finance ≥ {d.approval_value_threshold == null ? 'inherit' : (d.approval_value_threshold === 0 ? 'off' : d.approval_value_threshold.toLocaleString('en-IN'))}
                      {d.default_signers && d.default_signers.length > 0 && <> · {d.default_signers.length} default signer(s)</>}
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
                        })}>Edit</button>
                        <button className="danger" onClick={() => deleteDept(d)}>Remove</button>
                      </div>
                    </td>
                  </tr>
                )
              ))}
            </tbody>
          </table>
          <div className="toolbar" style={{ marginTop: 10 }}>
            <input placeholder="Department name" value={newDept.name} onChange={(e) => setNewDept({ ...newDept, name: e.target.value })} />
            <input placeholder="email1@x.com, email2@x.com" value={newDept.default_recipient_email} onChange={(e) => setNewDept({ ...newDept, default_recipient_email: e.target.value })} />
            <button disabled={!newDept.name} onClick={createDept}>Add</button>
          </div>
          <p className="hint">Default recipient email accepts multiple addresses, comma-separated — reminders CC all of them.</p>
        </div>

        <div className="pane card">
          <h3>Users &amp; roles</h3>
          <table className="grid">
            <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Department</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>{u.name}</td>
                  <td>{u.email}</td>
                  <td>
                    <MultiSelect allLabel="Roles" options={ROLE_OPTIONS}
                      value={u.roles && u.roles.length ? u.roles : [u.role]}
                      onChange={(next) => { if (next.length) updateUser(u.id, { roles: next }) }} />
                  </td>
                  <td>
                    {/* A person's department decides which confidential
                        contracts they can read, so it is set here beside the
                        role rather than hidden in a profile screen. */}
                    <select
                      aria-label={`Department for ${u.name || u.email}`}
                      value={u.department_id ?? ''}
                      onChange={(e) => updateUser(u.id, {
                        department_id: e.target.value === '' ? null : Number(e.target.value),
                      })}>
                      <option value="">No department</option>
                      {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                  </td>
                  <td>
                    <span className={`badge ${u.is_active ? 'VALIDATED' : 'REJECTED'}`}>
                      {u.is_active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td>
                    <div className="toolbar" style={{ margin: 0 }}>
                      <button className="secondary" onClick={() => updateUser(u.id, { is_active: !u.is_active })}>
                        {u.is_active ? 'Deactivate' : 'Activate'}
                      </button>
                      <button className="secondary" onClick={() => { setResetFor(u); setResetPw('') }}>Reset password</button>
                      <button className="secondary" title="Clear this person's second factor — for a lost phone"
                        onClick={() => resetMfa(u)}>Reset 2FA</button>
                      <button className="danger" onClick={() => deleteUser(u)}>Remove</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ marginTop: 10 }}>
            <div className="toolbar">
              <input placeholder="Name" value={newUser.name} onChange={(e) => setNewUser({ ...newUser, name: e.target.value })} />
              <input placeholder="Email" value={newUser.email} onChange={(e) => setNewUser({ ...newUser, email: e.target.value })} />
            </div>
            <div className="toolbar">
              <input placeholder="Password (min 8 chars)" type="password" value={newUser.password} onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} />
              <MultiSelect allLabel="Roles" options={ROLE_OPTIONS}
                value={newUser.roles} onChange={(next) => setNewUser({ ...newUser, roles: next })} />
              <select aria-label="Department for the new user" value={newUser.department_id ?? ''}
                onChange={(e) => setNewUser({
                  ...newUser,
                  department_id: e.target.value === '' ? null : Number(e.target.value),
                })}>
                <option value="">No department</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              <button disabled={!newUser.email || newUser.password.length < 8 || newUser.roles.length === 0} onClick={createUser}>Add user</button>
            </div>
          </div>
        </div>

        <div className="pane card">
          <h3>Security policy</h3>
          <p className="hint">
            Who can read classified contracts, and who must sign in with a second factor.
          </p>
          <span className="field-label" id="bypass-roles-label">Roles that can read every contract, whatever its confidentiality</span>
          <div role="group" aria-labelledby="bypass-roles-label">
          <MultiSelect allLabel="Roles" options={ROLE_OPTIONS}
            value={(values.confidentiality_bypass_roles || '').split(',').map((r) => r.trim()).filter(Boolean)}
            onChange={(next) => setValues({ ...values, confidentiality_bypass_roles: next.join(',') })} />
          </div>
          <p className="hint">
            Administrators always can. Legal is included by default — a legal team that
            cannot read the sensitive contracts cannot advise on them.
          </p>
          <span className="field-label" id="mfa-roles-label" style={{ marginTop: 12 }}>Roles that must use two-factor authentication</span>
          <div role="group" aria-labelledby="mfa-roles-label">
          <MultiSelect allLabel="Roles" options={ROLE_OPTIONS}
            value={(values.mfa_required_roles || '').split(',').map((r) => r.trim()).filter(Boolean)}
            onChange={(next) => setValues({ ...values, mfa_required_roles: next.join(',') })} />
          </div>
          <p className="hint">
            People in these roles are prompted to set it up and cannot turn it off again.
            They are not locked out before they enrol, so turning this on is safe.
          </p>
          <div className="toolbar" style={{ marginTop: 10 }}>
            <button onClick={saveSettings}>Save security policy</button>
          </div>
        </div>

        <div className="pane card">
          <h3>Page access by role</h3>
          <p className="hint">
            Tick which roles may see each page in the navigation. SUPER_ADMIN always has
            full access. This controls the menu; each API still enforces its own role checks.
          </p>
          {pageAccess ? (
            <>
              <div style={{ overflowX: 'auto' }}>
                <table className="grid">
                  <thead>
                    <tr>
                      <th>Page</th>
                      {pageAccess.roles.map((r) => <th key={r} style={{ textAlign: 'center' }}>{r}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {pageAccess.pages.map((p) => (
                      <tr key={p.key}>
                        <td>{p.label}</td>
                        {pageAccess.roles.map((r) => (
                          <td key={r} style={{ textAlign: 'center' }}>
                            <input
                              type="checkbox"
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
                <button onClick={savePageAccess}>Save page access</button>
              </div>
            </>
          ) : <p className="hint">Loading…</p>}
        </div>
      </>)}

      <div className="card">
        <h3>Search &amp; retrieval</h3>
        <p className="hint">
          How contract text is turned into a searchable vector. <strong>Concept</strong> maps
          contract wording onto shared legal concepts so paraphrases match — the offline default.
          <strong> Legacy</strong> is character-matching only and cannot match a paraphrase.
          <strong> Neural</strong> uses a real encoder where the host has it installed.
          Changing this makes existing vectors stale — re-index from Repository AI afterwards.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div>
            <label htmlFor="settings-embedding-provider">Embedding provider</label>
            <select id="settings-embedding-provider" value={values.embedding_provider} onChange={set('embedding_provider')}>
              <option value="concept">Concept (recommended, offline)</option>
              <option value="hashing">Legacy character matching</option>
              <option value="sentence_transformers">Neural encoder (requires install)</option>
            </select>
          </div>
          <div>
            <label htmlFor="settings-neural-model-name">Neural model name</label>
            <input id="settings-neural-model-name" value={values.embedding_model || ''} onChange={set('embedding_model')}
              placeholder="all-MiniLM-L6-v2" />
          </div>
          <div>
            <label htmlFor="settings-vector-weight-in-hybrid">Vector weight in hybrid search <span className="hint">(0–1)</span></label>
            <input id="settings-vector-weight-in-hybrid" type="number" step="0.05" min="0" max="1"
              value={values.hybrid_vector_weight || ''} onChange={set('hybrid_vector_weight')} />
          </div>
        </div>
        <div style={{ marginTop: 10 }}><button onClick={saveSettings}>Save retrieval settings</button></div>
      </div>

      <CustomFieldsAdmin />
      <FxRatesAdmin />
      <ApiTokensAdmin />

      {resetFor && (
        <Modal onClose={() => setResetFor(null)} label={`Reset password for ${resetFor.email}`} style={{ maxWidth: 420 }}>
          <h3>Reset password — {resetFor.email}</h3>
          <label htmlFor="settings-new-password-min-8">New password (min 8 characters)</label>
          <input id="settings-new-password-min-8" type="password" value={resetPw} onChange={(e) => setResetPw(e.target.value)} autoComplete="new-password" />
          <div className="toolbar" style={{ marginTop: 12 }}>
            <button disabled={resetPw.length < 8} onClick={submitReset}>Set password</button>
            <button className="secondary" onClick={() => setResetFor(null)}>Cancel</button>
          </div>
        </Modal>
      )}
    </div>
  )
}

function CustomFieldsAdmin() {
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
      <h3>Custom fields <span className="hint">— admin-defined, per contract type</span></h3>
      {error && <div className="error">{error}</div>}
      {fields.length > 0 && (
        <table className="grid">
          <thead><tr><th>Label</th><th>Key</th><th>Type</th><th>Applies to</th><th>Required</th><th>Active</th><th></th></tr></thead>
          <tbody>
            {fields.map((f) => (
              <tr key={f.id}>
                <td>{f.label}</td>
                <td className="hint">{f.key}</td>
                <td>{f.field_type}{f.field_type === 'select' && f.options.length ? ` (${f.options.join(', ')})` : ''}</td>
                <td>{f.applies_to_type || <span className="hint">all types</span>}</td>
                <td>{f.required ? '✓' : ''}</td>
                <td><button className="secondary" onClick={() => toggleActive(f)}>{f.active ? 'Active' : 'Inactive'}</button></td>
                <td><button className="danger" onClick={() => remove(f.id)}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="toolbar" style={{ marginTop: 8, flexWrap: 'wrap' }}>
        <input placeholder="Field label…" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
        <select aria-label="text" value={form.field_type} onChange={(e) => setForm({ ...form, field_type: e.target.value })}>
          <option value="text">text</option><option value="number">number</option>
          <option value="date">date</option><option value="select">select</option><option value="bool">yes/no</option>
        </select>
        {form.field_type === 'select' && (
          <input placeholder="Options, comma-separated" value={form.options} onChange={(e) => setForm({ ...form, options: e.target.value })} style={{ minWidth: 180 }} />
        )}
        <select aria-label="Types filter" value={form.applies_to_type} onChange={(e) => setForm({ ...form, applies_to_type: e.target.value })}>
          <option value="">All types</option>
          {types.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={form.required} onChange={(e) => setForm({ ...form, required: e.target.checked })} /> required
        </label>
        <button disabled={!form.label.trim()} onClick={create}>Add field</button>
      </div>
    </div>
  )
}

function FxRatesAdmin() {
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
      <h3>Currencies &amp; FX rates <span className="hint">— normalize portfolio value (G15)</span></h3>
      {error && <div className="error">{error}</div>}
      <div className="toolbar" style={{ margin: '0 0 10px' }}>
        <label style={{ margin: 0 }} htmlFor="settings-base-currency">Base currency:</label>
        <input id="settings-base-currency" value={base} onChange={(e) => setBase(e.target.value.toUpperCase())} style={{ maxWidth: 100 }} />
        <button className="secondary" onClick={saveBase}>Save base</button>
        <span className="hint">Each rate = how many {base} one unit is worth. The base currency is always 1.</span>
      </div>
      {rates.length > 0 && (
        <table className="grid">
          <thead><tr><th>Currency</th><th>Rate → {base}</th><th>Updated</th><th></th></tr></thead>
          <tbody>
            {rates.map((r) => (
              <tr key={r.currency}>
                <td>{r.currency}</td><td>{r.rate_to_base}</td>
                <td className="hint">{r.updated_at ? new Date(r.updated_at).toLocaleDateString() : '—'}</td>
                <td><button className="danger" onClick={() => remove(r.currency)}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="toolbar" style={{ marginTop: 8 }}>
        <input placeholder="Currency (e.g. USD)" value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })} style={{ maxWidth: 140 }} />
        <input type="number" step="0.0001" placeholder={`Rate → ${base}`} value={form.rate_to_base} onChange={(e) => setForm({ ...form, rate_to_base: e.target.value })} style={{ maxWidth: 140 }} />
        <button disabled={!form.currency.trim() || !form.rate_to_base} onClick={upsert}>Set rate</button>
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
      title: 'Run the directory sync?',
      message: plan
        ? `${plan.create.length} accounts will be created and `
          + `${plan.disable.length} closed. Accounts are closed, never deleted.`
        : 'This will create, update and close accounts to match the directory. '
          + 'Preview it first if you have not already.',
      confirmText: 'Run sync',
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
      <h3>Run the directory sync</h3>
      {error && <div className="error">{error}</div>}
      {!status.configured && (
        <p className="hint">No directory server is configured yet — fill in the panel above first.</p>
      )}
      <div className="toolbar" style={{ margin: '6px 0' }}>
        <button className="secondary" disabled={busy !== null} onClick={test}>
          {busy === 'test' ? 'Checking…' : 'Test connection'}
        </button>
        <button className="secondary" disabled={busy !== null} onClick={preview}>
          {busy === 'plan' ? 'Working out…' : 'Preview changes'}
        </button>
        <button disabled={busy !== null || !status.enabled} onClick={sync}>
          {busy === 'sync' ? 'Running…' : 'Run sync now'}
        </button>
      </div>

      {tested && (
        <div className={tested.ok ? 'success' : 'error'}>{tested.message}</div>
      )}

      {plan && (
        <div style={{ marginTop: 10 }}>
          {plan.blocked && <div className="error">{plan.blocked}</div>}
          <p className="hint">
            The directory returned {plan.directory_count} people; {plan.governed_count} accounts
            here are governed by it.
          </p>
          <PlanList title="Would be created" rows={plan.create}
                    render={(r) => `${r.email} — ${r.name} (${r.role})`} />
          <PlanList title="Would be updated" rows={plan.update}
                    render={(r) => `${r.email} — ${Object.keys(r.changes).join(', ')}`} />
          <PlanList
            title={plan.deprovision === 'disable' ? 'Would be closed' : 'Leavers (reported only)'}
            rows={plan.disable} render={(r) => `${r.email} — ${r.why}`} />
          <PlanList title="Protected from closure" rows={plan.protected}
                    render={(r) => `${r.email} — ${r.reason}`} />
          <PlanList title="In the directory but closed here (left closed)"
                    rows={plan.closed_locally} render={(r) => r.email} />
          <PlanList title="No directory governs these — never closed by a sync"
                    rows={plan.unmanaged} render={(r) => `${r.email} (${r.role})`} />
        </div>
      )}

      {last && (
        <p className="hint" style={{ marginTop: 10 }}>
          Last run {new Date(last.at).toLocaleString()}: {last.ok ? last.message : `did not run — ${last.message}`}
        </p>
      )}
    </div>
  )
}

function PlanList({ title, rows, render }) {
  if (!rows || rows.length === 0) return null
  return (
    <div style={{ marginTop: 8 }}>
      <strong>{title} ({rows.length})</strong>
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
      <h3>Access review</h3>
      <p className="hint">
        Everyone and everything that can reach this system, in one list — people
        and API tokens together, because a token that can write is a way in
        exactly as a dormant administrator account is.
      </p>
      <table className="grid">
        <tbody>
          <tr><th style={{ width: 280 }}>Accounts</th><td>{summary.active_users} open of {summary.users}</td></tr>
          <tr><th>Administrators</th><td>{summary.privileged}</td></tr>
          <tr>
            <th>Unused for {summary.dormant_days} days or never</th>
            <td>{summary.dormant}</td>
          </tr>
          <tr><th>Without a second factor</th><td>{summary.without_second_factor}</td></tr>
          <tr>
            <th>Governed by no directory</th>
            <td>{summary.unmanaged} <span className="hint">— nobody&rsquo;s leaving process will close these</span></td>
          </tr>
          <tr>
            <th>API tokens</th>
            <td>{summary.api_tokens}, of which {summary.writing_tokens} can write</td>
          </tr>
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 8 }}>
        <button onClick={() => api
          .download('/directory/access-review.csv', 'access-review.csv')
          .catch((e) => setError(e.message))}>
          Export the full list (CSV)
        </button>
      </div>
      <p className="hint">The export is recorded in the audit log.</p>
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
        <label key={s.scope} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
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
      const t = await api.post('/api-tokens', {
        name: name.trim(), expires_on: expires || null, scopes: newScopes,
      })
      setNewToken(t.token); setName(''); setExpires(''); setNewScopes([]); load()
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
    setCatalog('The event catalog is available at GET /api/v1/events/catalog using an X-API-Key header.')
  }

  return (
    <div className="card">
      <h3>API tokens <span className="hint">— documented REST API (G17)</span></h3>
      {error && <div className="error">{error}</div>}
      <p className="hint">
        Tokens authenticate the documented API under <code>/api/v1</code> (contracts, obligations, event catalog).
        Send the token in an <code>X-API-Key</code> header. The token is shown once at creation.
      </p>
      <p className="hint">
        Every token can read. A token can only write what you tick below, and a
        token created before scopes existed can read only — adding an endpoint
        never widens a token that is already in use. Writes accept an
        <code> Idempotency-Key</code> header so a caller that retries a timed-out
        request does not create the same record twice.
      </p>
      {newToken && (
        <div className="success" style={{ wordBreak: 'break-all' }}>
          New token (copy it now — it won’t be shown again): <code>{newToken}</code>
          <div><button className="secondary" style={{ marginTop: 6 }} onClick={() => setNewToken(null)}>Dismiss</button></div>
        </div>
      )}
      {tokens.length > 0 && (
        <table className="grid">
          <thead><tr><th>Name</th><th>Prefix</th><th>Can do</th><th>Last used</th><th>Expires</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {tokens.map((t) => (
              <Fragment key={t.id}>
                <tr>
                  <td>{t.name}</td>
                  <td className="hint">{t.prefix}…</td>
                  <td className="hint">
                    {(t.scopes || ['read']).filter((s) => s !== 'read').length === 0
                      ? 'read only'
                      : (t.scopes || []).filter((s) => s !== 'read').join(', ')}
                  </td>
                  <td className="hint">{t.last_used_at ? new Date(t.last_used_at).toLocaleString() : 'never'}</td>
                  <td className="hint">{t.expires_at ? new Date(t.expires_at).toLocaleDateString() : '—'}</td>
                  <td>{t.active ? <span className="badge VALIDATED">active</span> : <span className="badge REJECTED">revoked</span>}</td>
                  <td>
                    <div className="toolbar" style={{ margin: 0 }}>
                      <button className="secondary" onClick={() => {
                        setEditing(editing === t.id ? null : t.id)
                        setDraftScopes((t.scopes || []).filter((s) => s !== 'read'))
                      }}>{editing === t.id ? 'Cancel' : 'Scopes'}</button>
                      {t.active && <button className="secondary" onClick={() => revoke(t.id)}>Revoke</button>}
                      <button className="danger" onClick={() => remove(t.id)}>×</button>
                    </div>
                  </td>
                </tr>
                {editing === t.id && (
                  <tr>
                    <td colSpan={7}>
                      <ScopePicker options={grantable} selected={draftScopes}
                                   onToggle={(s) => setDraftScopes(toggle(draftScopes, s))} />
                      <button style={{ marginTop: 6 }} onClick={() => saveScopes(t.id)}>
                        Save scopes for {t.name}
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
        <input placeholder="Token name (e.g. BI tool)" value={name} onChange={(e) => setName(e.target.value)} />
        <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} title="Optional expiry" />
        <button disabled={!name.trim()} onClick={create}>Create token</button>
        <span className="spacer" />
        <button className="secondary" onClick={showCatalog}>Event catalog</button>
      </div>
      {grantable.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div className="hint">What the new token may write (it can always read):</div>
          <ScopePicker options={grantable} selected={newScopes}
                       onToggle={(s) => setNewScopes(toggle(newScopes, s))} />
        </div>
      )}
      {catalog && (
        <p className="hint" style={{ marginTop: 6 }}>
          {catalog === 'need-token' ? 'Create a token first, then call GET /api/v1/events/catalog with the X-API-Key header.' : catalog}
        </p>
      )}
    </div>
  )
}

function StatusBadge({ on, onText, offText }) {
  return <span className={`badge ${on ? 'VALIDATED' : 'REJECTED'}`}>{on ? onText : offText}</span>
}

function AuthoringPromptEditor({ onSaved, onError }) {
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
    return (
      <p className="hint">
        Couldn't load the prompt list. Reload the page; if it stays blank the backend may be an
        older build without <code>/api/settings/prompt-catalog</code> — redeploy the backend.
      </p>
    )
  }
  return (
    <div>
      <div className="toolbar" style={{ margin: '0 0 8px' }}>
        <label style={{ margin: 0 }} htmlFor="settings-prompt">Prompt</label>
        <select id="settings-prompt" value={name} onChange={(e) => { setName(e.target.value); setContent('') }}>
          {catalog.map((c) => <option key={c.name} value={c.name}>{c.label}{c.customized ? ' — customized' : ''}</option>)}
        </select>
      </div>
      {current?.description && <p className="hint">{current.description}</p>}
      {placeholders.length > 0 && <p className="hint">Placeholders: {placeholders.map((p) => `{${p}}`).join(' ')}</p>}
      <textarea rows={8} value={shown} onChange={(e) => setContent(e.target.value)} style={{ fontFamily: 'monospace' }} />
      <div className="toolbar" style={{ marginTop: 10 }}>
        <button onClick={() => save(shown)} disabled={!dirty}>Save as new version</button>
        <button className="secondary" onClick={() => current && setContent(current.default || '')}>Load default</button>
        {current?.customized && <span className="badge">customized</span>}
      </div>
    </div>
  )
}

function EmailTemplateEditor({ templates, onSaved, onError }) {
  const [name, setName] = useState('expiry_reminder')
  const current = templates.find((t) => t.name === name) || templates[0]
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
    if (!await confirmDialog('Reset this template to its built-in default?')) return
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
        <label style={{ margin: 0 }} htmlFor="settings-template">Template</label>
        <select id="settings-template" value={name} onChange={(e) => setName(e.target.value)}>
          {templates.map((t) => (
            <option key={t.name} value={t.name}>{t.label || t.name}{t.customized ? ' — customized' : ''}</option>
          ))}
        </select>
      </div>
      {current?.description && <p className="hint">{current.description}</p>}
      {placeholders.length > 0 && (
        <p className="hint">Placeholders: {placeholders.map((p) => `{${p}}`).join(' ')}</p>
      )}
      <label htmlFor="settings-subject">Subject</label>
      <input id="settings-subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
      <label htmlFor="settings-body-html">Body (HTML)</label>
      <textarea id="settings-body-html" rows={8} value={body} onChange={(e) => setBody(e.target.value)} style={{ fontFamily: 'monospace' }} />
      <div className="toolbar" style={{ marginTop: 10 }}>
        <button onClick={save} disabled={!dirty}>Save template</button>
        <button className="secondary" onClick={resetToDefaultLocal}>Load default text</button>
        {current?.customized && <button className="danger" onClick={reset}>Reset to default</button>}
        {current?.customized && <span className="badge">customized</span>}
      </div>
    </div>
  )
}
