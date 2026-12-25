import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { confirmDialog } from '../confirm'
import { useI18n, useT } from '../i18n'
import { StartContractModal } from '../components/StartContractOptions'
import ContractAccess from '../components/ContractAccess'
import ContractHierarchy from '../components/ContractHierarchy'
import DocumentText from '../components/DocumentText'
import RedactionPanel from '../components/RedactionPanel'
import ServiceLevels from '../components/ServiceLevels'

// PDF.js is by far the largest thing on this page and only matters once
// someone opens the original file, so it is fetched at that moment rather
// than on every contract view.
const PdfRiskOverlay = lazy(() => import('../components/PdfRiskOverlay'))

// The register's own field names, in the order the detail table shows them.
// A field the server sends that is not here keeps the name it sent.
const KNOWN_FIELDS = new Set([
  'signing_entity', 'vendor_name_raw', 'vendor_name', 'vendor_address', 'start_date', 'end_date',
  'contract_tenure', 'department_id', 'department_name', 'po_number', 'contract_type',
  'contract_value', 'savings_amount', 'currency', 'iks_signing_authority',
  'vendor_signing_authority', 'contract_service', 'location', 'service_summary',
  'payment_term', 'notice_period', 'line_items', 'phi_shared',
])

const ATTACH_KINDS = ['amendment', 'annexure', 'signed', 'other']

// One amendment may change several terms, so the form collects rows. The
// server says which fields are amendable; the first row starts on whichever it
// names first rather than on a guess this file would have to keep in step.
const BLANK_AMENDMENT = {
  title: '', reason: '', effective_date: '',
  rows: [{ field: '', value: '' }],
}
const PAY_STATUSES = ['SCHEDULED', 'INVOICED', 'PAID']

// Split the document text into plain + highlighted segments for each flagged
// (not-in-the-company's-favour) clause.
//
// Spans come from the server, which matches a quoted clause against the document
// allowing for re-flowed whitespace. Searching for the text here instead missed
// every AI-suggested risk, because a model does not echo the document's line
// breaks — those clauses were listed but never highlighted.
//
// Where two risks overlap the later one is trimmed rather than dropped, so both
// stay visible; dropping it was the second reason a listed risk could have no
// highlight.
function highlightSegments(text, flagged) {
  const ranges = (flagged || [])
    .filter((f) => Number.isInteger(f.start) && Number.isInteger(f.end) && f.end > f.start)
    .map((f) => ({ start: f.start, end: f.end, reasons: f.reasons, clause_type: f.clause_type }))
    .sort((a, b) => a.start - b.start || b.end - a.end)

  const segs = []
  let pos = 0
  for (const r of ranges) {
    const start = Math.max(r.start, pos)
    if (start >= r.end) continue           // wholly inside a highlight already drawn
    if (start > pos) segs.push({ text: text.slice(pos, start) })
    segs.push({ text: text.slice(start, r.end), flag: r })
    pos = r.end
  }
  if (pos < (text || '').length) segs.push({ text: text.slice(pos) })
  return segs
}

