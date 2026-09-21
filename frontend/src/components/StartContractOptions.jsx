import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import Modal from './Modal'
import { useT } from '../i18n'

// The four ways to start a contract, in one place.
//
// They lived only on the New contract page, so every other button that creates a
// contract quietly picked one for you: Renew always duplicated, Convert always
// took a template matching the type, and + New contract went to the manual
// register form. The author was never asked. This component is that question,
// wherever it needs to be asked, pre-seeded with whatever the caller knows.
//
// `onCreated(draft)` fires once a draft exists. `context` may carry:
//   sourceContract  { sr_no, vendor_name }  — pre-selects "duplicate"
//   linkAs          'renewal' | 'amendment' — how to link that duplicate
//   contractType    string                  — pre-fills the type
//   create          async ({origin, ...}) => draft   — override the call, so a
//                                                     request can convert itself
//   importDraft     async (file) => draft   — override the upload
export default function StartContractOptions({ context = {}, onCreated, onError, compact = false }) {
  const t = useT()
  const [types, setTypes] = useState([])
  const [templates, setTemplates] = useState([])
  const [scratchType, setScratchType] = useState(context.contractType || 'MSA')
  const [q, setQ] = useState('')
  const [results, setResults] = useState([])
  const [picked, setPicked] = useState(context.sourceContract || null)
  const [linkAs, setLinkAs] = useState(context.linkAs || '')
  const [importType, setImportType] = useState(context.contractType || '')
  const [importThirdParty, setImportThirdParty] = useState(false)
  const [importing, setImporting] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.get('/contracts/types').then((r) => setTypes(r.types)).catch(() => {})
    api.get('/authoring/templates').then(setTemplates).catch(() => {})
  }, [])

  useEffect(() => {
    if (!q) { setResults([]); return }
    const timer = setTimeout(() => {
      api.get(`/contracts?q=${encodeURIComponent(q)}&limit=10`).then((r) => setResults(r.items)).catch(() => {})
    }, 250)
    return () => clearTimeout(timer)
  }, [q])

  async function create(body) {
    setBusy(true)
    try {
      const draft = context.create
        ? await context.create(body)
        : await api.post('/authoring/drafts', body)
      onCreated(draft)
    } catch (e) { onError?.(e.message) }
    finally { setBusy(false) }
  }

  async function importDoc(input) {
    const file = input.files[0]
    if (!file) return
    setImporting(true)
    try {
      let draft
      if (context.importDraft) {
        draft = await context.importDraft(file, { contractType: importType, thirdParty: importThirdParty })
      } else {
        const fd = new FormData()
        fd.append('file', file)
        const p = new URLSearchParams()
        if (importType) p.set('contract_type', importType)
        if (importThirdParty) p.set('third_party', 'true')
        draft = await api.post(`/authoring/drafts/import${p.toString() ? `?${p}` : ''}`, fd)
      }
      onCreated(draft)
    } catch (e) { onError?.(e.message); setImporting(false) }
    finally { input.value = '' }
  }

  const typeList = ['MSA', 'SOW', 'NDA', 'Service Agreement', 'Purchase Agreement', 'Amendment', 'Renewal', ...types]
    .filter((v, i, a) => a.indexOf(v) === i)

  return (
    <div className={compact ? '' : 'split-wrap'}>
      {/* Contract types are the register's own values, not labels. */}
      <datalist id="start-types">{typeList.map((kind) => <option key={kind} value={kind} />)}</datalist>

      <div className="split">
        <div className="pane card">
          <h3>① {t('start.fromScratch')}</h3>
          <p className="hint">{t('start.fromScratchHint')}</p>
          <label htmlFor="startcontractoptions-contract-type">{t('start.contractType')}</label>
          <input id="startcontractoptions-contract-type" list="start-types" value={scratchType} onChange={(e) => setScratchType(e.target.value)}
            placeholder={t('start.typePlaceholder')} />
          <div style={{ marginTop: 10 }}>
            <button disabled={busy} onClick={() => create({ origin: 'scratch', contract_type: scratchType })}>
              {t('start.startBlank')}
            </button>
          </div>
        </div>

        <div className="pane card">
          <h3>③ {t('start.fromTemplate')}</h3>
          <p className="hint">
            {t('start.fromTemplateHint')}{' '}
            <Link to="/authoring/templates">{t('start.manageTemplates')}</Link>
          </p>
          {templates.length === 0 && <p className="hint">{t('start.noTemplates')}</p>}
          <table className="grid">
            <tbody>
              {templates.map((tpl) => (
                <tr key={tpl.id}>
                  <td>{tpl.name} <span className="hint">{t('templates.version', { n: tpl.version })}{tpl.contract_type ? ` · ${tpl.contract_type}` : ''}</span></td>
                  <td style={{ width: 90 }}>
                    <button className="secondary" disabled={busy}
                      onClick={() => create({ origin: 'template', template_id: tpl.id })}>{t('start.use')}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h3>② {t('start.duplicate')}</h3>
        <p className="hint">{t('start.duplicateHint')}</p>
        {picked ? (
          <div className="card" style={{ background: 'var(--derived-bg)' }}>
            <strong>#{picked.sr_no} — {picked.vendor_name || picked.signing_entity || t('start.contractFallback')}</strong>
            {' '}<button className="linklike" onClick={() => setPicked(null)}>{t('start.change')}</button>
            <div className="toolbar" style={{ marginTop: 8 }}>
              <label style={{ margin: 0 }} htmlFor="startcontractoptions-link-as">{t('start.linkAs')}</label>
              <select id="startcontractoptions-link-as" value={linkAs} onChange={(e) => setLinkAs(e.target.value)}>
                <option value="">{t('start.standalone')}</option>
                <option value="renewal">{t('start.linkRenewal')}</option>
                <option value="amendment">{t('start.linkAmendment')}</option>
              </select>
              <button disabled={busy}
                onClick={() => create({ origin: 'duplicate', source_contract_id: picked.sr_no, link_as: linkAs || null })}>
                {t('start.duplicateInto')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <input placeholder={t('contracts.searchPlaceholder')} aria-label={t('contracts.searchPlaceholder')}
                   value={q} onChange={(e) => setQ(e.target.value)} />
            {results.length > 0 && (
              <table className="grid" style={{ marginTop: 8 }}>
                <thead><tr><th>#</th><th>{t('start.colCounterparty')}</th><th>{t('start.colService')}</th>
                  <th>{t('start.colType')}</th><th /></tr></thead>
                <tbody>
                  {results.map((c) => (
                    <tr key={c.sr_no}>
                      <td>{c.sr_no}</td><td>{c.vendor_name}</td><td>{c.contract_service}</td><td>{c.contract_type || '—'}</td>
                      <td><button className="secondary" onClick={() => setPicked(c)}>{t('start.select')}</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>

      <div className="card">
        <h3>④ {t('start.importDoc')}</h3>
        <p className="hint">{t('start.importHint')}</p>
        <div className="toolbar" style={{ margin: 0, flexWrap: 'wrap' }}>
          <label style={{ margin: 0 }} htmlFor="startcontractoptions-contract-type-optional">{t('start.contractTypeOptional')}</label>
          <input id="startcontractoptions-contract-type-optional" list="start-types" value={importType} onChange={(e) => setImportType(e.target.value)}
            placeholder={t('start.typePlaceholder')} style={{ maxWidth: 200 }} />
          <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
            <input type="checkbox" style={{ width: 'auto' }} checked={importThirdParty}
              onChange={(e) => setImportThirdParty(e.target.checked)} /> {t('start.counterpartyPaper')}
          </label>
          <label className="btn" style={{ cursor: importing ? 'wait' : 'pointer', margin: 0 }}>
            {importing ? t('start.importing') : `⬆ ${t('start.chooseFile')}`}
            <input type="file" accept=".pdf,.docx" style={{ display: 'none' }} disabled={importing}
              onChange={(e) => importDoc(e.target)} />
          </label>
        </div>
      </div>
    </div>
  )
}

// The same four options in a dialog, for the buttons that used to decide for you.
export function StartContractModal({ title, context, onClose, onCreated }) {
  const t = useT()
  const [error, setError] = useState(null)
  const heading = title || t('start.title')
  return (
    <Modal onClose={onClose} role="dialog" label={heading} style={{ maxWidth: 900, maxHeight: '88vh', overflow: 'auto' }}>
        <div className="toolbar" style={{ marginTop: 0 }}>
          <h3 style={{ margin: 0 }}>{heading}</h3>
          <span className="spacer" />
          <button className="secondary" onClick={onClose}>{t('action.close')}</button>
        </div>
        {error && <div className="error">{error}</div>}
        <StartContractOptions context={context} compact onError={setError} onCreated={onCreated} />
    </Modal>
  )
}
