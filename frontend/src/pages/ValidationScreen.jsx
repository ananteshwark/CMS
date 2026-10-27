import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { confirmDialog } from '../confirm'
import { useT } from '../i18n'
import ContractForm, { useMandatoryFields } from '../components/ContractForm'
import Modal from '../components/Modal'

const FORM_FIELDS = [
  'signing_entity', 'vendor_id', 'vendor_address', 'start_date', 'end_date',
  'contract_tenure', 'department_id', 'po_number', 'contract_value', 'savings_amount', 'currency',
  'iks_signing_authority', 'vendor_signing_authority', 'contract_service', 'service_summary',
  'payment_term', 'notice_period', 'line_items', 'contract_type', 'location', 'phi_shared',
  'custom_fields',
]

// Every field either form has a name for. Kept next to the lists it draws on
// so a field added above without a catalogue entry is visible here.
const KNOWN_FIELDS = new Set([
  'signing_entity', 'vendor_name_raw', 'vendor_name', 'vendor_address', 'start_date', 'end_date',
  'contract_tenure', 'department_id', 'department_name', 'po_number', 'contract_type',
  'contract_value', 'savings_amount', 'currency', 'iks_signing_authority',
  'vendor_signing_authority', 'contract_service', 'location', 'service_summary',
  'payment_term', 'notice_period', 'line_items', 'phi_shared',
])

const COMPARE_FIELDS = [
  'vendor_name', 'signing_entity', 'po_number', 'contract_service',
  'start_date', 'end_date', 'contract_value', 'department_name',
]