// Left pane: the contract document with risk-flagged sections highlighted inline;
// hovering a highlight shows the risk details. A toggle shows the original file.
function ContractDocument({ srNo, contractLink }) {
  const { t, fmt } = useI18n()
  const [data, setData] = useState(null)
  const [view, setView] = useState('risks')   // 'risks' | 'original'
  const [fileUrl, setFileUrl] = useState(null)
  const [fileType, setFileType] = useState('')
  const [tip, setTip] = useState(null)         // { reasons, clause_type, x, y }
  const [activeRisk, setActiveRisk] = useState(null)
  // Set when our own PDF renderer cannot start. Risk shading is the
  // enhancement; showing the contract is the point, so we hand the file to
  // the browser's viewer instead of leaving an error and no document.
  const [pdfRenderFailed, setPdfRenderFailed] = useState(false)
  const [fileError, setFileError] = useState(null)

  const [reanalysing, setReanalysing] = useState(false)

  useEffect(() => {
    let alive = true
    setPdfRenderFailed(false)
    api.get(`/contracts/${srNo}/clause-risk`).then((d) => { if (alive) setData(d) })
      .catch(() => { if (alive) setData({ text: '', flagged: [] }) })
    return () => { alive = false }
  }, [srNo])

  // Word positions recorded at OCR time, for shading risks on a scanned
  // contract. The viewer asks for this only after finding a page with no text
  // layer of its own, so a digital PDF never fetches it — it can be hundreds of
  // kilobytes on a long document.
  const loadOcrLayout = useCallback(
    () => api.get(`/contracts/${srNo}/ocr-layout`),
    [srNo],
  )

  // The analysis is stored, so opening a contract costs nothing. Re-reading the
  // document is an explicit action rather than a side effect of viewing.
  async function reanalyse() {
    setReanalysing(true)
    try { setData(await api.get(`/contracts/${srNo}/clause-risk?refresh=true`)) }
    catch { /* keep what is on screen */ }
    finally { setReanalysing(false) }
  }

  // Load the original file (with auth) only when the user switches to it.
  //
  // `fileUrl` must NOT be a dependency. It used to be, and the cleanup revokes
  // the object URL: setting it re-ran the effect, whose cleanup then revoked
  // the URL that had just been handed to the viewer, in the same tick. Whether
  // the document appeared came down to whether the consumer had already started
  // reading the blob. An <iframe src> usually won that race; PDF.js, which
  // fetches only after its worker has started, reliably lost it — the file
  // stopped opening at all.
  useEffect(() => {
    if (view !== 'original' || !contractLink) return undefined
    let cancelled = false
    let objectUrl = null
    setFileError(null)
    api.blobUrl(`/contracts/${srNo}/file`)
      .then(({ url, contentType }) => {
        if (cancelled) { URL.revokeObjectURL(url); return }
        objectUrl = url
        setFileType(contentType)
        setFileUrl(url)
      })
      // Swallowing this left "Loading original file…" on screen forever when
      // the document was genuinely missing from disk. The server says exactly
      // what is wrong; show it.
      .catch((e) => { if (!cancelled) setFileError(e?.message || '') })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      setFileUrl(null)
    }
  }, [view, contractLink, srNo])

  const flagged = data?.flagged || []
  const segs = data ? highlightSegments(data.text || '', flagged) : []
  const showTip = (e, f) => setTip({ reasons: f.reasons, clause_type: f.clause_type, x: e.clientX, y: e.clientY })

  const onPdfUnavailable = useCallback((message) => {
    // Logged, not shown as an error: the reader gets the document either way,
    // and the console line is what makes a deployment problem diagnosable.
    console.warn('PDF renderer unavailable, using the browser viewer:', message)
    setPdfRenderFailed(true)
  }, [])

  const isPdf = /\.pdf$/i.test(contractLink || '')
  // The risk spans index the extracted text, which is not the text PDF.js reads
  // off the page — so the overlay gets the quoted passage and finds it again.
  // `id` is the index in `flagged`, not in this filtered list, so hovering an
  // entry in the list below lights up the right box on the page.
  const quotes = useMemo(() => flagged
    .map((f, i) => ({
      id: i, quote: (data?.text || '').slice(f.start, f.end),
      clause_type: f.clause_type, reasons: f.reasons,
      placeable: Number.isInteger(f.start) && Number.isInteger(f.end) && f.end > f.start,
    }))
    .filter((q) => q.placeable), [flagged, data])

  return (
    <div>
      <div className="toolbar" style={{ marginTop: 0 }}>
        <h3 style={{ margin: 0 }}>{t('detail.document')}</h3>
        <span className="spacer" />
        {flagged.length > 0 && (
          <span className="badge REJECTED" title={t('detail.riskTitle')}>
            ⚠ {t('detail.riskCount', { count: flagged.length })}
          </span>
        )}
        {view === 'risks' && (
          <button className="secondary" style={{ padding: '2px 8px' }} disabled={reanalysing} onClick={reanalyse}
            title={data?.analyzed_at
              ? t('detail.analysedAt', { when: fmt.dateTime(data.analyzed_at) })
              : t('detail.reanalyseTitle')}>
            {reanalysing ? t('detail.analysing') : `↻ ${t('detail.reanalyse')}`}
          </button>
        )}
        <button className={`secondary${view === 'risks' ? ' active' : ''}`} style={{ padding: '2px 8px' }} onClick={() => setView('risks')}>{t('detail.extractedText')}</button>
        {contractLink && <button className={`secondary${view === 'original' ? ' active' : ''}`} style={{ padding: '2px 8px' }} onClick={() => setView('original')}>{t('detail.originalFile')}</button>}
      </div>

      {view === 'original' && contractLink && (
        fileError !== null ? (
          <div className="error">
            {fileError || t('detail.loadFailed')}
            <div className="hint" style={{ marginTop: 4 }}>{t('detail.fileMissing')}</div>
          </div>
        )
          : !fileUrl ? <p className="hint">{t('detail.loadingOriginal')}</p>
          // A PDF is rendered here rather than handed to the browser's viewer,
          // which gives us no page to draw on. A scanned image still goes to
          // the viewer. A Word file goes to neither: no browser renders one,
          // so it used to be an empty frame, and gets its text instead. The
          // flags stay on the extracted text for both.
          : isPdf && !pdfRenderFailed
            ? <>
                {quotes.length > 0 && (
                  <p className="hint" style={{ marginTop: 0 }}>
                    {t('detail.shadedCount', { count: quotes.length })}
                  </p>
                )}
                <Suspense fallback={<p className="hint">{t('detail.loadingViewer')}</p>}>
                  <PdfRiskOverlay url={fileUrl} quotes={quotes} activeId={activeRisk}
                    onUnavailable={onPdfUnavailable} loadLayout={loadOcrLayout} />
                </Suspense>
              </>
            : <>
                <p className="hint" style={{ marginTop: 0 }}>
                  {t(pdfRenderFailed ? 'detail.viewerFallback' : 'detail.noShading')}
                </p>
                {fileType.includes('pdf') || fileType.startsWith('image/')
                  ? <iframe src={fileUrl} title={t('detail.originalDocument')} style={{ width: '100%', height: '70vh', border: '1px solid #dde3e9', borderRadius: 6 }} />
                  : <DocumentText key={srNo} srNo={srNo} />}
              </>
      )}

      {view === 'original' && flagged.length > 0 && (
        <div className="card" style={{ background: 'var(--risk-bg)', marginTop: 10 }}>
          <strong>{t('detail.risksHeading', { count: flagged.length })}</strong>
          <ul style={{ margin: '6px 0 0' }}>
            {flagged.map((f, i) => (
              <li key={i} className="hint"
                  onMouseEnter={() => setActiveRisk(i)} onMouseLeave={() => setActiveRisk(null)}>
                <b>{f.clause_type}</b>: {f.reasons.join('; ')}
              </li>
            ))}
          </ul>
        </div>
      )}

      {view === 'risks' && (
        <>
          {!data && <p className="hint">{t('detail.loadingDocument')}</p>}
          {data && !(data.text || '').trim() && (
            <p className="hint">{t(contractLink ? 'detail.noTextWithFile' : 'detail.noText')}</p>
          )}
          {data && (data.text || '').trim() && (
            // The contract text scrolls, so it has to be reachable by Tab: a
            // scrollable box that cannot take focus is one a keyboard user can
            // see the top of and nothing else.
            <div className="doc-render" tabIndex={0} role="region"
              aria-label={t('detail.extractedTextLabel')} onMouseLeave={() => setTip(null)}>
              {segs.map((s, i) => s.flag
                ? <mark key={i} className="risk-flag"
                        onMouseEnter={(e) => showTip(e, s.flag)} onMouseMove={(e) => showTip(e, s.flag)} onMouseLeave={() => setTip(null)}>{s.text}</mark>
                : <span key={i}>{s.text}</span>)}
            </div>
          )}
          {flagged.length > 0 && (
            <div className="card" style={{ background: '#fff6f4', marginTop: 10 }}>
              <strong>{t('detail.risksHeading', { count: flagged.length })}</strong>
              <ul style={{ margin: '6px 0 0' }}>
                {flagged.map((f, i) => (
                  <li key={i} className="hint">
                    <b>{f.clause_type}</b>: {f.reasons.join('; ')}
                    {f.start == null && (
                      <span title={t('detail.notHighlightedTitle')}>
                        {' '}{t('detail.notHighlighted')}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              {data.unlocatable > 0 && (
                <p className="hint" style={{ margin: '6px 0 0' }}>
                  {t('detail.unlocatable', { count: data.unlocatable })}
                </p>
              )}
            </div>
          )}
        </>
      )}

      {tip && (
        <div className="risk-tip" style={{ left: Math.min(tip.x + 14, window.innerWidth - 320), top: tip.y + 16 }}>
          <strong>⚠ {t('detail.notInFavour')}</strong>
          <div className="hint" style={{ color: '#ffd7cf', marginTop: 2 }}>{tip.clause_type}</div>
          <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>{tip.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
        </div>
      )}
    </div>
  )
}

// G5: interrogate the document you are reading, not just the whole repository.
function AskThisContract({ srNo }) {
  const t = useT()
  const [q, setQ] = useState('')
  const [res, setRes] = useState(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)

  async function ask() {
    if (!q.trim()) return
    setBusy(true); setErr(null); setRes(null)
    try { setRes(await api.post(`/repo-ai/contracts/${srNo}/ask`, { question: q.trim() })) }
    catch (e) { setErr(e.message) }
    finally { setBusy(false) }
  }

  return (
    <div className="card">
      <div className="toolbar" style={{ marginTop: 0 }}>
        <h3 style={{ margin: 0 }}>{t('detail.askTitle')}</h3>
        <span className="spacer" />
      </div>
      <div className="toolbar" style={{ margin: 0 }}>
        <input placeholder={t('detail.askPlaceholder')} aria-label={t('detail.askTitle')}
          value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') ask() }} style={{ flex: 1 }} />
        <button disabled={busy || !q.trim()} onClick={ask}>{busy ? t('detail.reading') : t('detail.ask')}</button>
      </div>
      {err && <div className="error" style={{ marginTop: 8 }}>{err}</div>}
      {res && (
        <div style={{ marginTop: 10 }}>
          {!res.ai && <span className="badge ARCHIVED">{t('detail.askOffline')}</span>}
          {res.ai && !res.verified && <span className="badge REJECTED">⚠ {t('detail.askUnverified')}</span>}
          <div className="snippet" style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{res.answer}</div>
          {(res.passages || []).map((p, i) => (
            <div key={i} className="snippet" style={{ marginTop: 6 }}>
              <span className="hint">{t('detail.match', { pct: Math.round(p.score * 100) })}</span>
              <div>{p.text}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default function ContractDetail() {
  const { t, fmt } = useI18n()
  const { srNo } = useParams()
  const navigate = useNavigate()
  const { canValidate, user, isAdmin, isSuperAdmin, isLegal } = useAuth()
  const [c, setC] = useState(null)
  const [starting, setStarting] = useState(null)   // four-option chooser
  const [audit, setAudit] = useState([])
  const [reminderLog, setReminderLog] = useState([])
  const [rules, setRules] = useState([])
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [recipients, setRecipients] = useState([])
  const [editingRecipients, setEditingRecipients] = useState(false)
  const [override, setOverride] = useState({ reminder_rule_id: '', custom_offsets: '', escalation_after: '', escalation_email: '' })
  const [attachments, setAttachments] = useState([])
  const [attachKind, setAttachKind] = useState('amendment')
  const [attachFile, setAttachFile] = useState(null)
  const [notes, setNotes] = useState([])
  const [newNote, setNewNote] = useState('')
  const [schedule, setSchedule] = useState(null)
  const [allTypes, setAllTypes] = useState([])
  const [allTags, setAllTags] = useState([])
  const [typeDraft, setTypeDraft] = useState('')
  const [tagDraft, setTagDraft] = useState([])   // selected tag ids
  const [preview, setPreview] = useState(null)   // { name, url, kind } | 'loading'
  const [assignees, setAssignees] = useState([])
  const [thread, setThread] = useState(null)
  const [milestones, setMilestones] = useState([])
  const [newMs, setNewMs] = useState({ title: '', due_date: '' })
  const [payments, setPayments] = useState([])
  const [newPay, setNewPay] = useState({ description: '', amount: '', due_date: '', po_reference: '' })
  const [group, setGroup] = useState(null)
  const [linkSr, setLinkSr] = useState('')
  const [amendments, setAmendments] = useState(null)
  const [newAmend, setNewAmend] = useState(BLANK_AMENDMENT)

  const load = useCallback(() => {
    api.get(`/contracts/${srNo}`).then((data) => {
      setC(data)
      setRecipients(data.recipients || [])
      setOverride({
        reminder_rule_id: data.reminder_rule_id || '',
        custom_offsets: (data.custom_offsets || []).join(', '),
        escalation_after: data.escalation_after != null ? String(data.escalation_after) : '',
        escalation_email: data.escalation_email || '',
      })
      setTypeDraft(data.contract_type || '')
      setTagDraft((data.tags || []).map((t) => t.id))
    }).catch((e) => setError(e.message))
    api.get(`/contracts/${srNo}/audit`).then(setAudit).catch(() => {})
    api.get(`/contracts/${srNo}/attachments`).then(setAttachments).catch(() => {})
    api.get(`/contracts/${srNo}/notes`).then(setNotes).catch(() => {})
    api.get(`/contracts/${srNo}/amendments`).then(setAmendments).catch(() => {})
    api.get(`/contracts/${srNo}/reminder-schedule`).then(setSchedule).catch(() => {})
    api.get(`/rules/reminder-log?contract_id=${srNo}`).then(setReminderLog).catch(() => {})
    api.get('/rules').then(setRules).catch(() => {})
    api.get('/contracts/types').then((r) => setAllTypes(r.types)).catch(() => {})
    api.get('/tags').then(setAllTags).catch(() => {})
    api.get('/auth/assignable-users').then(setAssignees).catch(() => {})
    api.get(`/contracts/${srNo}/thread`).then(setThread).catch(() => {})
    api.get(`/contracts/${srNo}/group`).then(setGroup).catch(() => {})
    api.get(`/contracts/${srNo}/milestones`).then(setMilestones).catch(() => {})
    api.get(`/payments?contract_id=${srNo}`).then((r) => setPayments(r.payments)).catch(() => {})
  }, [srNo])

  const loadPayments = () => api.get(`/payments?contract_id=${srNo}`).then((r) => setPayments(r.payments)).catch(() => {})
  async function addPayment() {
    if (!newPay.amount && !newPay.description.trim()) return
    setError(null)
    try {
      await api.post('/payments', {
        contract_id: Number(srNo), description: newPay.description.trim() || null,
        amount: newPay.amount ? Number(newPay.amount) : null,
        due_date: newPay.due_date || null, po_reference: newPay.po_reference.trim() || null,
      })
      setNewPay({ description: '', amount: '', due_date: '', po_reference: '' }); loadPayments()
    } catch (e) { setError(e.message) }
  }
  async function setPaymentStatus(p, status) {
    try { await api.patch(`/payments/${p.id}`, { status }); loadPayments() } catch (e) { setError(e.message) }
  }
  async function deletePayment(id) {
    try { await api.del(`/payments/${id}`); loadPayments() } catch (e) { setError(e.message) }
  }

  async function addMilestone() {
    if (!newMs.title.trim()) return
    setError(null)
    try {
      await api.post(`/contracts/${srNo}/milestones`, {
        title: newMs.title.trim(), due_date: newMs.due_date || null,
      })
      setNewMs({ title: '', due_date: '' })
      api.get(`/contracts/${srNo}/milestones`).then(setMilestones)
    } catch (e) { setError(e.message) }
  }

  async function extractObligations() {
    setError(null); setMessage(t('detail.extracting'))
    try {
      const r = await api.post(`/contracts/${srNo}/obligations/extract`)
      setMessage(t('detail.extracted', { count: r.created, ai: r.ai ? t('detail.withAi') : '' }))
      api.get(`/contracts/${srNo}/milestones`).then(setMilestones)
    } catch (e) { setError(e.message); setMessage(null) }
  }

  async function toggleMilestone(m) {
    try {
      await api.patch(`/contracts/${srNo}/milestones/${m.id}`, { status: m.status === 'DONE' ? 'PENDING' : 'DONE' })
      api.get(`/contracts/${srNo}/milestones`).then(setMilestones)
    } catch (e) { setError(e.message) }
  }

  async function deleteMilestone(id) {
    try {
      await api.del(`/contracts/${srNo}/milestones/${id}`)
      api.get(`/contracts/${srNo}/milestones`).then(setMilestones)
    } catch (e) { setError(e.message) }
  }

  async function snooze(body) {
    setError(null)
    try {
      await api.post(`/contracts/${srNo}/snooze-reminders`, body)
      setMessage(t(body.days || body.until ? 'detail.snoozed' : 'detail.snoozeCleared'))
      load()
    } catch (e) { setError(e.message) }
  }

  async function setAssignee(userId) {
    setError(null)
    try {
      await api.put(`/contracts/${srNo}/assignee`, { user_id: userId })
      setMessage(t('detail.assigneeUpdated'))
      load()
    } catch (e) { setError(e.message) }
  }

  function closePreview() {
    setPreview((p) => {
      if (p && p.url) URL.revokeObjectURL(p.url)
      return null
    })
  }

  async function openPreview(path, name) {
    closePreview()
    setPreview('loading')
    try {
      const { url, contentType } = await api.blobUrl(path)
      // Decide on the SERVER-declared content type only. Trusting the file
      // name meant an upload merely named *.pdf reached the <iframe> whatever
      // it actually contained.
      const kind = contentType.startsWith('image/') ? 'image'
        : contentType.includes('pdf') ? 'pdf'
          : 'other'
      if (kind === 'other') {
        URL.revokeObjectURL(url)
        setPreview({ name, url: null, kind })
      } else {
        setPreview({ name, url, kind })
      }
    } catch (e) {
      setPreview(null)
      setError(e.message)
    }
  }

  // Revoke any object URL when leaving the page
  useEffect(() => () => { if (preview && preview.url) URL.revokeObjectURL(preview.url) }, [preview])

  async function saveCategorization() {
    setError(null)
    try {
      if ((c.contract_type || '') !== typeDraft) {
        await api.put(`/contracts/${srNo}`, { contract_type: typeDraft || null })
      }
      await api.put(`/contracts/${srNo}/tags`, { tag_ids: tagDraft })
      setMessage(t('detail.typeTagsUpdated'))
      load()
    } catch (e) { setError(e.message) }
  }

  async function addNote() {
    if (!newNote.trim()) return
    try {
      await api.post(`/contracts/${srNo}/notes`, { body: newNote.trim() })
      setNewNote('')
      load()
    } catch (e) { setError(e.message) }
  }

  async function deleteNote(id) {
    try {
      await api.del(`/contracts/${srNo}/notes/${id}`)
      load()
    } catch (e) { setError(e.message) }
  }

  async function uploadAttachment() {
    if (!attachFile) return
    setError(null)
    try {
      const fd = new FormData()
      fd.append('file', attachFile)
      const res = await fetch(`/api/contracts/${srNo}/attachments?kind=${attachKind}`, {
        method: 'POST', headers: api.uploadHeaders(), credentials: 'same-origin', body: fd,
      })
      if (!res.ok) throw new Error(t('detail.uploadFailed'))
      setAttachFile(null)
      setMessage(t('detail.attachmentAdded'))
      load()
    } catch (e) { setError(e.message) }
  }

  async function deleteAttachment(id) {
    try {
      await api.del(`/contracts/${srNo}/attachments/${id}`)
      load()
    } catch (e) { setError(e.message) }
  }

  async function createAmendment() {
    const changes = {}
    for (const r of newAmend.rows) {
      if (!r.field || r.value === '') continue
      changes[r.field] = r.value
    }
    if (!Object.keys(changes).length) { setError(t('amend.needsATerm')); return }
    setError(null)
    try {
      await api.post(`/contracts/${srNo}/amendments`, {
        title: newAmend.title || null,
        reason: newAmend.reason || null,
        effective_date: newAmend.effective_date || null,
        changes,
      })
      setNewAmend(BLANK_AMENDMENT)
      load()
    } catch (e) { setError(e.message) }
  }

  async function executeAmendment(id) {
    setError(null)
    try {
      const row = await api.post(`/contracts/${srNo}/amendments/${id}/execute`, {})
      // A future-dated amendment is signed and waiting, which is not obvious
      // from the screen going quiet.
      setMessage(row.pending_effective
        ? t('amend.willApplyOn', { date: row.effective_date })
        : t('amend.nowInForce'))
      load()
    } catch (e) { setError(e.message) }
  }

  async function voidAmendment(id) {
    if (!await confirmDialog(t('amend.voidConfirm'))) return
    setError(null)
    try {
      const out = await api.post(`/contracts/${srNo}/amendments/${id}/void`, {})
      // Naming what could not be undone is the point: those terms still hold a
      // value this amendment set, and somebody has to decide what they should be.
      setMessage((out.changed_since || []).length
        ? t('amend.voidedPartly', { fields: out.changed_since.join(', ') })
        : t('amend.voided'))
      load()
    } catch (e) { setError(e.message) }
  }

  useEffect(load, [load])

  async function setLifecycle(status) {
    try {
      await api.post(`/contracts/${srNo}/lifecycle`, { status })
      setMessage(t('detail.markedLifecycle', {
        status: t(`lifecycle.${status}`),
        effect: t(status === 'RENEWED' || status === 'TERMINATED'
          ? 'detail.remindersStopped' : 'detail.remindersResumed'),
      }))
      load()
    } catch (e) { setError(e.message) }
  }

  // Acknowledging stops this contract's expiry reminders. It used to be a bare
  // `api.post(...).then(load)`: no confirmation, no error path, and the only
  // trace of it was a line in the reminder panel further down the page — so a
  // click looked like it had done nothing at all.
  async function acknowledgeReminders(acknowledged) {
    setError(null)
    try {
      await api.post(`/contracts/${srNo}/acknowledge-reminders?acknowledged=${acknowledged}`)
      setMessage(t(acknowledged ? 'detail.acknowledged' : 'detail.resumed'))
      load()
    } catch (e) { setError(e.message) }
  }

  // Renewing sent you straight into a duplicate awaiting validation. The same
  // four starting points are now offered, with duplicate pre-selected.
  function renew() {
    setStarting({
      title: t('detail.renewTitle', { sr: srNo }),
      context: {
        sourceContract: { sr_no: Number(srNo), vendor_name: c?.vendor_name, contract_type: c?.contract_type },
        linkAs: 'renewal',
        contractType: c?.contract_type || '',
      },
    })
  }

  async function deleteContract() {
    if (!await confirmDialog(t('detail.deleteConfirm', { sr: srNo }))) return
    setError(null)
    try {
      await api.del(`/contracts/${srNo}`)
      navigate('/contracts')
    } catch (e) { setError(e.message) }
  }

  async function placeLegalHold() {
    const reason = window.prompt(t('detail.holdReasonPrompt'), '')
    if (reason === null) return
    setError(null)
    try { await api.post(`/contracts/${srNo}/legal-hold`, { reason: reason || null }); load() }
    catch (e) { setError(e.message) }
  }
  async function releaseLegalHold() {
    if (!await confirmDialog(t('detail.releaseHoldConfirm'))) return
    setError(null)
    try { await api.del(`/contracts/${srNo}/legal-hold`); load() } catch (e) { setError(e.message) }
  }

  async function linkDocument() {
    const other = parseInt(linkSr, 10)
    if (!other) return
    setError(null)
    try {
      const g = await api.post(`/contracts/${srNo}/link-document`, { sr_no: other })
      setGroup(g)
      setLinkSr('')
      setMessage(t('detail.linked', { sr: other }))
    } catch (e) { setError(e.message) }
  }

  async function unlinkDocument() {
    if (!await confirmDialog(t('detail.unlinkConfirm'))) return
    try {
      await api.post(`/contracts/${srNo}/unlink-document`)
      load()
    } catch (e) { setError(e.message) }
  }

  async function saveRecipients() {
    try {
      await api.put(`/contracts/${srNo}/recipients`, { recipients })
      setEditingRecipients(false)
      setMessage(t('detail.recipientsUpdated'))
      load()
    } catch (e) { setError(e.message) }
  }

  async function saveOverride() {
    try {
      await api.put(`/contracts/${srNo}/reminder-override`, {
        reminder_rule_id: override.reminder_rule_id ? Number(override.reminder_rule_id) : null,
        custom_offsets: override.custom_offsets
          ? override.custom_offsets.split(',').map((s) => Number(s.trim())).filter((n) => !isNaN(n))
          : null,
        escalation_after: override.escalation_after !== '' ? Number(override.escalation_after) : null,
        escalation_email: override.escalation_email.trim() || null,
      })
      setMessage(t('detail.overrideSaved'))
      load()
    } catch (e) { setError(e.message) }
  }

  if (error && !c) return <div className="error">{error}</div>
  if (!c) return <p>{t('common.loading')}</p>

  // A register field's own name, from the same field.* keys the contract form
  // and the validation screen use.
  const fieldLabel = (name) => (KNOWN_FIELDS.has(name) ? t(`field.${name}`) : name)
  const F = ({ label, value }) => (
    <tr><th style={{ width: 220 }}>{label}</th><td>{value ?? '—'}</td></tr>
  )

  return (
    <div>
      <div className="toolbar" style={{ marginTop: 0 }}>
        <button className="secondary" onClick={() => (window.history.length > 1 ? navigate(-1) : navigate('/contracts'))}>← {t('detail.back')}</button>
        <span className="spacer" />
        {(isAdmin || isLegal) && (c.legal_hold
          ? <button className="secondary" onClick={releaseLegalHold} title={t('detail.releaseHoldTitle')}>🔓 {t('detail.releaseHold')}</button>
          : <button className="secondary" onClick={placeLegalHold} title={t('detail.placeHoldTitle')}>🔒 {t('detail.legalHold')}</button>)}
        {isSuperAdmin && (
          <button className="danger" onClick={deleteContract} title={t('detail.deleteTitle')}>{t('detail.deleteContract')}</button>
        )}
      </div>
      <h2>
        {t('detail.title', { sr: c.sr_no })}{' '}
        <span className={`badge ${c.status}`}>{t(`status.${c.status}`)}</span>{' '}
        <span className={`badge ${c.lifecycle_status}`}>{t(`lifecycle.${c.lifecycle_status}`)}</span>
        {c.risk_level && (
          <span className={`badge ${c.risk_level === 'high' ? 'REJECTED' : c.risk_level === 'medium' ? 'warn' : 'VALIDATED'}`}
                title={t('detail.riskScoreTitle', { score: c.risk_score })} style={{ marginLeft: 6 }}>
            {t('detail.riskBadge', { level: t(`risk.${c.risk_level}`), score: c.risk_score })}
          </span>
        )}
        {canValidate && (
          <button className="secondary" style={{ marginLeft: 8, verticalAlign: 'middle' }}
            title={t('detail.scoreRiskTitle')}
            onClick={async () => {
              setError(null); setMessage(t('detail.scoring'))
              try {
                const r = await api.post(`/contracts/${srNo}/score-risk`)
                setMessage(r.configured
                  ? t('detail.scored', { level: t(`risk.${r.risk_level}`), score: r.risk_score })
                  : t('detail.noPlaybook'))
                load()
              } catch (e) { setError(e.message); setMessage(null) }
            }}>{t('detail.scoreRisk')}</button>
        )}
        {c.legal_hold && <span className="badge REJECTED" title={c.legal_hold_reason || t('detail.underHold')} style={{ marginLeft: 6 }}>🔒 {t('detail.legalHold')}</span>}
        {/* Beside the status, because who may read this record is a fact about
            the record. Only shown when it is not the open default — a badge on
            every contract would stop meaning anything. */}
        {c.confidentiality && c.confidentiality !== 'STANDARD' && (
          <span className="badge warn" style={{ marginLeft: 6 }}
                title={t(`confidentiality.help${c.confidentiality}`)}>
            {t(`confidentiality.${c.confidentiality}`)}
          </span>
        )}
        {/* Beside the status, because "this contract will not remind you again"
            is a fact about the record, not a detail of the reminder panel. */}
        {c.reminders_acknowledged && (
          <span className="badge warn" style={{ marginLeft: 6 }}
                title={t('detail.ackBadgeTitle')}>
            {t('detail.ackBadge')}
          </span>
        )}
      </h2>
      {c.legal_hold && (
        <div className="error" style={{ background: 'var(--warn-bg, #fff6e5)', color: 'inherit' }}>
          {c.legal_hold_reason
            ? t('detail.holdBannerReason', { reason: c.legal_hold_reason })
            : t('detail.holdBanner')}
        </div>
      )}
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="toolbar">
        {c.status === 'PENDING_VALIDATION' && canValidate && (
          <Link className="btn" to={`/validation/${c.sr_no}`}>{t('detail.openValidation')}</Link>
        )}
        {canValidate && c.status === 'VALIDATED' && (
          <>
            <Link className="btn secondary" to={`/validation/${c.sr_no}`}>{t('detail.editFields')}</Link>
            <button onClick={renew}>{t('detail.renew')}</button>
            <button className="secondary" onClick={() => setLifecycle('RENEWED')}>{t('detail.markRenewed')}</button>
            <button className="danger" onClick={() => setLifecycle('TERMINATED')}>{t('detail.markTerminated')}</button>
            {/* Reflects the current state rather than always offering the same
                action: acknowledging a contract that is already acknowledged
                is a no-op, and looked identical to the button being broken. */}
            <button className="secondary" onClick={() => acknowledgeReminders(!c.reminders_acknowledged)}
              title={t(c.reminders_acknowledged ? 'detail.resumeTitle' : 'detail.ackTitle')}>
              {t(c.reminders_acknowledged ? 'detail.resumeReminders' : 'detail.ackReminders')}
            </button>
          </>
        )}
        {canValidate && (c.status === 'REJECTED' || c.status === 'ARCHIVED') && (
          <button onClick={() => api.post(`/contracts/${srNo}/restore`).then(() => { setMessage(t('detail.restored')); load() }).catch((e) => setError(e.message))}>
            {t('detail.restore')}
          </button>
        )}
        <span className="spacer" />
        {c.contract_link && <>
          <button className="secondary" onClick={() => openPreview(`/contracts/${srNo}/file`, c.contract_link.split('/').pop())}>{t('detail.previewDocument')}</button>
          <button className="secondary" onClick={() => api.download(`/contracts/${srNo}/file`, c.contract_link.split('/').pop())}>{t('action.download')}</button>
        </>}
      </div>

      <AskThisContract srNo={srNo} />

      {(c.ai_summary || canValidate) && (
        <div className="card">
          <div className="toolbar" style={{ marginTop: 0 }}>
            <h3 style={{ margin: 0 }}>{t('detail.aiAbstract')}</h3>
            {c.ai_indexed_at && <span className="hint">{t('detail.indexedOn', { date: fmt.date(c.ai_indexed_at) })}</span>}
            <span className="spacer" />
            {canValidate && (
              <button className="secondary" onClick={async () => {
                setError(null); setMessage(t('detail.generating'))
                try { await api.post(`/repo-ai/contracts/${srNo}/summarize`); setMessage(t('detail.abstractUpdated')); load() }
                catch (e) { setError(e.message); setMessage(null) }
              }}>{t(c.ai_summary ? 'detail.regenerate' : 'detail.generateAbstract')}</button>
            )}
          </div>
          {c.ai_summary
            ? <p style={{ marginTop: 4 }}>{c.ai_summary}</p>
            : <p className="hint">{t('detail.noAbstract')}</p>}
          {(c.ai_key_terms || []).length > 0 && (
            <div className="chips" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
              {c.ai_key_terms.map((t) => (
                <span key={t.label} className="badge" title={t.label} style={{ maxWidth: 320 }}>
                  <b>{t.label}:</b> {t.value}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {preview === 'loading' && <div className="card"><p className="hint">{t('detail.loadingPreview')}</p></div>}
      {preview && preview !== 'loading' && (
        <div className="card">
          <div className="toolbar" style={{ marginTop: 0 }}>
            <h3 style={{ margin: 0 }}>{t('detail.previewOf', { name: preview.name })}</h3>
            <span className="spacer" />
            <button className="secondary" onClick={closePreview}>{t('action.close')}</button>
          </div>
          {preview.kind === 'image' && <img src={preview.url} alt={preview.name} style={{ maxWidth: '100%', borderRadius: 6 }} />}
          {preview.kind === 'pdf' && <iframe src={preview.url} title={preview.name} style={{ width: '100%', height: '70vh', border: '1px solid #dde3e9', borderRadius: 6 }} />}
          {preview.kind === 'other' && <p className="hint">{t('detail.noInlinePreview')}</p>}
        </div>
      )}

      <div className="split">
        <div className="pane card">
          <ContractDocument srNo={srNo} contractLink={c.contract_link} />
        </div>
        <div className="pane card">
          <h3>{t('detail.registerFields')}</h3>
          <table className="grid">
            <tbody>
              <F label={fieldLabel('signing_entity')} value={c.signing_entity} />
              <F label={fieldLabel('vendor_name')} value={c.vendor_id ? <Link to={`/vendors/${c.vendor_id}`}>{c.vendor_name}</Link> : c.vendor_name} />
              <F label={fieldLabel('vendor_address')} value={c.vendor_address} />
              <F label={fieldLabel('start_date')} value={fmt.date(c.start_date)} />
              <F label={fieldLabel('end_date')} value={fmt.date(c.end_date)} />
              <F label={fieldLabel('contract_tenure')} value={c.contract_tenure} />
              <F label={fieldLabel('department_name')} value={c.department_name} />
              <F label={fieldLabel('po_number')} value={c.po_number} />
              <F label={fieldLabel('contract_value')} value={c.contract_value != null ? fmt.currency(c.contract_value, c.currency) : null} />
              <F label={fieldLabel('savings_amount')} value={c.savings_amount != null ? fmt.currency(c.savings_amount, c.currency) : null} />
              <F label={fieldLabel('iks_signing_authority')} value={c.iks_signing_authority} />
              <F label={fieldLabel('vendor_signing_authority')} value={c.vendor_signing_authority} />
              <F label={fieldLabel('contract_service')} value={c.contract_service} />
              <F label={fieldLabel('service_summary')} value={c.service_summary} />
              <F label={fieldLabel('payment_term')} value={c.payment_term} />
              <F label={fieldLabel('notice_period')} value={c.notice_period} />
              <F label={fieldLabel('contract_type')} value={c.contract_type} />
              <F label={fieldLabel('phi_shared')} value={c.phi_shared == null ? null : t(c.phi_shared ? 'common.yes' : 'common.no')} />
              <F label={t('detail.tags')} value={(c.tags && c.tags.length)
                ? c.tags.map((tag) => <span key={tag.id} className="tag-chip" style={tag.color ? { borderColor: tag.color, color: tag.color } : undefined}>{tag.name}</span>)
                : null} />
              <F label={t('detail.assignee')} value={c.assignee_name} />
              <F label={t('detail.renewalOf')} value={c.renews_contract_id ? <Link to={`/contracts/${c.renews_contract_id}`}>#{c.renews_contract_id}</Link> : null} />
              <F label={t('detail.thread')} value={c.thread_id} />
              {c.rejection_reason && <F label={t('detail.rejectionReason')} value={c.rejection_reason} />}
              {/* Custom-field names are whatever an administrator typed. */}
              {c.custom_fields && Object.entries(c.custom_fields).filter(([, v]) => v !== null && v !== '').map(([k, v]) => (
                <F key={k} label={k.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase())}
                   value={typeof v === 'boolean' ? t(v ? 'common.yes' : 'common.no') : String(v)} />
              ))}
            </tbody>
          </table>

          {c.line_items && c.line_items.length > 0 && (
            <div className="card" style={{ marginTop: 12 }}>
              <h3>{t('contractForm.lineItems')}</h3>
              <table className="grid">
                <thead>
                  <tr><th>{t('contractForm.colItem')}</th><th>{t('contractForm.colUnit')}</th>
                    <th>{t('contractForm.colQty')}</th><th>{t('contractForm.colUnitRate')}</th>
                    <th>{t('contractForm.colAmount')}</th></tr>
                </thead>
                <tbody>
                  {c.line_items.map((li, i) => (
                    <tr key={i}>
                      <td>{li.item || '—'}</td>
                      <td>{li.unit || '—'}</td>
                      <td>{fmt.number(li.quantity)}</td>
                      <td>{li.unit_rate != null ? fmt.currency(li.unit_rate, c.currency || 'INR') : '—'}</td>
                      <td>{li.amount != null ? fmt.currency(li.amount, c.currency || 'INR') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      <div className="detail-below">
          <div className="card">
            <h3>{t('detail.documents')}</h3>
            <p className="hint">{t('detail.primaryDocument', {
              name: c.contract_link ? c.contract_link.split('/').pop() : t('detail.noneDash'),
            })}</p>
            <table className="grid">
              <thead><tr><th>{t('detail.colFile')}</th><th>{t('detail.colKind')}</th>
                <th>{t('detail.colAddedBy')}</th><th></th></tr></thead>
              <tbody>
                {attachments.map((a) => (
                  <tr key={a.id}>
                    <td>{a.filename}</td>
                    <td><span className="badge">{ATTACH_KINDS.includes(a.kind) ? t(`attachKind.${a.kind}`) : a.kind}</span></td>
                    <td>{a.uploaded_by || '—'}</td>
                    <td>
                      <div className="toolbar" style={{ margin: 0 }}>
                        <button className="secondary" onClick={() => openPreview(`/contracts/${srNo}/attachments/${a.id}/file`, a.filename)}>{t('detail.preview')}</button>
                        <button className="secondary" onClick={() => api.download(`/contracts/${srNo}/attachments/${a.id}/file`, a.filename)}>{t('action.download')}</button>
                        {canValidate && <button className="danger" aria-label={t('action.delete')} onClick={() => deleteAttachment(a.id)}>×</button>}
                      </div>
                    </td>
                  </tr>
                ))}
                {attachments.length === 0 && <tr><td colSpan={4} className="hint">{t('detail.noAttachments')}</td></tr>}
              </tbody>
            </table>
            {canValidate && (
              <div className="toolbar" style={{ marginTop: 8 }}>
                {/* The kind sent is the server's own value. */}
                <select aria-label={t('detail.attachmentKind')} value={attachKind} onChange={(e) => setAttachKind(e.target.value)}>
                  {ATTACH_KINDS.map((k) => <option key={k} value={k}>{t(`attachKind.${k}`)}</option>)}
                </select>
                <input type="file" aria-label={t('detail.attachmentFile')}
                  accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.txt,.png,.jpg,.jpeg,.tif,.tiff"
                  onChange={(e) => setAttachFile(e.target.files[0] || null)} />
                <button disabled={!attachFile} onClick={uploadAttachment}>{t('detail.attach')}</button>
              </div>
            )}
          </div>

          <div className="card">
            <h3>{t('amend.title')}</h3>
            <p className="hint">{t('amend.intro')}</p>
            <table className="grid">
              <thead><tr><th>{t('amend.colNumber')}</th><th>{t('amend.colChange')}</th>
                <th>{t('amend.colEffective')}</th><th>{t('amend.colStatus')}</th><th></th></tr></thead>
              <tbody>
                {(amendments?.amendments || []).map((a) => (
                  <tr key={a.id}>
                    <td>
                      {t('amend.number', { n: a.number })}
                      {a.title && <div className="hint" data-i18n="data">{a.title}</div>}
                    </td>
                    <td>
                      {Object.entries(a.changes || {}).map(([field, ch]) => (
                        <div key={field} className="hint">
                          {t(`field.${field}`)}: {ch.from == null ? t('amend.unset') : String(ch.from)}
                          {' → '}{ch.to == null ? t('amend.unset') : String(ch.to)}
                        </div>
                      ))}
                    </td>
                    <td>{a.effective_date ? fmt.date(a.effective_date) : t('amend.onSignature')}</td>
                    <td>
                      <span className={`badge ${a.status === 'EXECUTED' ? 'VALIDATED' : a.status === 'VOID' ? 'REJECTED' : 'PENDING_VALIDATION'}`}>
                        {t(`amend.status.${a.status}`)}
                      </span>
                      {/* Signed but not yet in force is a state people ask
                          about, and the status alone does not show it. */}
                      {a.pending_effective && <div className="hint">{t('amend.waitingForDate')}</div>}
                    </td>
                    <td>
                      {canValidate && (
                        <div className="toolbar" style={{ margin: 0 }}>
                          {a.status === 'DRAFT' && (
                            <button className="secondary" onClick={() => executeAmendment(a.id)}>{t('amend.execute')}</button>
                          )}
                          {a.status !== 'VOID' && (
                            <button className="danger" onClick={() => voidAmendment(a.id)}>{t('amend.void')}</button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
                {amendments && amendments.amendments.length === 0 && (
                  <tr><td colSpan={5} className="hint">{t('amend.none')}</td></tr>
                )}
              </tbody>
            </table>

            {canValidate && amendments && (
              <div style={{ marginTop: 10, borderTop: '1px solid #e6ebf0', paddingTop: 10 }}>
                <strong>{t('amend.newHeading')}</strong>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 6 }}>
                  <div>
                    <label htmlFor="amend-title">{t('amend.fieldTitle')}</label>
                    <input id="amend-title" value={newAmend.title}
                      onChange={(e) => setNewAmend({ ...newAmend, title: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="amend-effective">{t('amend.fieldEffective')}</label>
                    <input id="amend-effective" type="date" value={newAmend.effective_date}
                      onChange={(e) => setNewAmend({ ...newAmend, effective_date: e.target.value })} />
                    <p className="hint">{t('amend.effectiveHint')}</p>
                  </div>
                </div>
                <label htmlFor="amend-reason" style={{ marginTop: 8 }}>{t('amend.fieldReason')}</label>
                <input id="amend-reason" value={newAmend.reason}
                  onChange={(e) => setNewAmend({ ...newAmend, reason: e.target.value })} />

                <span className="field-label" style={{ marginTop: 8 }}>{t('amend.termsChanged')}</span>
                {newAmend.rows.map((row, i) => (
                  <div className="toolbar" key={i} style={{ margin: '4px 0' }}>
                    <select aria-label={t('amend.fieldTerm')} value={row.field}
                      onChange={(e) => setNewAmend({
                        ...newAmend,
                        rows: newAmend.rows.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)),
                      })}>
                      <option value="">{t('amend.pickTerm')}</option>
                      {(amendments.amendable_fields || []).map((f) => (
                        <option key={f} value={f}>{t(`field.${f}`)}</option>
                      ))}
                    </select>
                    <input aria-label={t('amend.fieldNewValue')} placeholder={t('amend.newValuePlaceholder')}
                      value={row.value}
                      onChange={(e) => setNewAmend({
                        ...newAmend,
                        rows: newAmend.rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)),
                      })} />
                    {newAmend.rows.length > 1 && (
                      <button className="danger" aria-label={t('action.delete')}
                        onClick={() => setNewAmend({
                          ...newAmend, rows: newAmend.rows.filter((_, j) => j !== i),
                        })}>×</button>
                    )}
                  </div>
                ))}
                <div className="toolbar" style={{ marginTop: 6 }}>
                  <button className="secondary" onClick={() => setNewAmend({
                    ...newAmend, rows: [...newAmend.rows, { field: '', value: '' }],
                  })}>{t('amend.addTerm')}</button>
                  <span className="spacer" />
                  <button onClick={createAmendment}>{t('amend.draft')}</button>
                </div>
                <p className="hint">{t('amend.draftHint')}</p>
              </div>
            )}
          </div>

          <div className="card">
            <h3>{t('detail.typeAndTags')}</h3>
            {canValidate ? (
              <>
                <label htmlFor="contractdetail-assignee">{t('detail.assignee')}</label>
                <select id="contractdetail-assignee" value={c.assignee_id || ''} onChange={(e) => setAssignee(e.target.value ? Number(e.target.value) : null)}>
                  <option value="">{t('detail.unassigned')}</option>
                  {assignees.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
                <label style={{ marginTop: 8 }} htmlFor="contractdetail-contract-type">{t('field.contract_type')}</label>
                <input id="contractdetail-contract-type" list="contract-type-list" value={typeDraft} onChange={(e) => setTypeDraft(e.target.value)} placeholder={t('contractForm.typePlaceholder')} />
                <datalist id="contract-type-list">
                  {allTypes.map((kind) => <option key={kind} value={kind} />)}
                </datalist>
                <span className="field-label" id="contract-tags-label" style={{ marginTop: 8 }}>{t('detail.tags')}</span>
                {allTags.length === 0 && <p className="hint">{t('detail.noTags')}</p>}
                <div role="group" aria-labelledby="contract-tags-label" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {/* Tag names are whatever an administrator typed. */}
                  {allTags.map((tag) => (
                    <label key={tag.id} data-i18n="data" style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400, whiteSpace: 'nowrap' }}>
                      <input type="checkbox" style={{ width: 'auto' }}
                        checked={tagDraft.includes(tag.id)}
                        onChange={(e) => setTagDraft(e.target.checked ? [...tagDraft, tag.id] : tagDraft.filter((id) => id !== tag.id))} />
                      {tag.name}
                    </label>
                  ))}
                </div>
                <div style={{ marginTop: 10 }}><button onClick={saveCategorization}>{t('detail.saveTypeTags')}</button></div>
              </>
            ) : (
              <p className="hint">{t('detail.typeTagsSummary', {
                type: c.contract_type || '—',
                tags: (c.tags || []).map((tag) => tag.name).join(', ') || '—',
              })}</p>
            )}
          </div>

          <div className="card">
            <div className="toolbar" style={{ marginTop: 0 }}>
              <h3 style={{ margin: 0 }}>{t('detail.obligations')}</h3>
              <span className="spacer" />
              {canValidate && <button className="secondary" onClick={extractObligations} title={t('detail.extractTitle')}>{t('detail.extractObligations')}</button>}
            </div>
            {milestones.length === 0 && <p className="hint">{t('detail.noObligations')}</p>}
            {milestones.length > 0 && (
              <table className="grid">
                <thead><tr><th></th><th>{t('detail.colObligation')}</th><th>{t('detail.colType')}</th>
                  <th>{t('detail.colOwner')}</th><th>{t('detail.colDue')}</th><th></th></tr></thead>
                <tbody>
                  {milestones.map((m) => (
                    <tr key={m.id}>
                      <td><input type="checkbox" style={{ width: 'auto' }} aria-label={t('detail.doneLabel', { title: m.title })}
                        checked={m.status === 'DONE'} disabled={!canValidate} onChange={() => toggleMilestone(m)} /></td>
                      <td style={m.status === 'DONE' ? { textDecoration: 'line-through', color: '#94a3b8' } : undefined}>
                        {m.title}
                        {m.ai_generated && <span className="badge ARCHIVED" style={{ marginLeft: 4 }} title={t('detail.aiExtracted')}>AI</span>}
                        {m.source_text && <div className="hint" title={m.source_text}>{m.source_text.slice(0, 120)}{m.source_text.length > 120 ? '…' : ''}</div>}
                      </td>
                      <td>{m.obligation_type ? <span className="badge">{t(`obligationType.${m.obligation_type}`)}</span> : '—'}</td>
                      <td className="hint">
                        {canValidate ? (
                          <select aria-label={t('detail.ownerFor', { title: m.title })} value={m.owner_user_id || ''} style={{ padding: '2px 4px', minWidth: 110 }}
                            onChange={async (e) => {
                              try { await api.patch(`/contracts/${srNo}/milestones/${m.id}`, { owner_user_id: e.target.value ? Number(e.target.value) : 0 }); api.get(`/contracts/${srNo}/milestones`).then(setMilestones) }
                              catch (err) { setError(err.message) }
                            }}>
                            <option value="">{t(`ownerParty.${m.owner_party || 'unassigned'}`)}</option>
                            {assignees.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                          </select>
                        ) : (m.owner_user_name || (m.owner_party ? t(`ownerParty.${m.owner_party}`) : '—'))}
                        {m.frequency ? ` · ${m.frequency}` : ''}
                      </td>
                      <td>{fmt.date(m.due_date)} {m.overdue && <span className="badge REJECTED">{t('detail.overdue')}</span>}</td>
                      <td>{canValidate && <button className="danger" aria-label={t('action.delete')} onClick={() => deleteMilestone(m.id)}>×</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {canValidate && (
              <div className="toolbar" style={{ marginTop: 8 }}>
                <input placeholder={t('detail.newObligation')} aria-label={t('detail.newObligation')} value={newMs.title} onChange={(e) => setNewMs({ ...newMs, title: e.target.value })} />
                <input type="date" aria-label={t('detail.obligationDue')} value={newMs.due_date} onChange={(e) => setNewMs({ ...newMs, due_date: e.target.value })} />
                <button disabled={!newMs.title.trim()} onClick={addMilestone}>{t('action.add')}</button>
              </div>
            )}
          </div>

          <div className="card">
            <h3>{t('detail.payments')}</h3>
            {payments.length === 0 && <p className="hint">{t('detail.noPayments')}</p>}
            {payments.length > 0 && (
              <table className="grid">
                <thead><tr><th>{t('detail.colDescription')}</th><th>{t('detail.colAmount')}</th>
                  <th>{t('detail.colDue')}</th><th>{t('detail.colPoInvoice')}</th>
                  <th>{t('detail.colStatus')}</th><th></th></tr></thead>
                <tbody>
                  {payments.map((p) => (
                    <tr key={p.id}>
                      <td>{p.description || '—'}</td>
                      <td>{p.amount != null ? fmt.currency(p.amount, p.currency) : '—'}</td>
                      <td>{p.overdue ? <span className="badge REJECTED">{fmt.date(p.due_date)}</span> : fmt.date(p.due_date)}</td>
                      <td className="hint">{p.po_reference || '—'}{p.invoice_reference ? ` / ${p.invoice_reference}` : ''}</td>
                      <td>
                        {/* The status sent is the server's own value. */}
                        {canValidate ? (
                          <select aria-label={t('detail.paymentStatus')} value={p.status} style={{ padding: '2px 4px' }} onChange={(e) => setPaymentStatus(p, e.target.value)}>
                            {PAY_STATUSES.map((st) => <option key={st} value={st}>{t(`payStatus.${st}`)}</option>)}
                          </select>
                        ) : <span className={`badge ${p.status === 'PAID' ? 'VALIDATED' : p.status === 'INVOICED' ? 'warn' : ''}`}>{t(`payStatus.${p.status}`)}</span>}
                      </td>
                      <td>{canValidate && <button className="danger" aria-label={t('action.delete')} onClick={() => deletePayment(p.id)}>×</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {canValidate && (
              <div className="toolbar" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                <input placeholder={t('detail.paymentDescription')} aria-label={t('detail.colDescription')} value={newPay.description} onChange={(e) => setNewPay({ ...newPay, description: e.target.value })} style={{ flex: 2, minWidth: 160 }} />
                <input type="number" placeholder={t('detail.colAmount')} aria-label={t('detail.colAmount')} value={newPay.amount} onChange={(e) => setNewPay({ ...newPay, amount: e.target.value })} style={{ maxWidth: 120 }} />
                <input type="date" aria-label={t('detail.paymentDue')} value={newPay.due_date} onChange={(e) => setNewPay({ ...newPay, due_date: e.target.value })} />
                <input placeholder={t('detail.poRef')} aria-label={t('detail.poRef')} value={newPay.po_reference} onChange={(e) => setNewPay({ ...newPay, po_reference: e.target.value })} style={{ maxWidth: 110 }} />
                <button onClick={addPayment}>{t('action.add')}</button>
              </div>
            )}
          </div>

          <div className="card">
            <h3>{t('detail.notes')}</h3>
            {canValidate && (
              <div style={{ marginBottom: 10 }}>
                <textarea rows={2} placeholder={t('detail.notePlaceholder')} aria-label={t('detail.addNote')} value={newNote} onChange={(e) => setNewNote(e.target.value)} />
                <div style={{ marginTop: 6 }}><button disabled={!newNote.trim()} onClick={addNote}>{t('detail.addNote')}</button></div>
              </div>
            )}
            {notes.length === 0 && <p className="hint">{t('detail.noNotes')}</p>}
            {notes.map((n) => (
              <div key={n.id} style={{ borderTop: '1px solid #eef2f6', padding: '8px 0' }}>
                <div style={{ fontSize: '0.75rem', color: '#64748b' }}>
                  <b>{n.author || t('audit.system')}</b> · {fmt.dateTime(n.created_at)}
                  {(isAdmin || n.author_id === user.id) && canValidate && (
                    <button className="danger" aria-label={t('action.delete')} style={{ float: 'right', padding: '1px 8px' }} onClick={() => deleteNote(n.id)}>×</button>
                  )}
                </div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{n.body}</div>
              </div>
            ))}
          </div>

          <div className="card">
            <h3>{t('detail.recipients')}</h3>
            {!editingRecipients ? (
              <>
                <ul>
                  {(c.recipients || []).map((r) => (
                    <li key={r.id}>{r.name} &lt;{r.email}&gt; {r.is_primary && <strong>{t('detail.primary')}</strong>}</li>
                  ))}
                  {(c.recipients || []).length === 0 && (
                    <li className="hint">
                      {c.department_default_recipient_email
                        ? t('detail.inheritingDefault', { email: c.department_default_recipient_email })
                        : t('detail.noDepartmentDefault')}
                    </li>
                  )}
                </ul>
                {canValidate && <button className="secondary" onClick={() => setEditingRecipients(true)}>{t('detail.editRecipients')}</button>}
              </>
            ) : (
              <>
                {recipients.map((r, i) => (
                  <div key={i} className="toolbar">
                    <input placeholder={t('detail.recipientName')} aria-label={t('detail.recipientName')} value={r.name} onChange={(e) => {
                      const next = [...recipients]; next[i] = { ...r, name: e.target.value }; setRecipients(next)
                    }} />
                    <input placeholder={t('detail.recipientEmail')} aria-label={t('detail.recipientEmail')} value={r.email} onChange={(e) => {
                      const next = [...recipients]; next[i] = { ...r, email: e.target.value }; setRecipients(next)
                    }} />
                    <label style={{ margin: 0, whiteSpace: 'nowrap' }}>
                      <input type="radio" style={{ width: 'auto' }} checked={r.is_primary}
                        onChange={() => setRecipients(recipients.map((x, j) => ({ ...x, is_primary: i === j })))} /> {t('detail.primaryRadio')}
                    </label>
                    <button className="danger" aria-label={t('action.delete')} onClick={() => setRecipients(recipients.filter((_, j) => j !== i))}>×</button>
                  </div>
                ))}
                {recipients.length === 0 && (
                  <p className="hint">
                    {c.department_default_recipient_email
                      ? t('detail.noRecipientsWithDefault', { email: c.department_default_recipient_email })
                      : t('detail.noRecipients')}
                  </p>
                )}
                <div className="toolbar">
                  <button className="secondary" onClick={() => setRecipients([...recipients, { name: '', email: '', is_primary: recipients.length === 0 }])}>+ {t('action.add')}</button>
                  {c.department_default_recipient_email && (
                    <button className="secondary" title={t('detail.prefillTitle')}
                      onClick={() => {
                        const existing = new Set(recipients.map((r) => (r.email || '').trim().toLowerCase()))
                        const inherited = c.department_default_recipient_email
                          .split(/[,\n;]+/).map((s) => s.trim()).filter(Boolean)
                          .filter((email) => !existing.has(email.toLowerCase()))
                          .map((email, k) => ({ name: '', email, is_primary: recipients.length === 0 && k === 0 }))
                        setRecipients([...recipients, ...inherited])
                      }}>{t('detail.prefill')}</button>
                  )}
                  <button onClick={saveRecipients}>{t('action.save')}</button>
                  <button className="secondary" onClick={() => { setEditingRecipients(false); setRecipients(c.recipients || []) }}>{t('action.cancel')}</button>
                </div>
              </>
            )}
          </div>

          <div className="card">
            <h3>{t('detail.overrideTitle')}</h3>
            <label htmlFor="contractdetail-rule-blank-department-default">{t('detail.ruleLabel')}</label>
            <select id="contractdetail-rule-blank-department-default" value={override.reminder_rule_id} onChange={(e) => setOverride({ ...override, reminder_rule_id: e.target.value })} disabled={!canValidate}>
              <option value="">{t('detail.departmentDefault')}</option>
              {rules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
            <label htmlFor="contractdetail-custom-offsets-days-before">{t('detail.offsetsLabel')}</label>
            <input id="contractdetail-custom-offsets-days-before" value={override.custom_offsets} onChange={(e) => setOverride({ ...override, custom_offsets: e.target.value })} disabled={!canValidate} placeholder="90, 60, 30" />
            <label htmlFor="contractdetail-escalation-after-n-reminders">{t('detail.escalationAfterLabel')}</label>
            <input id="contractdetail-escalation-after-n-reminders" type="number" min="1" value={override.escalation_after}
              onChange={(e) => setOverride({ ...override, escalation_after: e.target.value })}
              disabled={!canValidate} placeholder={t('detail.escalationAfterPlaceholder')} />
            <label htmlFor="contractdetail-escalation-email-cc-d">{t('detail.escalationEmailLabel')}</label>
            <input id="contractdetail-escalation-email-cc-d" type="email" value={override.escalation_email}
              onChange={(e) => setOverride({ ...override, escalation_email: e.target.value })}
              disabled={!canValidate} placeholder="escalation@example.com" />
            {canValidate && <div style={{ marginTop: 10 }}><button onClick={saveOverride}>{t('detail.saveOverride')}</button></div>}
            {schedule && (
              <div style={{ marginTop: 12 }}>
                <span className="field-label" style={{ marginBottom: 4, display: 'block' }}>
                  {schedule.rule ? t('detail.upcomingRule', { rule: schedule.rule }) : t('detail.upcoming')}
                </span>
                {schedule.stopped ? (
                  <p className="hint">
                    {t('detail.remindersStoppedBecause', { reason: schedule.stopped_reason })}
                    {/* The panel that reports the stop is where someone looks
                        to undo it, so the way out lives here too. */}
                    {canValidate && schedule.stopped_reason === 'acknowledged' && (
                      <button className="linklike" style={{ marginLeft: 6 }}
                              onClick={() => acknowledgeReminders(false)}>{t('detail.resumeReminders')}</button>
                    )}
                  </p>
                ) : (
                  <>
                    {schedule.snoozed_until && (
                      <p className="hint">{t('detail.snoozedUntil', { date: fmt.date(schedule.snoozed_until) })}</p>
                    )}
                    {schedule.dates.length === 0 ? (
                      <p className="hint">{t('detail.noUpcoming')}</p>
                    ) : (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {schedule.dates.slice(0, 12).map((d) => (
                          <span key={d} className="badge PENDING_VALIDATION">{fmt.date(d)}</span>
                        ))}
                      </div>
                    )}
                  </>
                )}
                {canValidate && !schedule.stopped && (
                  <div className="toolbar" style={{ marginTop: 10 }}>
                    <span className="hint">{t('detail.snooze')}</span>
                    {[7, 30, 90].map((d) => (
                      <button key={d} className="secondary" onClick={() => snooze({ days: d })}>{t('detail.snoozeDays', { count: d })}</button>
                    ))}
                    <input type="date" aria-label={t('detail.snoozeUntil')} onChange={(e) => e.target.value && snooze({ until: e.target.value })} />
                    {schedule.snoozed_until && <button className="secondary" onClick={() => snooze({})}>{t('detail.clearSnooze')}</button>}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="card">
            <div className="toolbar" style={{ marginTop: 0 }}>
              <h3 style={{ margin: 0 }}>{t('detail.reminderLog')}</h3>
              <span className="spacer" />
              {reminderLog.length > 0 && (
                <button className="secondary" onClick={() => api.download(`/rules/reminder-log/export?contract_id=${srNo}`, `reminder_log_${srNo}.csv`)}>{t('detail.exportCsv')}</button>
              )}
            </div>
            <table className="grid">
              <thead><tr><th>{t('detail.colSent')}</th><th>{t('detail.colRecipient')}</th>
                <th>{t('detail.colDaysToExpiry')}</th><th>{t('detail.colStatus')}</th></tr></thead>
              <tbody>
                {reminderLog.map((r) => (
                  <tr key={r.id}>
                    <td>{fmt.dateTime(r.sent_at)}</td>
                    <td>{r.recipient}{r.escalated && <span className="badge warn"> {t('detail.escalated')}</span>}</td>
                    <td>{r.days_to_expiry}</td>
                    <td><span className={`badge ${r.delivery_status}`}>{r.delivery_status}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

      <div className="card">
        <h3>{t('detail.documentsInContract')}</h3>
        <p className="hint">{t('detail.documentsIntro')}</p>
        <table className="grid">
          <thead>
            <tr><th>{t('detail.colType')}</th><th>#</th><th>{t('field.vendor_name')}</th>
              <th>{t('detail.colStart')}</th><th>{t('detail.colEnd')}</th>
              <th>{t('detail.colStatus')}</th><th></th></tr>
          </thead>
          <tbody>
            {(group?.members || []).map((m) => (
              <tr key={m.sr_no} style={m.is_current ? { background: '#eef4ff' } : undefined}>
                <td>{m.contract_type || '—'}</td>
                <td>{m.is_current ? <strong>{t('detail.thisOne', { sr: m.sr_no })}</strong> : <Link to={`/contracts/${m.sr_no}`}>#{m.sr_no}</Link>}</td>
                <td>{m.vendor_name || '—'}</td>
                <td>{fmt.date(m.start_date)}</td>
                <td>{fmt.date(m.end_date)}</td>
                <td><span className={`badge ${m.status}`}>{t(`status.${m.status}`)}</span></td>
                <td>{m.is_current && group?.group_id && canValidate && (
                  <button className="danger" onClick={unlinkDocument} title={t('detail.unlinkTitle')}>{t('detail.unlink')}</button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {canValidate && (
          <div className="toolbar" style={{ marginTop: 8 }}>
            <input type="number" placeholder={t('detail.linkPlaceholder')} aria-label={t('detail.linkDocument')} value={linkSr}
              onChange={(e) => setLinkSr(e.target.value)} style={{ maxWidth: 220 }} />
            <button disabled={!linkSr} onClick={linkDocument}>{t('detail.linkDocument')}</button>
          </div>
        )}

        {group && group.renewal_history.length > 1 && (
          <>
            <h3 style={{ marginTop: 16 }}>{t('detail.renewalHistory')}</h3>
            <p className="hint">{t('detail.renewalHistoryIntro')}</p>
            <table className="grid">
              <thead>
                <tr><th>{t('detail.colStart')}</th><th>{t('detail.colEnd')}</th><th>{t('detail.colType')}</th>
                  <th>#</th><th>{t('detail.colRenews')}</th><th>{t('detail.colLifecycle')}</th></tr>
              </thead>
              <tbody>
                {group.renewal_history.map((h) => (
                  <tr key={h.sr_no} style={h.is_current ? { background: '#eef4ff' } : undefined}>
                    <td>{fmt.date(h.start_date)}</td>
                    <td>{fmt.date(h.end_date)}</td>
                    <td>{h.contract_type || '—'}</td>
                    <td>{h.is_current ? <strong>#{h.sr_no}</strong> : <Link to={`/contracts/${h.sr_no}`}>#{h.sr_no}</Link>}</td>
                    <td>{h.renews_contract_id ? <Link to={`/contracts/${h.renews_contract_id}`}>#{h.renews_contract_id}</Link> : '—'}</td>
                    <td><span className={`badge ${h.lifecycle_status}`}>{t(`lifecycle.${h.lifecycle_status}`)}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      {thread && thread.versions.length > 1 && (
        <div className="card">
          <h3>{t('detail.renewalThread', { count: thread.versions.length })}</h3>
          <p className="hint">{t('detail.threadIntro')}</p>
          <div style={{ overflowX: 'auto' }}>
            <table className="grid">
              <thead>
                <tr>
                  <th>{t('validate.colField')}</th>
                  {thread.versions.map((v) => (
                    <th key={v.sr_no} style={v.is_current ? { background: '#eef4ff' } : undefined}>
                      <Link to={`/contracts/${v.sr_no}`}>#{v.sr_no}</Link>
                      {v.is_current && t('detail.thisMarker')}
                      <div style={{ fontWeight: 400 }}><span className={`badge ${v.lifecycle_status}`}>{t(`lifecycle.${v.lifecycle_status}`)}</span></div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {thread.fields.map((f) => (
                  <tr key={f}>
                    <th style={{ textAlign: 'left' }}>{fieldLabel(f)}</th>
                    {thread.versions.map((v) => (
                      <td key={v.sr_no} style={v.changed.includes(f) ? { background: '#f0e8fc', fontWeight: 600 } : undefined}>
                        {v.values[f] == null || v.values[f] === '' ? '—'
                          : (f === 'contract_value' ? fmt.number(v.values[f]) : String(v.values[f]))}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card">
        <h3>{t('detail.auditTrail')}</h3>
        <table className="grid">
          <thead><tr><th>{t('audit.colWhen')}</th><th>{t('audit.colAction')}</th><th>{t('audit.colField')}</th>
            <th>{t('detail.colOldValue')}</th><th>{t('detail.colNewValue')}</th><th>{t('audit.colWho')}</th></tr></thead>
          <tbody>
            {audit.map((a) => (
              <tr key={a.id}>
                <td>{fmt.dateTime(a.created_at)}</td>
                <td>{a.action}</td>
                <td>{a.field || '—'}</td>
                <td>{a.old_value ?? '∅'}</td>
                <td>{a.new_value ?? '∅'}</td>
                <td>{a.user || t('audit.system')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Below the audit table: classification is an administrative act, and
          putting it beside the register fields invites someone to change it
          while editing the contract's data. */}
      {/* Above the access panel: where a contract sits is something every
          reader needs, while who may read it is an administrator's concern. */}
      <ContractHierarchy srNo={srNo} canEdit={canValidate} />

      <ServiceLevels srNo={srNo} canEdit={canValidate} />

      {canValidate && <RedactionPanel srNo={srNo} />}

      {(isAdmin || isLegal) && <ContractAccess srNo={srNo} onChange={load} />}

      {starting && (
        <StartContractModal
          title={starting.title}
          context={starting.context}
          onClose={() => setStarting(null)}
          onCreated={(d) => { setStarting(null); navigate(`/authoring/drafts/${d.id}`) }}
        />
      )}
    </div>
  )
}
