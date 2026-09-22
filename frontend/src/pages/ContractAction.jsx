import { useCallback, useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { confirmDialog } from '../confirm'
import LocaleSwitcher from '../components/LocaleSwitcher'
import { useI18n } from '../i18n'

// Public, token-only page reached from an expiry-reminder email. No auth/OTP —
// uses raw fetch (the api helper would redirect to /login on 401).
// The fallbacks are what shows when the server sent no detail at all. The
// detail itself, when there is one, is the server's own English — see
// docs/LOCALISATION.md.
async function cget(token, fallback) {
  const r = await fetch(`/api/contract-action/${token}`)
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || fallback)
  return r.json()
}
async function cpost(token, path, body, fallback) {
  const r = await fetch(`/api/contract-action/${token}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || fallback)
  return r.json()
}

function Row({ label, value }) {
  return (
    <div style={{ display: 'flex', gap: 8 }}>
      <span className="field-label" style={{ width: 160, color: '#5a6b7b' }}>{label}</span>
      {/* The contract's own particulars. */}
      <div><b data-i18n="data">{value ?? '—'}</b></div>
    </div>
  )
}

export default function ContractAction() {
  const { t, fmt } = useI18n()
  const { token } = useParams()
  const [state, setState] = useState('loading')   // loading | ready | done | error
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [mode, setMode] = useState(null)          // null | 'renew'
  const [message, setMessage] = useState(null)
  const [form, setForm] = useState(null)

  const load = useCallback(() => {
    cget(token, t('ca.linkError')).then((d) => {
      setData(d)
      const rd = d.renewal_defaults || {}
      setForm({
        signing_entity: rd.signing_entity || '',
        contract_type: rd.contract_type || '',
        contract_service: rd.contract_service || '',
        start_date: rd.start_date || '',
        end_date: rd.end_date || '',
        phi_shared: rd.phi_shared ? 'yes' : 'no',
      })
      setState('ready')
    }).catch((e) => { setError(e.message); setState('error') })
  }, [token, t])
  useEffect(load, [load])

  async function terminate() {
    if (!await confirmDialog(t('ca.confirmTerminate'))) return
    try {
      const r = await cpost(token, '/terminate', null, t('ca.requestFailed'))
      setMessage(r.message); setState('done')
    } catch (e) { setError(e.message) }
  }
  async function submitRenew() {
    try {
      const r = await cpost(token, '/renew', {
        signing_entity: form.signing_entity || null,
        contract_type: form.contract_type || null,
        contract_service: form.contract_service || null,
        start_date: form.start_date || null,
        end_date: form.end_date || null,
        phi_shared: form.phi_shared === 'yes',
      }, t('ca.requestFailed'))
      setMessage(r.message); setState('done')
    } catch (e) { setError(e.message) }
  }

  if (state === 'loading') return <div className="login-wrap"><p>{t('common.loading')}</p></div>
  if (state === 'error') {
    return (
      <div className="login-wrap"><div className="login-card">
        <h2>{t('ca.linkUnavailable')}</h2>
        <div className="error">{error}</div>
      </div></div>
    )
  }
  if (state === 'done') return (
    <div className="login-wrap"><div className="login-card">
      <h2>{t('ca.thankYou')}</h2>
      {/* The server composes this confirmation. */}
      <div className="success" data-i18n="data">{message}</div>
    </div></div>
  )

  const c = data.contract
  const opts = data.options || {}
  return (
    <div style={{ maxWidth: 760, margin: '0 auto', padding: '24px 20px' }}>
      <div className="toolbar" style={{ margin: 0 }}>
        <h2 style={{ marginBottom: 4 }}>{t('ca.title')}</h2>
        <span className="spacer" />
        {/* A counterparty reaching this from an email has not signed in, so
            there is no sidebar switcher for them to reach for. */}
        <LocaleSwitcher id="contract-action-locale" />
      </div>
      <p className="hint">{t('ca.subtitle', { srNo: c.sr_no })}</p>
      {error && <div className="error">{error}</div>}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>{t('ca.currentContract')}</h3>
        <Row label={t('ca.counterparty')} value={c.vendor} />
        <Row label={t('ca.signingEntity')} value={c.signing_entity} />
        <Row label={t('ca.department')} value={c.department} />
        <Row label={t('ca.service')} value={c.contract_service} />
        <Row label={t('ca.type')} value={c.contract_type} />
        <Row label={t('ca.term')} value={`${fmt.date(c.start_date)} → ${fmt.date(c.end_date)}`} />
        <Row label={t('ca.value')}
             value={c.contract_value != null ? fmt.currency(c.contract_value, c.currency || 'INR') : null} />
      </div>

      {mode !== 'renew' && (
        <div className="toolbar">
          <button onClick={() => setMode('renew')}>{t('ca.renew')}</button>
          <button className="danger" onClick={terminate}>{t('ca.terminate')}</button>
        </div>
      )}

      {mode === 'renew' && form && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>{t('ca.renewalDetails')}</h3>
          <p className="hint">{t('ca.renewalHint')}</p>

          <label htmlFor="contractaction-entity-name">{t('ca.entityName')}</label>
          <select id="contractaction-entity-name" value={form.signing_entity} onChange={(e) => setForm({ ...form, signing_entity: e.target.value })}>
            {!(opts.signing_entities || []).includes(form.signing_entity) && form.signing_entity &&
              <option value={form.signing_entity}>{form.signing_entity}</option>}
            {(opts.signing_entities || []).map((s) => <option key={s} value={s}>{s}</option>)}
          </select>

          <label htmlFor="contractaction-document-type">{t('ca.documentType')}</label>
          {/* The types are the register's own vocabulary, set by an
              administrator, so they are shown as they were entered. */}
          <select id="contractaction-document-type" value={form.contract_type} onChange={(e) => setForm({ ...form, contract_type: e.target.value })}>
            {!(opts.contract_types || []).includes(form.contract_type) && form.contract_type &&
              <option value={form.contract_type}>{form.contract_type}</option>}
            {(opts.contract_types || []).map((kind) => <option key={kind} value={kind}>{kind}</option>)}
          </select>

          <label htmlFor="contractaction-service-type">{t('ca.serviceType')}</label>
          <input id="contractaction-service-type" value={form.contract_service} onChange={(e) => setForm({ ...form, contract_service: e.target.value })} />

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="contractaction-start-date-renewal">{t('ca.startDate')}</label>
              <input id="contractaction-start-date-renewal" type="date" value={form.start_date} onChange={(e) => setForm({ ...form, start_date: e.target.value })} />
            </div>
            <div>
              <label htmlFor="contractaction-end-date">{t('ca.endDate')}</label>
              <input id="contractaction-end-date" type="date" value={form.end_date} onChange={(e) => setForm({ ...form, end_date: e.target.value })} />
            </div>
          </div>

          <label htmlFor="contractaction-any-phi-shared">{t('ca.phiShared')}</label>
          <select id="contractaction-any-phi-shared" value={form.phi_shared} onChange={(e) => setForm({ ...form, phi_shared: e.target.value })}>
            <option value="no">{t('common.no')}</option>
            <option value="yes">{t('common.yes')}</option>
          </select>

          <div className="toolbar" style={{ marginTop: 14 }}>
            <button onClick={submitRenew}>{t('ca.submit')}</button>
            <button className="secondary" onClick={() => setMode(null)}>{t('ca.back')}</button>
          </div>
        </div>
      )}
    </div>
  )
}