export default function ValidationScreen() {
  const t = useT()
  const { srNo } = useParams()
  const navigate = useNavigate()
  const [contract, setContract] = useState(null)
  const [form, setForm] = useState({})
  const [departments, setDepartments] = useState([])
  const [types, setTypes] = useState([])
  const [signingEntities, setSigningEntities] = useState([])
  const [currencies, setCurrencies] = useState([])
  const [businessUnits, setBusinessUnits] = useState([])
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [duplicates, setDuplicates] = useState(null)
  const [rejecting, setRejecting] = useState(false)
  const [rejectReason, setRejectReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [doc, setDoc] = useState(null)  // { url, contentType } — fetched with auth
  const [suggest, setSuggest] = useState(null)   // { history_count, suggestions: [...] }
  const [applied, setApplied] = useState([])      // field names applied this session
  // The source file this extraction came from, or null when there is none to
  // re-run (a manually entered contract). Carries `secondary_enabled`, so the
  // second-model button is only drawn when there is a second model.
  const [source, setSource] = useState(null)
  // The document's text, for a format the browser will not render. Fetched
  // only when it is needed, because it runs to 200 KB.
  const [docText, setDocText] = useState(null)
  // Set while a re-extraction is in flight, so the screen can say it is waiting
  // rather than looking like nothing happened.
  const [reExtracting, setReExtracting] = useState(false)
  const mandatory = useMandatoryFields()
  const { canValidate } = useAuth()
  // Cancels the in-flight poll if the page is left before extraction finishes.
  const pollRef = useRef(null)
  useEffect(() => () => { if (pollRef.current) clearTimeout(pollRef.current) }, [])

  // A suggestion names the register field it is about and carries the server's
  // English label beside it. The field name is the key both this table and the
  // form translate, so the two cannot end up calling one column two things;
  // a field only the server knows about keeps the label it sent.
  const fieldLabel = (s) => (KNOWN_FIELDS.has(s.field) ? t(`field.${s.field}`) : s.label)

  // The document endpoint requires auth, which an <iframe src> can't send, so
  // fetch it as an authenticated blob and preview the object URL instead.
  //
  // Both of these carry the number they were fetched for rather than being
  // cleared when it changes. Clearing would be a synchronous setState inside an
  // effect, and tagging says the same thing without one: anything stamped with
  // another number is simply not this contract's.
  useEffect(() => {
    let objUrl = null
    api.blobUrl(`/contracts/${srNo}/file`)
      .then(({ url, contentType }) => { objUrl = url; setDoc({ url, contentType, srNo }) })
      .catch(() => setDoc({ srNo, failed: true }))
    return () => { if (objUrl) URL.revokeObjectURL(objUrl) }
  }, [srNo])

  const settledDoc = doc && doc.srNo === srNo ? doc : null
  const docFor = settledDoc && !settledDoc.failed ? settledDoc : null
  const textFor = docText && docText.srNo === srNo ? docText : null

  // A browser renders a PDF and an image and nothing else — not a Word file,
  // which is most of what arrives on this screen after PDFs. For those, fetch
  // the text so the pane has something to read instead of an apology.
  //
  // Also fetched when the file itself could not be served. A document can go
  // missing from disk while the text read at filing is still in the register,
  // and that text is then the only account of the contract anybody has; a
  // screen that showed nothing in that case would be hiding the one thing left.
  useEffect(() => {
    if (!settledDoc) return
    const renderable = !settledDoc.failed
      && (settledDoc.contentType.startsWith('image/') || settledDoc.contentType.includes('pdf'))
    if (renderable) return
    let live = true
    api.get(`/contracts/${srNo}/text`)
      .then((r) => { if (live) setDocText({ ...r, srNo }) })
      .catch(() => { if (live) setDocText({ text: '', readable: false, srNo }) })
    return () => { live = false }
  }, [srNo, settledDoc])

  useEffect(() => {
    api.get('/departments').then(setDepartments).catch(() => {})
    api.get('/contracts/types').then((r) => setTypes(r.types)).catch(() => {})
    api.get('/internal-entities').then((r) => setSigningEntities((r || []).map((e) => e.name))).catch(() => {})
    api.get('/settings/master-lists').then((r) => {
      setCurrencies(r.currencies || [])
      setBusinessUnits(r.business_units || [])
    }).catch(() => {})
    api.get(`/contracts/${srNo}`).then((c) => {
      setContract(c)
      const f = {}
      FORM_FIELDS.forEach((k) => { f[k] = c[k] })
      setForm(f)
      // A different contract means different suggestions; carrying the applied
      // set across would tick fields on this one that nobody applied here.
      setApplied([])
      if (c.ingestion_file_id) {
        api.get(`/ingestion/${c.ingestion_file_id}`).then(setSource).catch(() => setSource(null))
      }
    }).catch((e) => setError(e.message))
    api.get(`/contracts/${srNo}/field-suggestions`).then(setSuggest).catch(() => {})
  }, [srNo])

  // Apply a learned suggestion into the editable form (the validator still saves).
  function applySuggestion(s) {
    setForm((f) => ({ ...f, [s.field]: s.suggested }))
    setApplied((a) => (a.includes(s.field) ? a : [...a, s.field]))
  }
  function applyAllSuggestions() {
    const pending = (suggest?.suggestions || []).filter((s) => !applied.includes(s.field))
    if (pending.length === 0) return
    setForm((f) => { const n = { ...f }; pending.forEach((s) => { n[s.field] = s.suggested }); return n })
    setApplied((a) => [...new Set([...a, ...pending.map((s) => s.field)])])
  }

  function applyAllDocSuggestions() {
    const pending = (suggest?.document_suggestions || []).filter((s) => !applied.includes(s.field))
    if (pending.length === 0) return
    setForm((f) => { const n = { ...f }; pending.forEach((s) => { n[s.field] = s.suggested }); return n })
    setApplied((a) => [...new Set([...a, ...pending.map((s) => s.field)])])
  }

  async function save(validate, force = false) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      if (validate) {
        const res = await api.post(`/contracts/${srNo}/validate`, { ...form, force })
        if (res.status === 'DUPLICATES_FOUND') {
          setContract(res.contract)
          setDuplicates(res.duplicates)
        } else {
          setMessage(t('validate.validated'))
          setDuplicates(null)
          setTimeout(() => navigate('/validation'), 900)
        }
      } else {
        const c = await api.put(`/contracts/${srNo}`, form)
        setContract(c)
        setMessage(t('validate.draftSaved'))
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function reject() {
    setBusy(true)
    try {
      await api.post(`/contracts/${srNo}/reject`, { reason: rejectReason })
      navigate('/validation')
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }

  /** Send the source document back through extraction and stay with it.
   *
   * There is nothing to refresh in place. The server supersedes the pending
   * contract — soft-deletes it — and the worker files the fresh result as a
   * *new* record with a new number, so this URL is a 404 the moment the button
   * is pressed. Reloading it would show the error; that is why this used to
   * leave for the queue.
   *
   * Leaving was the wrong answer to a real constraint. The number changing is
   * an implementation detail of how re-extraction works, and it should not cost
   * the reader their place: they are part-way through checking a document and
   * want to see it read again, not to go and find it in a list. So the ingestion
   * record is polled until the worker files the new contract, and then this same
   * screen opens on it — same document, fresh fields. The effects here key on
   * `srNo`, so navigating to the new number re-runs them and everything on the
   * page reloads.
   */
  async function reExtract(secondary = false) {
    const ok = await confirmDialog(
      t(secondary ? 'validate.reExtractSecondaryConfirm' : 'validate.reExtractConfirm',
        { sr: contract.sr_no }),
      { title: t('validate.reExtract'), confirmLabel: t('validate.reExtract') })
    if (!ok) return
    const ingestionId = contract.ingestion_file_id
    setBusy(true)
    setReExtracting(true)
    setError(null)
    setMessage(t('validate.reExtractRunning'))
    try {
      await api.post(`/ingestion/${ingestionId}/retry${secondary ? '?secondary=true' : ''}`)
    } catch (e) {
      setError(e.message)
      setBusy(false)
      setReExtracting(false)
      setMessage(null)
      return
    }
    waitForNewExtraction(ingestionId)
  }

  /** Poll the ingestion record until the worker has filed a result.
   *
   * Capped rather than open-ended. An air-gapped box running a local model can
   * take minutes, and the honest failure is "still running, here is where to
   * look" — not a spinner that never stops, and not a claim that it failed when
   * it has not.
   */
  function waitForNewExtraction(ingestionId) {
    const deadline = Date.now() + 5 * 60 * 1000
    const tick = async () => {
      let row
      try {
        row = await api.get(`/ingestion/${ingestionId}`)
      } catch {
        // A single failed poll is not a failed extraction; keep waiting.
        pollRef.current = setTimeout(tick, 2000)
        return
      }
      if (row.contract_id) {
        setMessage(t('validate.reExtractDone'))
        setReExtracting(false)
        setBusy(false)
        navigate(`/validation/${row.contract_id}`)
        return
      }
      if (row.status === 'FAILED' || row.status === 'ARCHIVED') {
        // Terminal, and there is no new record to move to. Say what happened
        // and leave the reader where they are.
        setMessage(null)
        setReExtracting(false)
        setBusy(false)
        setError(row.status === 'FAILED'
          ? t('validate.reExtractFailed', { error: row.error || t('validate.reExtractNoDetail') })
          : t('validate.reExtractArchived'))
        return
      }
      if (Date.now() > deadline) {
        setMessage(t('validate.reExtractStillRunning'))
        setReExtracting(false)
        setBusy(false)
        return
      }
      pollRef.current = setTimeout(tick, 2000)
    }
    pollRef.current = setTimeout(tick, 1500)
  }

  if (error && !contract) return <div className="error">{error}</div>
  if (!contract) return <p>{t('common.loading')}</p>

  return (
    <div>
      <h2>{t('validate.title', { sr: contract.sr_no })} <span className="hint">
        {t('validate.completeness', { pct: contract.completeness })}</span></h2>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}
      <div className="split">
        <div className="pane">
          {docFor && docFor.contentType.startsWith('image/') ? (
            <img className="doc-preview" alt={t('validate.documentAlt')} src={docFor.url} style={{ objectFit: 'contain', background: '#f4f6f8' }} />
          ) : docFor && docFor.contentType.includes('pdf') ? (
            <iframe className="doc-preview" title={t('validate.documentAlt')} src={docFor.url} />
          ) : settledDoc ? (
            // Not a PDF and not an image, so the browser will not render it —
            // a Word file, most often. Show the document's text, which is what
            // the extraction read: where it disagrees with the form, that
            // disagreement is the thing this screen exists to catch. The
            // original is a download, not an iframe: an iframe here is
            // same-origin, so an unexpected type would execute in this origin.
            <div className="doc-preview" style={{ overflow: 'auto', padding: 10 }}>
              <div className="toolbar" style={{ marginTop: 0 }}>
                <strong>{t('validate.textView')}</strong>
                <span className="spacer" />
                {/* Nothing to download when the file could not be served. */}
                {!settledDoc.failed && (
                  <button type="button" className="secondary" style={{ padding: '2px 8px' }}
                    onClick={() => api.download(`/contracts/${srNo}/file`,
                      textFor?.filename || t('validate.documentFallbackName'))}>
                    {t('validate.downloadOriginal')}
                  </button>
                )}
              </div>
              {/* No banner for the missing file here: when text survived it,
                  the line below already says so, and when it did not, the empty
                  state does. Saying "nothing to show" above text that is being
                  shown is the kind of contradiction a reader stops trusting. */}
              {!textFor && <p className="hint">{t('validate.loadingText')}</p>}
              {textFor && (textFor.text || '').trim() ? (
                <>
                  <p className="hint" style={{ marginTop: 0 }}>
                    {t(settledDoc.failed ? 'validate.textWithoutFile'
                      : textFor.source === 'live' ? 'validate.textReadNow' : 'validate.textAsFiled')}
                  </p>
                  {/* Scrollable and focusable: a box a keyboard user can see
                      the top of and nothing else is not readable. */}
                  <div className="doc-render" tabIndex={0} role="region"
                    aria-label={t('validate.textViewLabel')}>{textFor.text}</div>
                </>
              ) : textFor && (
                <p className="hint">
                  {textFor.missing_on_disk
                    ? t('validate.fileMissingOnDisk')
                    : t(textFor.readable ? 'validate.noTextYet' : 'validate.formatUnreadable',
                        { ext: textFor.extension || '' })}
                </p>
              )}
            </div>
          ) : (
            <div className="doc-preview" style={{ display: 'grid', placeItems: 'center', color: '#7a8794' }}>
              <span className="hint">{t('validate.loadingPreview')}</span>
            </div>
          )}
          <p className="hint">{t('validate.provenance', {
            link: contract.contract_link, model: contract.extraction_model, version: contract.prompt_version,
          })}</p>
        </div>
        <div className="pane">
          <div className="card" style={{ maxHeight: '82vh', overflow: 'auto' }}>
            {suggest && suggest.suggestions.length > 0 && (
              <div className="card" style={{ background: '#f3f8ff', borderColor: '#bcd6f5', marginBottom: 12 }}>
                <div className="toolbar" style={{ margin: 0 }}>
                  <strong>{t('validate.historyTitle')}</strong>
                  <span className="hint">{t('validate.historyHint', {
                    count: suggest.history_count,
                    vendor: suggest.vendor_name || t('validate.thisVendor'),
                  })}</span>
                  <span className="spacer" />
                  <button type="button" className="secondary"
                    disabled={suggest.suggestions.every((s) => applied.includes(s.field))}
                    onClick={applyAllSuggestions}>{t('validate.applyAll')}</button>
                </div>
                <table className="grid" style={{ marginTop: 8 }}>
                  <thead>
                    <tr><th>{t('validate.colField')}</th><th>{t('validate.colCurrent')}</th>
                      <th>{t('validate.colSuggested')}</th><th>{t('validate.colAgreement')}</th><th /></tr>
                  </thead>
                  <tbody>
                    {suggest.suggestions.map((s) => {
                      const shown = s.field === 'department_id' ? (s.suggested_label ?? s.suggested) : s.suggested
                      const cur = s.current_empty ? '—' : (s.field === 'department_id' ? s.current : s.current)
                      return (
                        <tr key={s.field}>
                          <td>{fieldLabel(s)}</td>
                          <td>{s.current_empty ? <span className="hint">{t('validate.empty')}</span> : String(cur)}</td>
                          <td><strong data-i18n="data">{String(shown)}</strong></td>
                          <td><span className="hint">{t('validate.agreement', {
                            pct: Math.round(s.confidence * 100), support: s.support, total: s.total,
                          })}</span></td>
                          <td>
                            {applied.includes(s.field)
                              ? <span className="badge VALIDATED">{t('validate.applied')}</span>
                              : <button type="button" className="secondary" onClick={() => applySuggestion(s)}>{t('validate.apply')}</button>}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                <p className="hint" style={{ margin: '6px 0 0' }}>{t('validate.applyNote')}</p>
              </div>
            )}
            {suggest && (suggest.document_suggestions || []).length > 0 && (
              <div className="card" style={{ background: 'var(--derived-bg)', borderColor: 'var(--derived-border)', marginBottom: 12 }}>
                <div className="toolbar" style={{ margin: 0 }}>
                  <strong>{t('validate.documentTitle')}</strong>
                  <span className="hint">{t('validate.documentHint')}</span>
                  <span className="spacer" />
                  <button type="button" className="secondary"
                    disabled={suggest.document_suggestions.every((s) => applied.includes(s.field))}
                    onClick={applyAllDocSuggestions}>{t('validate.applyAll')}</button>
                </div>
                <table className="grid" style={{ marginTop: 8 }}>
                  <thead>
                    <tr><th>{t('validate.colField')}</th><th>{t('validate.colCurrent')}</th>
                      <th>{t('validate.colFound')}</th><th>{t('validate.colWhere')}</th><th /></tr>
                  </thead>
                  <tbody>
                    {suggest.document_suggestions.map((s) => (
                      <tr key={`doc-${s.field}`}>
                        <td>{fieldLabel(s)}</td>
                        <td>{s.current_empty ? <span className="hint">{t('validate.empty')}</span> : String(s.current)}</td>
                        <td><strong data-i18n="data">{String(s.suggested)}</strong></td>
                        <td className="hint" style={{ maxWidth: 320 }}>“{s.evidence}”</td>
                        <td>
                          {applied.includes(s.field)
                            ? <span className="badge VALIDATED">{t('validate.applied')}</span>
                            : <button type="button" className="secondary" onClick={() => applySuggestion(s)}>{t('validate.apply')}</button>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <ContractForm mandatory={mandatory} contract={contract} form={form} setForm={setForm} departments={departments} types={types}
              signingEntities={signingEntities} currencies={currencies} businessUnits={businessUnits}
              onSuggestDepartment={() => api.get(`/contracts/${srNo}/suggest-department`)} />
            <div className="toolbar" style={{ marginTop: 16 }}>
              <button disabled={busy} onClick={() => save(true)}>{t('validate.saveAndValidate')}</button>
              <button disabled={busy} className="secondary" onClick={() => save(false)}>{t('validate.saveDraft')}</button>
              <span className="spacer" />
              {/* Only for a contract that still has a source document and has
                  not been validated — the server refuses both, and a button
                  that refuses is worse than no button. */}
              {canValidate && contract.ingestion_file_id && contract.status === 'PENDING_VALIDATION' && (
                <>
                  <button disabled={busy} className="secondary" onClick={() => reExtract(false)}
                    title={t('validate.reExtractTitle')}>
                    {reExtracting ? t('validate.reExtractWorking') : t('validate.reExtract')}
                  </button>
                  {source?.secondary_enabled && (
                    <button disabled={busy} className="secondary" onClick={() => reExtract(true)}
                      title={t('validate.reExtractSecondaryTitle')}>{t('validate.reExtractSecondary')}</button>
                  )}
                </>
              )}
              <button disabled={busy} className="danger" onClick={() => setRejecting(true)}>{t('validate.reject')}</button>
            </div>
          </div>
        </div>
      </div>

      {duplicates && (
        <Modal onClose={() => setDuplicates(null)} label={t('validate.duplicatesTitle')}>
          <h3>{t('validate.duplicatesTitle')}</h3>
          <p>{t('validate.duplicatesIntro')}</p>
          {duplicates.map((d) => (
            <div className="card" key={d.candidate_id}>
              <p><strong>#{d.matched_contract.sr_no}</strong> — {t('validate.duplicateLine', {
                reason: d.reason, score: d.score.toFixed(0),
              })}</p>
              <div className="compare">
                <div className="head">{t('validate.colField')}</div>
                <div className="head">{t('validate.colThis')}</div>
                <div className="head">{t('validate.colExisting', { sr: d.matched_contract.sr_no })}</div>
                {COMPARE_FIELDS.map((f) => {
                  const a = contract[f] ?? form[f] ?? '—'
                  const b = d.matched_contract[f] ?? '—'
                  const diff = String(a) !== String(b)
                  return (
                    <FragmentRow key={f} label={t(`field.${f}`)} a={a} b={b} diff={diff} />
                  )
                })}
              </div>
            </div>
          ))}
          <div className="toolbar">
            <button disabled={busy} onClick={() => save(true, true)}>{t('validate.validateAnyway')}</button>
            <button className="secondary" onClick={() => setDuplicates(null)}>{t('validate.backToEditing')}</button>
          </div>
        </Modal>
      )}

      {rejecting && (
        <Modal onClose={() => setRejecting(false)} label={t('validate.rejectTitle')} style={{ maxWidth: 480 }}>
          <h3>{t('validate.rejectTitle')}</h3>
          <label htmlFor="validationscreen-reason-e-g-not">{t('validate.rejectReason')}</label>
          <textarea id="validationscreen-reason-e-g-not" rows={3} value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
          <div className="toolbar" style={{ marginTop: 12 }}>
            <button disabled={!rejectReason || busy} className="danger" onClick={reject}>{t('validate.rejectArchive')}</button>
            <button className="secondary" onClick={() => setRejecting(false)}>{t('action.cancel')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}

function FragmentRow({ label, a, b, diff }) {
  return (
    <>
      <div>{label}</div>
      <div className={diff ? 'diff' : ''}>{String(a)}</div>
      <div className={diff ? 'diff' : ''}>{String(b)}</div>
    </>
  )
}
