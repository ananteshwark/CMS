import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { EditorContent, useEditor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { Table, TableRow, TableHeader, TableCell } from '@tiptap/extension-table'
import { Color, FontFamily, FontSize, LineHeight, TextStyle } from '@tiptap/extension-text-style'
import TextAlign from '@tiptap/extension-text-align'
import Highlight from '@tiptap/extension-highlight'
import Subscript from '@tiptap/extension-subscript'
import Superscript from '@tiptap/extension-superscript'
import EditorToolbar from '../../authoring/EditorToolbar'
import { api } from '../../api'
import { VendorPicker } from '../../components/ContractForm'
import LetterheadPaper from '../../components/LetterheadPaper'
import { MergeField, syncMergeFields, flagFieldConflict } from '../../authoring/mergeField'
import { renumberSections } from '../../authoring/renumber'
import { stageLabel } from '../../authoring/stages'
import { confirmDialog, promptDialog } from '../../confirm'
import { useAuth } from '../../auth'
import Modal from '../../components/Modal'
import { useI18n } from '../../i18n'
import { clauseTypeLabel } from '../../authoring/clauseTypes'

// Custom drag payload type for dragging a clause version onto the editor.
const CLAUSE_DND = 'application/x-cms-clause'

// Kind per register field, used to interpret an inline chip edit written back to
// the form. Fields needing a structured picker (vendor/department) aren't here.
const FIELD_KIND = {
  vendor_address: 'text', service_summary: 'text',
  start_date: 'date', end_date: 'date', contract_value: 'number',
}
function normalizeDate(text) {
  const t = (text || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t
  const ms = Date.parse(t)
  if (Number.isNaN(ms)) return null
  return new Date(ms).toISOString().slice(0, 10)
}

const STATUSES = ['DRAFT', 'INTERNAL_REVIEW', 'SHARED_WITH_VENDOR', 'NEGOTIATION',
  'INTERNAL_APPROVED', 'OUT_FOR_SIGNATURE', 'ON_HOLD', 'ABANDONED']

// Right-pane register fields (key, kind). Derived fields are read-only. The
// label comes from field.<key> — the same keys the contract form, the
// validation screen and the contract record read, so one field has one name
// everywhere it is shown.
const FIELDS = [
  ['signing_entity', 'text'],
  ['vendor_address', 'area'],
  ['start_date', 'date'],
  ['end_date', 'date'],
  ['contract_tenure', 'text'],
  ['po_number', 'text'],
  ['contract_value', 'number'],
  ['currency', 'text'],
  ['iks_signing_authority', 'text'],
  ['vendor_signing_authority', 'text'],
  ['contract_service', 'text'],
  ['service_summary', 'area'],
  ['payment_term', 'text'],
  ['notice_period', 'text'],
  ['location', 'text'],
  ['phi_shared', 'bool'],
]

const SIGNER_ROLES = ['Signer', 'CC', 'Approver']
const SHARE_ACCESS = ['VIEW', 'COMMENT', 'SUGGEST']

export default function AuthoringWorkspace() {
  const { t, fmt } = useI18n()
  const { id } = useParams()
  const navigate = useNavigate()
  const { user } = useAuth()
  const [draft, setDraft] = useState(null)
  const [fields, setFields] = useState({})
  // Internal section-review workflow
  const [reviewOpen, setReviewOpen] = useState(false)
  const [reviewers, setReviewers] = useState([])
  // Any active user can be a reviewer now, so the list can be long enough
  // to need filtering.
  const [reviewerFilter, setReviewerFilter] = useState('')
  const [reviewSel, setReviewSel] = useState([])       // selected reviewer ids
  const [reviewNote, setReviewNote] = useState('')
  const [reviewExcerpt, setReviewExcerpt] = useState('')
  const [reviews, setReviews] = useState({ requests: [], summary: { total: 0, pending: 0, reviewed: 0 } })
  const [reviewsPanel, setReviewsPanel] = useState(false)
  const [departments, setDepartments] = useState([])
  const [status, setStatus] = useState('DRAFT')
  const [saving, setSaving] = useState('idle')   // idle | saving | saved
  const [leaveOpen, setLeaveOpen] = useState(false)  // save/discard prompt on Back
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [showVersions, setShowVersions] = useState(false)
  const [diff, setDiff] = useState(null)   // { base, target, rows, changed }
  const [versions, setVersions] = useState([])
  const [collapse, setCollapse] = useState('')   // '' | 'left' | 'right'
  const [preview, setPreview] = useState(false)
  const [showOutline, setShowOutline] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [splitPct, setSplitPct] = useState(() => Number(localStorage.getItem('cms_authoring_split')) || 50)
  const splitRef = useRef(null)
  const splitPctRef = useRef(splitPct)
  useEffect(() => { splitPctRef.current = splitPct }, [splitPct])
  const [dockWidth, setDockWidth] = useState(() => Number(localStorage.getItem('cms_clauses_dock_w')) || 300)
  const dockWidthRef = useRef(dockWidth)
  useEffect(() => { dockWidthRef.current = dockWidth }, [dockWidth])
  const [clausePanel, setClausePanel] = useState(false)
  const [clauseType, setClauseType] = useState('')
  const [taxonomy, setTaxonomy] = useState([])
  const [clauseRows, setClauseRows] = useState([])
  const [review, setReview] = useState(null)
  const [reviewing, setReviewing] = useState(false)
  const [deviations, setDeviations] = useState(null)
  const [checkingPlaybook, setCheckingPlaybook] = useState(false)
  const [clauseMap, setClauseMap] = useState(null)
  const [mapping, setMapping] = useState(false)
  const [redlining, setRedlining] = useState(false)
  const [missing, setMissing] = useState([])   // AI-detected missing clauses (banner)
  const didAutoReview = useRef(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [share, setShare] = useState({ email: '', name: '', access: 'SUGGEST', expires_days: 14, due_days: '', cover_message: '', require_otp: false })
  const [shareLinks, setShareLinks] = useState([])
  const [signOpen, setSignOpen] = useState(false)
  const [approvals, setApprovals] = useState(null)
  const [envelope, setEnvelope] = useState(null)
  const [signers, setSigners] = useState([{ name: '', email: '', role: 'Signer', order: 1 }, { name: '', email: '', role: 'Signer', order: 2 }])
  const [sendOpts, setSendOpts] = useState({ reminder_enabled: true, reminder_frequency_days: 3, expire_days: 30, template_id: '' })

  const fieldsRef = useRef({})
  const pending = useRef({})
  const saveTimer = useRef(null)
  const loaded = useRef(false)
  const revRef = useRef(0)

  // Holds the current "insert clause at index" fn; called from the ProseMirror
  // drop handler below (which is created once and can't see later closures).
  const dndInsertRef = useRef(null)
  const renumberTimer = useRef(null)

  const editor = useEditor({
    extensions: [
      StarterKit, MergeField,
      Table.configure({ resizable: true }), TableRow, TableHeader, TableCell,
      // Contract paper is formatted paper: schedules get centred headings, rate
      // tables get sized text, defined terms get emphasis. StarterKit covers
      // bold/italic/underline/strike/lists/headings/quote/rule/link; these are
      // the rest of what the toolbar offers.
      TextStyle, Color, FontFamily, FontSize, LineHeight,
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      Highlight.configure({ multicolor: true }),
      Subscript, Superscript,
    ],
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    editable: true,
    editorProps: {
      // ProseMirror gives its surface role="textbox" but no name, so a screen
      // reader announced the main drafting area as an unlabelled edit box.
      //
      // useEditor captures this config when the editor is created, so switching
      // language while a draft is open leaves this one attribute in the
      // language the page was opened in until a reload. Recreating the editor
      // on every locale change would throw away the undo history to fix a
      // label, which is the worse trade.
      attributes: { 'aria-label': t('ws.contractDocument') },
      // Handle the clause drop inside ProseMirror so TipTap doesn't swallow it.
      handleDOMEvents: {
        dragover: (view, event) => {
          if (Array.from(event.dataTransfer?.types || []).includes(CLAUSE_DND)) {
            event.preventDefault()   // mark the editor as a valid drop target
            return true
          }
          return false
        },
        drop: (view, event) => {
          const raw = event.dataTransfer?.getData(CLAUSE_DND)
          if (!raw) return false     // not our drag — let ProseMirror handle it
          event.preventDefault()
          let data
          try { data = JSON.parse(raw) } catch { return true }
          let index
          try {
            const info = view.posAtCoords({ left: event.clientX, top: event.clientY })
            if (info) index = view.state.doc.resolve(info.pos).index(0) + 1  // after the block dropped on
          } catch { /* fall back to append */ }
          if (dndInsertRef.current) dndInsertRef.current(data.version_id, index)
          return true
        },
      },
    },
    onUpdate: ({ editor, transaction }) => {
      if (transaction.getMeta('mergeSync')) return   // our own value sync, not a user edit
      scheduleSave({ document: editor.getJSON() })   // saves renumbered docs too
      // Re-number sections shortly after an edit (added/removed/reordered clauses).
      if (!transaction.getMeta('renumber')) {
        clearTimeout(renumberTimer.current)
        renumberTimer.current = setTimeout(() => renumberSections(editor), 400)
      }
    },
  })

  // Focus a field in the form when its chip is clicked; write an inline chip
  // edit back to the register field (reverse two-way binding).
  useEffect(() => {
    if (!editor) return
    editor.storage.mergeField.onFieldClick = (field) => {
      const el = document.getElementById(`fld-${field}`)
      if (el) { el.focus(); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200) }
    }
    editor.storage.mergeField.onFieldEdit = (field, rawText) => {
      const text = (rawText || '').trim()
      // Structured fields can't be resolved from free text — flag and defer to the form.
      if (field === 'vendor' || field === 'department') {
        flagFieldConflict(editor, field)
        setError(`"${field}" is chosen from a list — edit it in the form to reconcile.`)
        const el = document.getElementById(`fld-${field}`); if (el) el.focus()
        return
      }
      const kind = FIELD_KIND[field] || 'text'
      if (kind === 'number') {
        const m = text.replace(/[\s,]/g, '').match(/^[A-Za-z]{0,3}(-?\d+(?:\.\d+)?)$/)
        if (!m) { flagFieldConflict(editor, field); setError(`Ambiguous value for ${field} — set it in the form.`); return }
        setField(field, Number(m[1]))
      } else if (kind === 'date') {
        const iso = normalizeDate(text)
        if (!iso) { flagFieldConflict(editor, field); setError(`Couldn't read a date for ${field} — set it in the form.`); return }
        setField(field, iso)
      } else {
        setField(field, text)
      }
      setError(null)
    }
  }, [editor])

  // Lock the document (and inline chip editing) once finalized or in preview.
  useEffect(() => {
    if (editor) editor.setEditable(!draft?.contract_id && !preview)
  }, [editor, draft, preview])

  // Highlight missing clauses (AI gap analysis) once the draft is loaded (4).
  useEffect(() => {
    if (draft && editor && !didAutoReview.current) {
      didAutoReview.current = true
      autoReview()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, editor])

  // Accessibility: Escape closes the top-most open modal / exits fullscreen.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      if (signOpen) setSignOpen(false)
      else if (shareOpen) setShareOpen(false)
      else if (commentsOpen) setCommentsOpen(false)
      else if (refsOpen) setRefsOpen(false)
      else if (clausePanel) setClausePanel(false)
      else if (review) setReview(null)
      else if (deviations) setDeviations(null)
      else if (clauseMap) setClauseMap(null)
      else if (showVersions) setShowVersions(false)
      else if (fullscreen) setFullscreen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // Warn on tab close / refresh while a debounced autosave is still pending.
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (Object.keys(pending.current).length > 0) { e.preventDefault(); e.returnValue = '' }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  const load = useCallback(() => {
    api.get(`/authoring/drafts/${id}`).then((d) => {
      setDraft(d)
      setFields(d.fields || {})
      fieldsRef.current = d.fields || {}
      revRef.current = d.rev || 0
      setStatus(d.status)
      if (editor && d.document) {
        editor.commands.setContent(d.document, false)
        syncMergeFields(editor, d.fields || {})
      }
      loaded.current = true
    }).catch((e) => setError(e.message))
  }, [id, editor])

  const [fieldPolicy, setFieldPolicy] = useState({ restricted: [], can_edit_restricted: true })
  useEffect(() => { api.get('/departments').then(setDepartments).catch(() => {}) }, [])
  useEffect(() => { api.get('/authoring/field-policy').then(setFieldPolicy).catch(() => {}) }, [])
  const locked = (key) => fieldPolicy.restricted.includes(key) && !fieldPolicy.can_edit_restricted
  useEffect(() => { if (editor) load() }, [editor, load])

  // Debounced autosave that merges pending field/document changes.
  function scheduleSave(patch) {
    if (!loaded.current) return
    pending.current = { ...pending.current, ...patch }
    setSaving('saving')
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(flush, 1100)
  }

  async function flush() {
    const body = pending.current
    pending.current = {}
    if (Object.keys(body).length === 0) { setSaving('saved'); return }
    try {
      const d = await api.put(`/authoring/drafts/${id}`, { ...body, base_rev: revRef.current })
      // Server recomputes derived values (end date, amounts in words) — reflect them.
      setFields(d.fields || {})
      fieldsRef.current = d.fields || {}
      revRef.current = d.rev || 0
      if (editor) syncMergeFields(editor, d.fields || {})
      setSaving('saved')
    } catch (e) {
      // 409 = someone else saved since we loaded — reload to their version.
      if (/changed elsewhere|changed since/i.test(e.message)) {
        setError(t('ws.editedElsewhere'))
        setTimeout(load, 400)
      } else {
        setError(e.message)
      }
      setSaving('idle')
    }
  }

  function setField(key, value) {
    const next = { ...fieldsRef.current, [key]: value === '' ? null : value }
    fieldsRef.current = next
    setFields(next)
    if (editor) syncMergeFields(editor, next)   // immediate optimistic re-render
    scheduleSave({ fields: { [key]: value === '' ? null : value } })
  }

  function onVendor(v) {
    const next = { ...fieldsRef.current, vendor: v.name }
    fieldsRef.current = next; setFields(next)
    if (editor) syncMergeFields(editor, next)
    scheduleSave({ fields: { vendor: v.name }, vendor_id: v.id === 'new' ? null : v.id })
  }

  function onDepartment(deptId) {
    const dept = departments.find((d) => String(d.id) === String(deptId))
    const next = { ...fieldsRef.current, department: dept ? dept.name : null }
    fieldsRef.current = next; setFields(next)
    if (editor) syncMergeFields(editor, next)
    scheduleSave({ fields: { department: dept ? dept.name : null }, department_id: deptId ? Number(deptId) : null })
  }

  function changeStatus(s) { setStatus(s); scheduleSave({ status: s }) }

  // --- Line items (priced schedule) ---
  function lineItems() { return Array.isArray(fields.line_items) ? fields.line_items : [] }
  function commitLineItems(rows) {
    const next = { ...fieldsRef.current, line_items: rows }
    fieldsRef.current = next; setFields(next)
    scheduleSave({ fields: { line_items: rows } })
  }
  function updateLineItem(i, key, value) {
    const rows = lineItems().map((r, j) => {
      if (j !== i) return r
      const row = { ...r, [key]: value }
      if (key === 'quantity' || key === 'unit_rate') {
        const q = Number(key === 'quantity' ? value : row.quantity)
        const rate = Number(key === 'unit_rate' ? value : row.unit_rate)
        if (!Number.isNaN(q) && !Number.isNaN(rate) && (row.quantity !== '' && row.unit_rate !== '')) row.amount = q * rate
      }
      return row
    })
    commitLineItems(rows)
  }
  function addLineItem() { commitLineItems([...lineItems(), { item: '', unit: '', quantity: '', unit_rate: '', amount: '' }]) }
  function removeLineItem(i) { commitLineItems(lineItems().filter((_, j) => j !== i)) }
  const lineItemsTotal = lineItems().reduce((a, r) => a + (Number(r.amount) || 0), 0)

  // --- Tags + attachments while drafting (3.15) ---
  const [allTags, setAllTags] = useState([])
  const [attachments, setAttachments] = useState([])
  useEffect(() => { api.get('/tags').then(setAllTags).catch(() => {}) }, [])
  const loadAttachments = useCallback(() => {
    api.get(`/authoring/drafts/${id}/attachments`).then(setAttachments).catch(() => {})
  }, [id])
  useEffect(() => { if (loaded.current) loadAttachments() }, [loadAttachments, draft])
  function tagIds() { return Array.isArray(fields.tag_ids) ? fields.tag_ids : [] }
  function toggleTag(tid) {
    const cur = tagIds()
    const next = cur.includes(tid) ? cur.filter((x) => x !== tid) : [...cur, tid]
    const merged = { ...fieldsRef.current, tag_ids: next }
    fieldsRef.current = merged; setFields(merged)
    scheduleSave({ fields: { tag_ids: next } })
  }
  async function uploadAttachment(file) {
    if (!file) return
    const fd = new FormData(); fd.append('file', file)
    try { await api.post(`/authoring/drafts/${id}/attachments`, fd); loadAttachments(); setMessage(t('ws.attachmentAdded')) }
    catch (e) { setError(e.message) }
  }
  async function removeAttachment(aid) {
    try { await api.del(`/authoring/drafts/${id}/attachments/${aid}`); loadAttachments() }
    catch (e) { setError(e.message) }
  }

  async function openVersions() {
    setShowVersions(true)
    setVersions(await api.get(`/authoring/drafts/${id}/versions`).catch(() => []))
  }

  async function compareVersion(vno) {
    try {
      const d = await api.get(`/authoring/drafts/${id}/compare?base=${vno}&target=0`)
      setDiff(d)
    } catch (e) { setError(e.message) }
  }

  async function restore(vno) {
    if (!await confirmDialog(t('ws.restoreConfirm', { n: vno }))) return
    try {
      const d = await api.post(`/authoring/drafts/${id}/restore/${vno}`)
      setFields(d.fields || {}); fieldsRef.current = d.fields || {}
      if (editor && d.document) { editor.commands.setContent(d.document, false); syncMergeFields(editor, d.fields || {}) }
      setShowVersions(false)
    } catch (e) { setError(e.message) }
  }

  async function finalize() {
    if (!await confirmDialog(t('ws.finalizeConfirm'))) return
    try {
      await flush()
      const res = await api.post(`/authoring/drafts/${id}/finalize`)
      navigate(`/validation/${res.contract_id}`)
    } catch (e) { setError(e.message) }
  }

  // Explicit save — flush any pending autosave immediately (3).
  async function saveNow() {
    clearTimeout(saveTimer.current)
    try { await flush(); setMessage(t('ws.draftSaved')) }
    catch (e) { setError(e.message) }
  }

  // Cancel the draft — discard it (soft delete, recoverable from Data Retention)
  // and leave the editor (2).
  async function cancelDraft() {
    if (!await confirmDialog(t('ws.cancelConfirm'))) return
    clearTimeout(saveTimer.current)
    pending.current = {}
    try {
      await api.del(`/authoring/drafts/${id}`)
      navigate(window.history.length > 1 ? -1 : '/authoring/new')
    } catch (e) { setError(e.message) }
  }

  // Unsaved = a debounced autosave is still pending (edits not yet flushed).
  function hasUnsaved() {
    return saving === 'saving' || Object.keys(pending.current).length > 0
  }
  function leaveEditor() {
    navigate(window.history.length > 1 ? -1 : '/authoring/drafts')
  }
  // Back: leave straight away if everything is saved, otherwise ask.
  function goBack() {
    if (finalized || !hasUnsaved()) leaveEditor()
    else setLeaveOpen(true)
  }
  async function saveAndLeave() {
    clearTimeout(saveTimer.current)
    try { await flush(); setLeaveOpen(false); leaveEditor() }
    catch (e) { setError(e.message); setLeaveOpen(false) }
  }
  function discardAndLeave() {
    clearTimeout(saveTimer.current)
    pending.current = {}
    setLeaveOpen(false)
    leaveEditor()
  }

  function openClauses() {
    setClausePanel((open) => {
      const next = !open
      if (next) {
        if (taxonomy.length === 0) api.get('/clauses/taxonomy').then((r) => setTaxonomy(r.types)).catch(() => {})
        loadClauses('')
      }
      return next
    })
  }
  function loadClauses(t) {
    setClauseType(t)
    const p = new URLSearchParams()
    if (t) p.set('clause_type', t)
    p.set('most_used', 'true')
    api.get(`/clauses?${p}`).then(setClauseRows).catch(() => {})
  }
  // Apply a server-returned document. `undoable` replaces the whole doc as a
  // single history step (so clause insert/swap/drop can be undone), otherwise it
  // resets content without touching the undo stack (load/restore).
  function applyServerDoc(docJSON, fieldsJSON, { undoable = false } = {}) {
    if (!editor || !docJSON) return
    if (undoable) {
      try {
        const { state, view } = editor
        const node = editor.schema.nodeFromJSON(docJSON)
        view.dispatch(state.tr.replaceWith(0, state.doc.content.size, node.content))
      } catch { editor.commands.setContent(docJSON, false) }
    } else {
      editor.commands.setContent(docJSON, false)
    }
    syncMergeFields(editor, fieldsJSON || {})
  }

  async function insertClause(body) {
    try {
      const d = await api.post(`/authoring/drafts/${id}/insert-clause`, body)
      applyServerDoc(d.document, d.fields, { undoable: true })
      setFields(d.fields || {}); fieldsRef.current = d.fields || {}
      revRef.current = d.rev || revRef.current
    } catch (e) { setError(e.message) }
  }

  // --- Drag-and-drop clause insertion (2.15) ---
  function onClauseDragStart(e, versionId) {
    e.dataTransfer.setData(CLAUSE_DND, JSON.stringify({ version_id: versionId }))
    e.dataTransfer.effectAllowed = 'copy'
    // The clauses panel is a persistent side panel, so it stays open during the
    // drag — no need to close/expose anything.
  }
  // Keep the ProseMirror drop handler pointed at the current insert closure.
  dndInsertRef.current = async (versionId, index) => {
    await insertClause({ version_id: versionId, index })
    setMessage(t('ws.clauseInserted'))
  }
  // Block index just after the caret's top-level block, so "Insert" drops the
  // clause at the cursor position rather than appending at the end.
  function cursorInsertIndex() {
    if (!editor) return undefined
    try { return editor.state.selection.$from.index(0) + 1 } catch { return undefined }
  }

  // Run the AI gap analysis and return its result (or null); poll the async job.
  async function fetchReview() {
    await api.post(`/authoring/drafts/${id}/review-async`)
    for (let i = 0; i < 120; i++) {
      const s = await api.get(`/authoring/drafts/${id}/review-status`)
      if (s.status === 'done') return s.result
      if (s.status === 'error') throw new Error(s.error || t('ws.reviewFailed'))
      await new Promise((r) => setTimeout(r, 500))
    }
    return null
  }
  async function runReview() {
    setReviewing(true); setError(null)
    try {
      const r = await fetchReview()
      if (r) { setReview(r); setMissing(r.missing || []) }
    } catch (e) { setError(e.message) }
    finally { setReviewing(false) }
  }
  async function runPlaybookCheck() {
    setCheckingPlaybook(true); setError(null)
    try { setDeviations(await api.get(`/authoring/drafts/${id}/deviations`)) }
    catch (e) { setError(e.message) }
    finally { setCheckingPlaybook(false) }
  }
  async function runAutoRedline() {
    setRedlining(true); setError(null)
    try {
      const r = await api.post(`/authoring/drafts/${id}/auto-redline`)
      const msg = !r.configured
        ? t('ws.noPlaybookConfigured')
        : r.proposed === 0
          ? t('ws.nothingToRedline')
          : t('ws.proposedEdits', { count: r.proposed })
      window.dispatchEvent(new CustomEvent('cms:toast', { detail: { message: msg, type: r.proposed ? 'success' : 'info' } }))
    } catch (e) { setError(e.message) }
    finally { setRedlining(false) }
  }

  async function runClauseMap() {
    setMapping(true); setError(null)
    try { setClauseMap(await api.get(`/authoring/drafts/${id}/clause-map`)) }
    catch (e) { setError(e.message) }
    finally { setMapping(false) }
  }
  // Silent refresh of the missing-clauses banner (4) — no modal.
  async function autoReview() {
    try { const r = await fetchReview(); if (r) setMissing(r.missing || []) } catch { /* banner only */ }
  }
  async function insertMissing(m) {
    await insertClause(m.suggested_version_id ? { version_id: m.suggested_version_id } : { clause_type: m.clause_type, text: `${m.clause_type}: [drafting required].` })
    autoReview()
  }
  async function insertAllCritical() {
    if (!review) return
    for (const m of review.missing.filter((x) => x.severity === 'Critical')) {
      await insertClause(m.suggested_version_id ? { version_id: m.suggested_version_id } : { clause_type: m.clause_type, text: `${m.clause_type}: [drafting required].` })
    }
    runReview()
  }

  async function markReviewed() {
    try {
      const d = await api.post(`/authoring/drafts/${id}/internal-review`)
      setDraft((cur) => ({ ...cur, internal_reviewed_at: d.internal_reviewed_at }))
      setMessage(t('ws.markedReviewed'))
    } catch (e) { setError(e.message) }
  }

  async function openShare() {
    setShareOpen(true)
    api.get(`/authoring/drafts/${id}/shares`).then(setShareLinks).catch(() => {})
  }
  async function createShare() {
    if (!share.email.trim()) return
    // Internal review is advisory — warn, but let the author proceed regardless.
    if (reviews.summary.pending > 0) {
      const go = await confirmDialog(
        t('ws.pendingReviewsConfirm', { count: reviews.summary.pending }),
        { title: t('ws.pendingReviewTitle'), confirmLabel: t('ws.sendAnyway') })
      if (!go) return
    }
    try {
      const r = await api.post(`/authoring/drafts/${id}/share`, {
        recipients: [{ email: share.email.trim(), name: share.name || null }],
        access: share.access, expires_days: Number(share.expires_days) || 14,
        due_days: share.due_days ? Number(share.due_days) : null,
        cover_message: share.cover_message || null, require_otp: share.require_otp,
      })
      setShareLinks((prev) => [...r.links, ...prev])
      setMessage(t('ws.sharedWith', { email: share.email, round: r.round_no }))
      setShare({ ...share, email: '', name: '' })
    } catch (e) { setError(e.message) }
  }
  async function revokeShare(linkId) {
    try { await api.post(`/authoring/shares/${linkId}/revoke`); api.get(`/authoring/drafts/${id}/shares`).then(setShareLinks) }
    catch (e) { setError(e.message) }
  }

  const loadReviews = useCallback(() => {
    api.get(`/authoring/drafts/${id}/review-requests`).then(setReviews).catch(() => {})
  }, [id])
  useEffect(() => { loadReviews() }, [loadReviews])

  function openReviewModal() {
    // Capture the currently highlighted text as the section under review.
    let excerpt = ''
    try {
      const { from, to } = editor.state.selection
      if (to > from) excerpt = editor.state.doc.textBetween(from, to, ' ').trim()
    } catch { /* no selection */ }
    setReviewExcerpt(excerpt)
    setReviewSel([]); setReviewNote(''); setReviewerFilter('')
    api.get('/authoring/reviewers').then(setReviewers).catch(() => {})
    setReviewOpen(true)
  }
  const visibleReviewers = useMemo(() => {
    const q = reviewerFilter.trim().toLowerCase()
    if (!q) return reviewers
    return reviewers.filter((r) => `${r.name} ${r.email}`.toLowerCase().includes(q))
  }, [reviewers, reviewerFilter])

  async function sendReview() {
    if (reviewSel.length === 0) return
    try {
      const res = await api.post(`/authoring/drafts/${id}/review-requests`, {
        reviewer_ids: reviewSel, excerpt: reviewExcerpt || null, note: reviewNote || null,
      })
      setReviews(res)
      setReviewOpen(false)
      setMessage(t('ws.sentForReview', { count: reviewSel.length }))
    } catch (e) { setError(e.message) }
  }
  async function completeReview(reqId, outcome) {
    const comment = await promptDialog(
      t(outcome === 'approved' ? 'ws.approvePrompt' : 'ws.changesPrompt'),
      { title: t(outcome === 'approved' ? 'ws.approveSection' : 'ws.requestChanges'),
        confirmLabel: t(outcome === 'approved' ? 'ws.approve' : 'ws.requestChanges'),
        required: outcome !== 'approved' })
    if (outcome !== 'approved' && !comment) return
    try {
      await api.post(`/authoring/review-requests/${reqId}/complete`, { outcome, comment: comment || null })
      loadReviews()
      setMessage(t('ws.reviewRecorded'))
    } catch (e) { setError(e.message) }
  }
  async function cancelReview(reqId) {
    if (!await confirmDialog(t('ws.cancelReviewConfirm'))) return
    try { await api.del(`/authoring/review-requests/${reqId}`); loadReviews() }
    catch (e) { setError(e.message) }
  }

  async function promote() {
    const name = prompt(t('ws.promptTemplateName'))
    if (!name) return
    try { await api.post(`/authoring/drafts/${id}/promote-template`, { name }); alert(t('ws.templateCreated')) }
    catch (e) { setError(e.message) }
  }

  async function openSign() {
    setSignOpen(true)
    api.get(`/esign/drafts/${id}/approvals`).then(setApprovals).catch(() => {})
    api.get(`/esign/drafts/${id}/envelope`).then(setEnvelope).catch(() => {})
    const f = fieldsRef.current
    const dept = departments.find((d) => String(d.id) === String(draft.department_id))
    if (dept && dept.default_signers && dept.default_signers.length) {
      // Pre-populate from the department's default signer roster.
      setSigners(dept.default_signers.map((s, i) => ({
        name: s.name || '', email: s.email || '', role: s.role || 'Signer', order: s.order || i + 1,
      })))
    } else {
      setSigners([
        { name: f.iks_signing_authority || '', email: '', role: 'Signer', order: 1 },
        { name: f.vendor_signing_authority || '', email: '', role: 'Signer', order: 2 },
      ])
    }
  }
  function exportDoc(kind) {
    const ext = kind === 'pdf' ? 'pdf' : 'docx'
    api.download(`/authoring/drafts/${id}/export.${ext}`, `${draft.title || 'contract'}.${ext}`).catch((e) => setError(e.message))
  }
  function exportTracked() {
    api.download(`/authoring/drafts/${id}/export-tracked.docx`, `${draft.title || 'contract'}-tracked.docx`).catch((e) => setError(e.message))
  }
  async function importTracked(fileInput) {
    const file = fileInput.files[0]
    if (!file) return
    setError(null)
    try {
      const fd = new FormData()
      fd.append('file', file)
      const r = await api.post(`/authoring/drafts/${id}/import-tracked?apply=true`, fd)
      window.dispatchEvent(new CustomEvent('cms:toast', { detail: { message: `Imported ${r.imported} change(s), applied ${r.applied}.`, type: 'success' } }))
      load()
    } catch (e) { setError(e.message) }
    finally { fileInput.value = '' }
  }

  // --- Internal comments ---
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [comments, setComments] = useState([])
  const [newComment, setNewComment] = useState('')
  function openComments() {
    setCommentsOpen(true)
    api.get(`/authoring/drafts/${id}/comments`).then(setComments).catch(() => {})
  }
  async function addComment() {
    if (!newComment.trim()) return
    try { await api.post(`/authoring/drafts/${id}/comments`, { body: newComment.trim() }); setNewComment(''); api.get(`/authoring/drafts/${id}/comments`).then(setComments) }
    catch (e) { setError(e.message) }
  }
  async function delComment(cid) {
    try { await api.del(`/authoring/comments/${cid}`); api.get(`/authoring/drafts/${id}/comments`).then(setComments) }
    catch (e) { setError(e.message) }
  }

  // --- References: defined terms + cross-references ---
  const [refsOpen, setRefsOpen] = useState(false)
  const [refs, setRefs] = useState(null)
  async function openReferences() {
    setRefsOpen(true); setRefs(null)
    try { await flush(); setRefs(await api.get(`/authoring/drafts/${id}/references`)) }
    catch (e) { setError(e.message) }
  }

  // --- Clause swap (with redline preview) ---
  // Blocks are derived by clauseBlocks() on demand; the state it replaced is gone.
  function clauseBlocks() {
    const doc = editor ? editor.getJSON() : draft.document
    const out = []
    ;(doc?.content || []).forEach((b, i) => {
      const vid = b.attrs?.clauseVersionId
      if (b.type === 'paragraph' && vid) out.push({ index: i, clauseType: b.attrs?.clauseType, versionId: vid })
    })
    return out
  }
  async function doSwap(blockIndex, versionId) {
    try {
      const res = await api.post(`/authoring/drafts/${id}/swap-clause`, { block_index: blockIndex, version_id: Number(versionId) })
      applyServerDoc(res.draft.document, res.draft.fields, { undoable: true })
      revRef.current = res.draft.rev || revRef.current
      setMessage(t('ws.clauseSwapped'))
    } catch (e) { setError(e.message) }
  }
  async function requestApproval(gate) {
    try { await api.post(`/esign/drafts/${id}/request-approval?gate=${gate}`); api.get(`/esign/drafts/${id}/approvals`).then(setApprovals) }
    catch (e) { setError(e.message) }
  }
  async function requestAllApprovals() {
    try { setApprovals(await api.post(`/esign/drafts/${id}/request-approvals`)) }
    catch (e) { setError(e.message) }
  }
  async function decideApproval(approvalId, status) {
    let reason = null
    if (status === 'REJECTED') { reason = prompt(t('ws.reasonPrompt')); if (!reason) return }
    try { await api.post(`/esign/approvals/${approvalId}/decide`, { status, reason }); api.get(`/esign/drafts/${id}/approvals`).then(setApprovals) }
    catch (e) { setError(e.message) }
  }
  async function sendForSignature() {
    try {
      await flush()
      const env = await api.post(`/esign/drafts/${id}/send`, {
        signers: signers.filter((s) => s.email.trim()),
        reminder_enabled: sendOpts.reminder_enabled,
        reminder_frequency_days: Number(sendOpts.reminder_frequency_days) || 3,
        expire_days: Number(sendOpts.expire_days) || 30,
        template_id: sendOpts.template_id.trim() || null,
      })
      setEnvelope(env); setMessage(t('ws.sentForSignature')); load()
    } catch (e) { setError(e.message) }
  }
  async function correctEnvelope() {
    try {
      const env = await api.post(`/esign/envelopes/${envelope.id}/correct`, {
        expire_days: Number(sendOpts.expire_days) || 30,
        reminder_enabled: sendOpts.reminder_enabled,
        reminder_frequency_days: Number(sendOpts.reminder_frequency_days) || 3,
      })
      setEnvelope(env); setMessage(t('ws.envelopeUpdated'))
    } catch (e) { setError(e.message) }
  }
  async function voidEnvelope() {
    const reason = prompt(t('ws.voidReason'))
    if (!reason) return
    try { await api.post(`/esign/envelopes/${envelope.id}/void?reason=${encodeURIComponent(reason)}`); openSign(); load() }
    catch (e) { setError(e.message) }
  }

  if (error && !draft) return <div className="error">{error}</div>
  if (!draft) return <p>Loading…</p>

  const finalized = draft.contract_id != null

  // Document outline (clause gutter): headings and clause-typed blocks with their
  // editor position, recomputed each render (useEditor re-renders on transactions).
  function buildOutline() {
    if (!editor) return []
    const items = []
    editor.state.doc.forEach((node, offset) => {
      const text = node.textContent
      if (node.type.name === 'heading') {
        items.push({ pos: offset + 1, label: text || t('ws.section'), kind: 'heading', level: node.attrs?.level || 2 })
      } else if (node.type.name === 'paragraph' && node.attrs?.clauseType) {
        items.push({ pos: offset + 1, label: node.attrs.clauseType, kind: 'clause' })
      }
    })
    return items
  }
  function gotoBlock(pos) {
    editor.chain().focus().setTextSelection(pos).scrollIntoView().run()
  }

  // Arrow keys move a divider that could otherwise only be dragged. Home and
  // End jump to the extremes, which is the convention for role="separator" and
  // saves a keyboard user forty presses.
  function dockResizeKey(e) {
    const step = e.shiftKey ? 40 : 10
    const at = dockWidthRef.current
    const to = { ArrowLeft: at - step, ArrowRight: at + step, Home: 220, End: 560 }[e.key]
    if (to === undefined) return
    e.preventDefault()
    setDockWidth(Math.min(560, Math.max(220, to)))
  }

  function splitResizeKey(e) {
    const step = e.shiftKey ? 10 : 2
    const to = { ArrowLeft: splitPct - step, ArrowRight: splitPct + step, Home: 20, End: 80 }[e.key]
    if (to === undefined) return
    e.preventDefault()
    setSplitPct(Math.min(80, Math.max(20, to)))
  }

  // Draggable divider for the clauses side panel width (1).
  function startDockResize(e) {
    e.preventDefault()
    const startX = e.clientX
    const startW = dockWidthRef.current
    const move = (ev) => setDockWidth(Math.min(560, Math.max(220, startW + (ev.clientX - startX))))
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      localStorage.setItem('cms_clauses_dock_w', String(Math.round(dockWidthRef.current)))
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  // Draggable divider between the document and fields panes (3.9).
  function startResize(e) {
    e.preventDefault()
    const move = (ev) => {
      const rect = splitRef.current?.getBoundingClientRect()
      if (!rect) return
      const pct = Math.min(80, Math.max(20, ((ev.clientX - rect.left) / rect.width) * 100))
      setSplitPct(pct)
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      localStorage.setItem('cms_authoring_split', String(Math.round(splitPctRef.current)))
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  return (
    <div className={fullscreen ? 'authoring-fullscreen' : ''}>
      <div className="toolbar">
        <button className="secondary" onClick={goBack} title={t('ws.backTitle')}>← {t('action.back')}</button>
        {/* The draft's own title. */}
        <h2 style={{ margin: 0 }} data-i18n="data">{draft.title}</h2>
        <span className={`badge ${status}`}>{t(`stage.${status}`)}</span>
        <span className="hint">{saving === 'saving' ? t('ws.saving') : saving === 'saved' ? t('ws.allSaved') : ''}</span>
        <span className="spacer" />
        {!finalized && (
          /* The status sent is the server's own value. */
          <select aria-label={t('ws.draftStatus')} value={status} onChange={(e) => changeStatus(e.target.value)}>
            {STATUSES.map((st) => <option key={st} value={st}>{t(`stage.${st}`)}</option>)}
          </select>
        )}
        <button className="secondary" onClick={() => editor && editor.chain().focus().undo().run()}
                disabled={finalized || !editor || !editor.can().undo()} title={t('ws.undoTitle')}>↶ {t('ws.undo')}</button>
        <button className="secondary" onClick={() => editor && editor.chain().focus().redo().run()}
                disabled={finalized || !editor || !editor.can().redo()} title={t('ws.redoTitle')}>↷ {t('ws.redo')}</button>
        <button className="secondary" onClick={saveNow} disabled={finalized} title={t('ws.saveTitle')}>💾 {t('ws.save')}</button>
        <button className={`secondary${clausePanel ? ' active' : ''}`} onClick={openClauses} disabled={finalized}>{t('ws.clauses')}</button>
        <button className="secondary" onClick={openComments}>{t('ws.comments')}</button>
        <button className="secondary" onClick={openReferences}>{t('ws.references')}</button>
        <button className="secondary" onClick={runReview} disabled={reviewing}>{reviewing ? t('ws.reviewing') : t('ws.reviewDraft')}</button>
        <button className="secondary" onClick={runPlaybookCheck} disabled={checkingPlaybook}
          title={t('ws.playbookTitle')}>
          {checkingPlaybook ? t('ws.checking') : t('ws.playbookCheck')}</button>
        <button className="secondary" onClick={runAutoRedline} disabled={finalized || redlining}
          title={t('ws.autoRedlineTitle')}>
          {redlining ? t('ws.drafting') : `✎ ${t('ws.autoRedline')}`}</button>
        <button className={`secondary${draft.origin === 'third_party' ? ' active' : ''}`} onClick={runClauseMap} disabled={mapping}
          title={t('ws.clauseMapTitle')}>
          {mapping ? t('ws.mapping') : t(draft.origin === 'third_party' ? 'ws.clauseMapCounterparty' : 'ws.clauseMap')}</button>
        <button className="secondary" onClick={openReviewModal} disabled={finalized}
          title={t('ws.sendReviewTitle')}>{t('ws.sendForReview')}</button>
        {reviews.summary.total > 0 && (
          <button className={`secondary${reviewsPanel ? ' active' : ''}`} onClick={() => setReviewsPanel((v) => !v)}
            title={t('ws.reviewsTitle')}>
            {t('ws.reviews')} {reviews.summary.pending > 0
              ? <span className="badge warn">{t('ws.pendingCount', { count: reviews.summary.pending })}</span>
              : <span className="badge VALIDATED">{t('ws.allDone')}</span>}
          </button>
        )}
        <button className="secondary" onClick={openShare} disabled={finalized}>{t('ws.shareWithVendor')}</button>
        <button className="secondary" onClick={openVersions}>{t('ws.history')}</button>
        <button className="secondary" onClick={() => exportDoc('docx')} title={t('ws.docxTitle')}>DOCX</button>
        <button className="secondary" onClick={() => exportDoc('pdf')} title={t('ws.pdfTitle')}>PDF</button>
        <button className="secondary" onClick={exportTracked} title={t('ws.trackedTitle')}>{t('ws.trackedDocx')}</button>
        <label className="btn secondary" style={{ margin: 0, cursor: finalized ? 'not-allowed' : 'pointer' }}
          title={t('ws.importRedlineTitle')}>
          {t('ws.importRedline')}
          <input type="file" accept=".docx" style={{ display: 'none' }} disabled={finalized}
            onChange={(e) => importTracked(e.target)} />
        </label>
        <button className="secondary" onClick={() => setPreview((pv) => !pv)}>{t(preview ? 'ws.edit' : 'ws.preview')}</button>
        <button className="secondary" onClick={() => setFullscreen((f) => !f)} title={t('ws.fullscreenTitle')}>⤢ {t(fullscreen ? 'ws.exitFullscreen' : 'ws.fullscreen')}</button>
        <button className="secondary" onClick={promote} disabled={finalized}>{t('ws.saveAsTemplate')}</button>
        {draft.vendor_accepted_at && <span className="badge VALIDATED" title={t('ws.vendorAcceptedTitle')}>✔ {t('ws.vendorAccepted')}</span>}
        <button className="secondary" onClick={openSign} disabled={finalized}>{t('ws.sendForSignature')}</button>
        <button className="danger" onClick={cancelDraft} disabled={finalized} title={t('ws.discardTitle')}>{t('action.cancel')}</button>
        <button onClick={finalize} disabled={finalized || !draft.signed}
          title={t(draft.signed ? 'ws.finalizeReady' : 'ws.finalizeNotReady')}>
          {finalized ? t('ws.toContract', { sr: draft.contract_id }) : t('ws.finalize')}
        </button>
      </div>
      {error && <div className="error">{error}</div>}
      {message && (
        <div className="success" role="status">
          {message}
          <button type="button" className="as-button" aria-label={t('ws.dismissMessage')}
                  style={{ marginLeft: 10, fontWeight: 700 }} onClick={() => setMessage(null)}>×</button>
        </div>
      )}
      {finalized && <div className="success">{t('ws.finalized', { sr: draft.contract_id })}</div>}

      {Array.isArray(draft.stages) && (
        <div className="stage-stepper" title={t('ws.workflowTitle')}>
          {draft.stages.map((_stage, i) => (
            <span key={i} className={`stage-step${i < draft.stage_index ? ' done' : i === draft.stage_index ? ' current' : ''}`}>
              {i + 1}. {stageLabel(draft.stages, i, t)}
            </span>
          ))}
        </div>
      )}

      <div className="authoring-layout">
      {clausePanel && (
        <aside className="clauses-dock card" style={{ flex: `0 0 ${dockWidth}px` }}>
          <div className="toolbar" style={{ margin: '0 0 6px' }}>
            <strong>{t('ws.clauses')}</strong>
            <span className="spacer" />
            <button className="secondary" aria-label={t('ws.hideClauses')} title={t('ws.hide')} onClick={() => setClausePanel(false)}>×</button>
          </div>
          <p className="hint" style={{ marginTop: 0 }}>{t('ws.dragHint')}</p>
          {clauseBlocks().length > 0 && (
            <div className="card" style={{ background: '#f7fafc', padding: 8 }}>
              <strong>{t('ws.swapClause')}</strong>
              <table className="grid" style={{ marginTop: 6 }}>
                <tbody>
                  {clauseBlocks().map((b) => (
                    <tr key={b.index}>
                      <td>{b.clauseType || t('ws.clause')} <span className="hint">{t('ws.block', { index: b.index })}</span></td>
                      <td>
                        <select aria-label={t('ws.swapTo')} defaultValue="" onChange={async (e) => { if (e.target.value && await confirmDialog(t('ws.swapConfirm'))) doSwap(b.index, e.target.value) }}>
                          <option value="">{t('ws.swapTo')}</option>
                          {clauseRows.filter((v) => v.clause_type === b.clauseType).map((v) => (
                            <option key={v.id} value={v.id}>{t('ws.versionUsed', { label: v.label, count: v.usage_count })}</option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="toolbar" style={{ margin: '8px 0' }}>
            {/* Clause type names are the taxonomy's own values, not labels. */}
            <select aria-label={t('ws.typesFilter')} value={clauseType} onChange={(e) => loadClauses(e.target.value)} style={{ width: '100%' }}>
              <option value="">{t('ws.allTypesMostUsed')}</option>
              {taxonomy.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
            </select>
          </div>
          <div className="clauses-dock-list">
            {clauseRows.map((v) => (
              <div key={v.id} className="clause-dock-item" draggable onDragStart={(e) => onClauseDragStart(e, v.id)}
                   title={v.text || t('ws.dragOrInsert')}>
                <div className="clause-dock-head">
                  <span className="grip" aria-hidden>⠿</span>
                  <strong>{clauseTypeLabel(v.clause_type, t)}</strong> <span className="hint" data-i18n="data">{v.label}</span>
                  <span className="spacer" />
                  <button className="secondary" style={{ padding: '1px 8px' }} onClick={() => insertClause({ version_id: v.id, index: cursorInsertIndex() })}>{t('ws.insertAtCursor')}</button>
                </div>
                <div className="clause-dock-meta">
                  <span className={`riskbadge ${v.risk_posture}`}>{t(`riskPosture.${v.risk_posture}`)}</span>
                  <span className="hint">{t('ws.statusUsed', { status: t(`clauseStatus.${v.status}`), count: v.usage_count })}</span>
                </div>
              </div>
            ))}
            {clauseRows.length === 0 && <p className="hint">{t('ws.noClauses')}</p>}
          </div>
        </aside>
      )}
      {clausePanel && (
        // ARIA defines a focusable separator as a widget — the window-splitter
        // pattern — so the handlers below belong on it. The rule treats every
        // separator as scenery, which is true only of the ones with no tabindex.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
        <div className="split-resizer" role="separator" tabIndex={0}
             aria-orientation="vertical" aria-label={t('ws.resizeClauses')}
             aria-valuenow={Math.round(dockWidth)} aria-valuemin={220} aria-valuemax={560}
             onMouseDown={startDockResize} onKeyDown={dockResizeKey}
             title={t('ws.resizeClausesTitle')} />
      )}
      <div className="authoring-main">
      <div ref={splitRef} className={`authoring-split collapse-${collapse}`}
           style={collapse ? undefined : { gridTemplateColumns: `${splitPct}% 8px minmax(0,1fr)`, gap: 0 }}>
        <div className="pane doc-pane">
          <div className="toolbar" style={{ margin: '0 0 8px' }}>
            <strong>{t('ws.document')}</strong>
            {editor && !finalized && !preview && <EditorToolbar editor={editor} />}
            <span className="hint">{t('ws.documentHint')}</span>
            <span className="spacer" />
            <button className={`secondary${showOutline ? ' active' : ''}`} title={t('ws.outlineTitle')} onClick={() => setShowOutline((o) => !o)}>☰ {t('ws.outline')}</button>
            <button className="secondary" title={t('ws.collapseFieldsTitle')} aria-label={t('ws.collapseFieldsTitle')} onClick={() => setCollapse(collapse === 'right' ? '' : 'right')}>⇥</button>
          </div>
          {missing.length > 0 && !finalized && (
            <div className="missing-banner">
              <span className="missing-title">{t('ws.missingBanner', { count: missing.length })}</span>
              {missing.map((m) => (
                <button key={m.clause_type} className={`missing-chip sev-${(m.severity || '').toLowerCase()}`}
                        title={m.rationale || t('ws.clickToInsert')} onClick={() => insertMissing(m)}>
                  + {clauseTypeLabel(m.clause_type, t)}
                </button>
              ))}
              <span className="spacer" />
              <button className="secondary" style={{ padding: '1px 8px' }} onClick={autoReview} title={t('ws.rescan')} aria-label={t('ws.rescan')}>↻</button>
            </div>
          )}
          <div className="doc-with-gutter">
            {showOutline && (
              <div className="clause-gutter">
                <div className="hint" style={{ padding: '4px 6px' }}>{t('ws.outline')}</div>
                {buildOutline().map((it, i) => (
                  <button key={i} type="button" className={`as-button gutter-item ${it.kind}`}
                       style={{ paddingLeft: 6 + (it.level ? (it.level - 1) * 8 : 8), display: 'block', width: '100%' }}
                       onClick={() => gotoBlock(it.pos)} title={it.label}>
                    {it.kind === 'clause' ? '§ ' : ''}{it.label}
                  </button>
                ))}
                {buildOutline().length === 0 && <div className="hint" style={{ padding: 6 }}>{t('ws.noSections')}</div>}
              </div>
            )}
            <div className={`doc-surface${preview ? ' preview' : ''}`} style={{ flex: 1 }}>
              {/* Drafting happens on the business unit's paper, so the author
                  can see where the letterhead leaves room for the text. */}
              <LetterheadPaper businessUnit={fields.location}>
                <EditorContent editor={editor} />
              </LetterheadPaper>
            </div>
          </div>
        </div>

        {!collapse && (
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <div className="split-resizer" role="separator" tabIndex={0}
               aria-orientation="vertical" aria-label={t('ws.resizePanes')}
               aria-valuenow={Math.round(splitPct)} aria-valuemin={20} aria-valuemax={80}
               onMouseDown={startResize} onKeyDown={splitResizeKey}
               title={t('ws.resizePanesTitle')} />
        )}

        <div className="pane fields-pane">
          <div className="toolbar" style={{ margin: '0 0 8px' }}>
            <strong>{t('ws.dataFields')}</strong>
            <span className="spacer" />
            <button className="secondary" title={t('ws.collapseDocumentTitle')} aria-label={t('ws.collapseDocumentTitle')} onClick={() => setCollapse(collapse === 'left' ? '' : 'left')}>⇤</button>
          </div>
          <fieldset disabled={finalized} style={{ border: 0, padding: 0, margin: 0 }}>
            <label htmlFor="fld-signing_entity">{t('field.signing_entity')}</label>
            <input id="fld-signing_entity" value={fields.signing_entity || ''} onChange={(e) => setField('signing_entity', e.target.value)} />

            <span className="field-label" id="counterparty-label">{t('ws.counterparty')}</span>
            <div role="group" aria-labelledby="counterparty-label" id="fld-vendor"><VendorPicker value={draft.vendor_id} rawName={fields.vendor} onPick={onVendor} onCreate={(name) => onVendor({ id: 'new', name })} /></div>

            <label htmlFor="fld-department">{t('field.department_id')}</label>
            <select id="fld-department" value={draft.department_id || ''} onChange={(e) => onDepartment(e.target.value)}>
              <option value="">{t('common.select')}</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>

            {FIELDS.map(([key, kind]) => (
              <div key={key}>
                <label htmlFor={`fld-${key}`}>{t(`field.${key}`)}{['contract_value', 'contract_tenure'].includes(key) && fields[`${key}_in_words`] ? <span className="hint"> · {fields[`${key}_in_words`]}</span> : null}{locked(key) ? <span className="hint" title={t('ws.legalOnly')}> · {t('ws.legalLock')}</span> : null}</label>
                {kind === 'area'
                  ? <textarea id={`fld-${key}`} rows={2} value={fields[key] || ''} disabled={locked(key)} onChange={(e) => setField(key, e.target.value)} />
                  : kind === 'bool'
                  ? <select id={`fld-${key}`} disabled={locked(key)}
                      value={fields[key] === true ? 'yes' : fields[key] === false ? 'no' : ''}
                      onChange={(e) => setField(key, e.target.value === '' ? null : e.target.value === 'yes')}>
                      <option value="">{t('customFields.notSet')}</option>
                      <option value="yes">{t('common.yes')}</option>
                      <option value="no">{t('common.no')}</option>
                    </select>
                  : <input id={`fld-${key}`} type={kind === 'number' ? 'number' : kind === 'date' ? 'date' : 'text'} disabled={locked(key)}
                      value={fields[key] ?? ''} onChange={(e) => setField(key, kind === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value)} />}
              </div>
            ))}

            <div style={{ marginTop: 14, borderTop: '1px solid #e6ebf0', paddingTop: 10 }}>
              <div className="toolbar" style={{ margin: 0 }}>
                <strong>{t('ws.lineItems')}</strong>
                <span className="hint">{t('ws.lineItemsHint')}</span>
                <span className="spacer" />
                <button type="button" className="secondary" onClick={addLineItem}>+ {t('action.add')}</button>
              </div>
              {lineItems().length > 0 && (
                <table className="grid" style={{ marginTop: 6 }}>
                  <thead><tr><th>{t('contractForm.colItem')}</th><th>{t('contractForm.colUnit')}</th>
                    <th>{t('contractForm.colQty')}</th><th>{t('ws.colRate')}</th>
                    <th>{t('contractForm.colAmount')}</th><th /></tr></thead>
                  <tbody>
                    {lineItems().map((r, i) => (
                      <tr key={i}>
                        {/* The column header names the field but a screen
                            reader announcing a cell does not read it, so each
                            box says which row it belongs to as well. */}
                        <td><input aria-label={t('ws.itemLine', { n: i + 1 })} value={r.item ?? ''} onChange={(e) => updateLineItem(i, 'item', e.target.value)} /></td>
                        <td><input aria-label={t('ws.unitLine', { n: i + 1 })} style={{ width: 56 }} value={r.unit ?? ''} onChange={(e) => updateLineItem(i, 'unit', e.target.value)} /></td>
                        <td><input aria-label={t('ws.quantityLine', { n: i + 1 })} style={{ width: 60 }} type="number" value={r.quantity ?? ''} onChange={(e) => updateLineItem(i, 'quantity', e.target.value === '' ? '' : Number(e.target.value))} /></td>
                        <td><input aria-label={t('ws.rateLine', { n: i + 1 })} style={{ width: 80 }} type="number" value={r.unit_rate ?? ''} onChange={(e) => updateLineItem(i, 'unit_rate', e.target.value === '' ? '' : Number(e.target.value))} /></td>
                        <td><input aria-label={t('ws.amountLine', { n: i + 1 })} style={{ width: 90 }} type="number" value={r.amount ?? ''} onChange={(e) => updateLineItem(i, 'amount', e.target.value === '' ? '' : Number(e.target.value))} /></td>
                        <td><button type="button" className="danger" aria-label={t('ws.removeLine', { n: i + 1 })} style={{ padding: '2px 8px' }} onClick={() => removeLineItem(i)}>×</button></td>
                      </tr>
                    ))}
                    <tr><td colSpan="4" style={{ textAlign: 'right', fontWeight: 600 }}>{t('ws.total')}</td><td style={{ fontWeight: 600 }}>{fmt.number(lineItemsTotal)}</td><td /></tr>
                  </tbody>
                </table>
              )}
              {lineItems().length === 0 && <p className="hint">{t('ws.noLineItems')}</p>}
            </div>

            <div style={{ marginTop: 14, borderTop: '1px solid #e6ebf0', paddingTop: 10 }}>
              <strong>{t('detail.tags')}</strong>
              <span className="hint"> {t('ws.tagsHint')}</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                {/* Tag names are whatever an administrator typed. */}
                {allTags.map((tag) => (
                  <button type="button" key={tag.id} onClick={() => toggleTag(tag.id)}
                          className={`badge ${tagIds().includes(tag.id) ? 'VALIDATED' : ''}`}
                          style={{ cursor: 'pointer', border: tagIds().includes(tag.id) ? '1px solid #1c6b31' : '1px solid #ccc', background: tagIds().includes(tag.id) ? undefined : '#f3f5f8' }}>
                    {tag.name}
                  </button>
                ))}
                {allTags.length === 0 && <span className="hint">{t('ws.noTags')}</span>}
              </div>
            </div>

            <div style={{ marginTop: 14, borderTop: '1px solid #e6ebf0', paddingTop: 10 }}>
              <div className="toolbar" style={{ margin: 0 }}>
                <strong>{t('ws.attachments')}</strong>
                <span className="hint">{t('ws.attachmentsHint')}</span>
                <span className="spacer" />
                <label className="btn secondary" style={{ cursor: 'pointer', margin: 0 }}>
                  + {t('ws.upload')}
                  <input type="file" accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.txt,.png,.jpg,.jpeg,.tif,.tiff" style={{ display: 'none' }} onChange={(e) => { uploadAttachment(e.target.files[0]); e.target.value = '' }} />
                </label>
              </div>
              {attachments.map((a) => (
                <div key={a.id} className="snippet" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <button type="button" className="as-button"
                          style={{ color: 'var(--accent, #1259a7)', textDecoration: 'underline' }}
                          onClick={() => api.download(`/authoring/drafts/${id}/attachments/${a.id}/file`, a.filename).catch((err) => setError(err.message))}>
                    {a.filename}
                  </button>
                  <span><span className="hint">{t('ws.kilobytes', { kind: a.kind, kb: Math.round((a.size_bytes || 0) / 1024) })}</span>
                    {!finalized && <button type="button" className="danger" aria-label={t('action.delete')} style={{ padding: '2px 8px', marginLeft: 8 }} onClick={() => removeAttachment(a.id)}>×</button>}</span>
                </div>
              ))}
              {attachments.length === 0 && <p className="hint">{t('ws.noAttachments')}</p>}
            </div>
          </fieldset>
        </div>
      </div>
      </div>
      </div>

      {signOpen && (
        <Modal onClose={() => setSignOpen(false)} role="dialog" style={{ maxWidth: 640 }}>
            <h3>{t('ws.sendForSignature')}</h3>
            {approvals && approvals.required.length > 0 && (
              <div className="card" style={{ background: approvals.satisfied ? '#f2f8f2' : '#fff6f4' }}>
                <div className="toolbar" style={{ margin: 0 }}>
                  <strong>{t('ws.approvalWorkflow')}</strong>
                  <span className="spacer" />
                  {!approvals.required.every((g) => g.requested) && (
                    <button className="secondary" onClick={requestAllApprovals}>{t('ws.requestAll')}</button>
                  )}
                </div>
                <table className="grid" style={{ marginTop: 6 }}>
                  <tbody>
                    {approvals.required.map((g) => (
                      <tr key={g.gate}>
                        <td>
                          {g.order != null && <span className="hint" style={{ marginRight: 6 }}>#{g.order}</span>}
                          {g.name || g.gate}
                          {g.approver_role && <span className="hint"> · {g.approver_role.toLowerCase()}</span>}
                          {!g.active && g.status === 'PENDING' && <span className="hint"> {t('ws.waitingEarlier')}</span>}
                          {/* Only the two bases that differ from what a reader
                              assumes. Saying "decided by Legal" on every Legal
                              gate is noise that would hide these two. */}
                          {g.decided_basis === 'admin' && (
                            <div className="hint">{t('ws.decidedAsAdmin')}</div>
                          )}
                          {g.decided_basis === 'delegation' && g.decided_on_behalf_of && (
                            <div className="hint">{t('ws.decidedOnBehalfOf', { name: g.decided_on_behalf_of })}</div>
                          )}
                        </td>
                        <td><span className={`badge ${g.status === 'APPROVED' ? 'VALIDATED' : g.status === 'REJECTED' ? 'REJECTED' : 'PENDING_VALIDATION'}`}>{t(`approvalStatus.${g.status}`)}</span></td>
                        <td>
                          {g.status === 'PENDING' && !g.approval_id && <button className="secondary" onClick={() => requestApproval(g.gate)}>{t('ws.request')}</button>}
                          {g.status === 'PENDING' && g.approval_id && <>
                            <button className="secondary" disabled={!g.active} title={g.active ? '' : t('ws.earlierFirst')} onClick={() => decideApproval(g.approval_id, 'APPROVED')}>{t('ws.approve')}</button>
                            <button className="danger" onClick={() => decideApproval(g.approval_id, 'REJECTED')}>{t('ws.reject')}</button>
                          </>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {envelope && !['VOIDED', 'DECLINED'].includes(envelope.status) ? (
              <div className="card">
                <p>{t('ws.envelope')} <span className="badge">{t(`esign.${envelope.status}`)}</span> <span className="hint">{envelope.external_id}</span></p>
                <ul>{envelope.events.map((ev, i) => <li key={i} className="hint">{ev.event_type} {ev.recipient ? `· ${ev.recipient}` : ''} {ev.status ? `· ${ev.status}` : ''}</li>)}</ul>
                {envelope.options && (envelope.options.expire_days || envelope.options.reminder_enabled !== undefined) && (
                  <p className="hint">
                    {envelope.options.reminder_enabled
                      ? t('ws.remindersEvery', { days: envelope.options.reminder_frequency_days, expires: envelope.options.expire_days })
                      : t('ws.remindersOff', { expires: envelope.options.expire_days })}
                    {envelope.options.template_id ? t('ws.envelopeTemplate', { id: envelope.options.template_id }) : ''}
                  </p>
                )}
                {!['COMPLETED', 'VOIDED', 'DECLINED'].includes(envelope.status) && <button className="secondary" onClick={correctEnvelope}>{t('ws.updateReminders')}</button>}
                {envelope.status !== 'COMPLETED' && <button className="danger" onClick={voidEnvelope}>{t('ws.voidEnvelope')}</button>}
                {(envelope.signed_pdf || envelope.certificate) && (
                  <div className="toolbar" style={{ marginTop: 6 }}>
                    {envelope.signed_pdf && <a className="btn secondary" href={`/api/esign/envelopes/${envelope.id}/signed.pdf`} target="_blank" rel="noreferrer">{t('ws.signedPdf')}</a>}
                    {envelope.certificate && <a className="btn secondary" href={`/api/esign/envelopes/${envelope.id}/certificate.pdf`} target="_blank" rel="noreferrer">{t('ws.certificate')}</a>}
                  </div>
                )}
                {envelope.contract_id && <p className="success">{t('ws.executed', { sr: envelope.contract_id })}</p>}
              </div>
            ) : (
              <>
                <p className="hint">{t('ws.signersHint')}</p>
                {signers.map((s, i) => (
                  <div className="toolbar" key={i} style={{ margin: '4px 0' }}>
                    <input placeholder={t('ws.signerName')} aria-label={t('ws.signerName')} value={s.name} onChange={(e) => setSigners(signers.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} />
                    <input placeholder={t('ws.signerEmail')} aria-label={t('ws.signerEmail')} value={s.email} onChange={(e) => setSigners(signers.map((x, j) => j === i ? { ...x, email: e.target.value } : x))} />
                    {/* The role sent is the provider's own value. */}
                    <select aria-label={t('ws.signerRole')} value={s.role} onChange={(e) => setSigners(signers.map((x, j) => j === i ? { ...x, role: e.target.value } : x))}>
                      {SIGNER_ROLES.map((role) => <option key={role} value={role}>{t(`signerRole.${role}`)}</option>)}
                    </select>
                  </div>
                ))}
                <div className="card" style={{ background: '#f7fafc', marginTop: 8 }}>
                  <strong>{t('ws.deliveryOptions')}</strong>
                  <div className="split" style={{ marginTop: 6 }}>
                    <div className="pane">
                      <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontWeight: 400 }}>
                        <input type="checkbox" style={{ width: 'auto' }} checked={sendOpts.reminder_enabled} onChange={(e) => setSendOpts({ ...sendOpts, reminder_enabled: e.target.checked })} /> {t('ws.sendReminders')}
                      </label>
                      <label htmlFor="authoringworkspace-reminder-every-days">{t('ws.reminderEvery')}</label>
                      <input id="authoringworkspace-reminder-every-days" type="number" value={sendOpts.reminder_frequency_days} onChange={(e) => setSendOpts({ ...sendOpts, reminder_frequency_days: e.target.value })} disabled={!sendOpts.reminder_enabled} />
                    </div>
                    <div className="pane">
                      <label htmlFor="authoringworkspace-expires-after-days">{t('ws.expiresAfter')}</label>
                      <input id="authoringworkspace-expires-after-days" type="number" value={sendOpts.expire_days} onChange={(e) => setSendOpts({ ...sendOpts, expire_days: e.target.value })} />
                      <label htmlFor="authoringworkspace-docusign-template-id-optional">{t('ws.templateId')}</label>
                      <input id="authoringworkspace-docusign-template-id-optional" value={sendOpts.template_id} onChange={(e) => setSendOpts({ ...sendOpts, template_id: e.target.value })} placeholder={t('ws.templateIdPlaceholder')} />
                    </div>
                  </div>
                </div>
                <div className="toolbar" style={{ marginTop: 10 }}>
                  <button onClick={sendForSignature} disabled={approvals && !approvals.satisfied}>{t('ws.send')}</button>
                  <button className="secondary" onClick={() => setSignOpen(false)}>{t('action.cancel')}</button>
                  {approvals && !approvals.satisfied && <span className="hint">{t('ws.approvalsRequired')}</span>}
                </div>
              </>
            )}
        </Modal>
      )}

      {reviewOpen && (
        <Modal onClose={() => setReviewOpen(false)} role="dialog" style={{ maxWidth: 560 }}>
            <h3>{t('ws.sendInternalReview')}</h3>
            <p className="hint">{t('ws.reviewIntro')}</p>
            <span className="field-label">{t('ws.sectionUnderReview')}</span>
            {reviewExcerpt
              ? <blockquote className="review-excerpt">{reviewExcerpt}</blockquote>
              : <p className="hint">{t('ws.noSelection')}</p>}
            <span className="field-label" id="reviewers-label">{t('ws.reviewers')}</span>
            <div role="group" aria-labelledby="reviewers-label" className="reviewer-list">
              {reviewers.length === 0 && <p className="hint">{t('ws.noReviewers')}</p>}
              <input placeholder={t('ws.filterByName')} aria-label={t('ws.filterByName')} value={reviewerFilter} style={{ marginBottom: 6 }}
                onChange={(e) => setReviewerFilter(e.target.value)} />
              {visibleReviewers.map((r) => (
                <label key={r.id} className="reviewer-row">
                  <input type="checkbox" style={{ width: 'auto' }} checked={reviewSel.includes(r.id)}
                    onChange={() => setReviewSel((s) => s.includes(r.id) ? s.filter((x) => x !== r.id) : [...s, r.id])} />
                  {r.name} <span className="hint">· {t(`role.${r.role}`)}</span>
                </label>
              ))}
            </div>
            <label htmlFor="authoringworkspace-note-to-reviewers-optional">{t('ws.noteToReviewers')}</label>
            <textarea id="authoringworkspace-note-to-reviewers-optional" rows={2} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)}
              placeholder={t('ws.notePlaceholder')} />
            <div className="toolbar" style={{ marginTop: 12 }}>
              <button disabled={reviewSel.length === 0} onClick={sendReview}>{t('ws.sendToReviewers', { count: reviewSel.length })}</button>
              <button className="secondary" onClick={() => setReviewOpen(false)}>{t('action.cancel')}</button>
            </div>
        </Modal>
      )}

      {reviewsPanel && (
        <Modal onClose={() => setReviewsPanel(false)} role="dialog" style={{ maxWidth: 720 }}>
            <h3>{t('ws.reviewsTitle')}</h3>
            <p className="hint">{t('ws.reviewSummary', {
              reviewed: reviews.summary.reviewed, total: reviews.summary.total,
              pending: reviews.summary.pending,
            })}</p>
            {reviews.requests.length === 0 && <p>{t('ws.noReviewRequests')}</p>}
            {reviews.requests.map((r) => {
              const mine = user && r.reviewer_id === user.id
              return (
                <div key={r.id} className="review-card">
                  <div className="toolbar" style={{ margin: 0 }}>
                    <strong>{r.reviewer_name}</strong>
                    {r.status === 'pending'
                      ? <span className="badge warn">{t('approvalStatus.PENDING')}</span>
                      : <span className={`badge ${r.outcome === 'approved' ? 'VALIDATED' : 'REJECTED'}`}>
                          {t(r.outcome === 'approved' ? 'approvalStatus.APPROVED' : 'ws.changesRequested')}</span>}
                    <span className="spacer" />
                    {r.status === 'pending' && <button className="secondary" onClick={() => cancelReview(r.id)}>{t('action.cancel')}</button>}
                  </div>
                  {r.excerpt && <blockquote className="review-excerpt">{r.excerpt}</blockquote>}
                  {r.note && <p className="hint">{t('ws.reviewNote', { note: r.note })}</p>}
                  {r.reviewer_comment && <p><b>{t('ws.reviewerSaid')}</b> {r.reviewer_comment}</p>}
                  {mine && r.status === 'pending' && (
                    <div className="toolbar" style={{ marginTop: 6 }}>
                      <button onClick={() => completeReview(r.id, 'approved')}>{t('ws.approveSection')}</button>
                      <button className="danger" onClick={() => completeReview(r.id, 'changes_requested')}>{t('ws.requestChanges')}</button>
                    </div>
                  )}
                </div>
              )
            })}
            <div className="toolbar" style={{ marginTop: 12 }}>
              <button className="secondary" onClick={() => setReviewsPanel(false)}>{t('action.close')}</button>
            </div>
        </Modal>
      )}

      {shareOpen && (
        <Modal onClose={() => setShareOpen(false)} role="dialog" style={{ maxWidth: 640 }}>
            <h3>{t('ws.shareTitle')}</h3>
            <p className="hint">{t('ws.shareIntro')}</p>
            {draft.internal_reviewed_at ? (
              <p className="hint">{t('ws.signedOffOn', { date: fmt.date(draft.internal_reviewed_at) })}</p>
            ) : (
              <div className="toolbar" style={{ margin: '0 0 10px' }}>
                <span className="hint" style={{ flex: 1 }}>{t('ws.notSignedOff')}</span>
                <button className="secondary" onClick={markReviewed}>{t('ws.markReviewed')}</button>
              </div>
            )}
            <div className="split">
              <div className="pane">
                <label htmlFor="authoringworkspace-recipient-email">{t('ws.recipientEmail')}</label>
                <input id="authoringworkspace-recipient-email" value={share.email} onChange={(e) => setShare({ ...share, email: e.target.value })} />
                <label htmlFor="authoringworkspace-recipient-name">{t('ws.recipientName')}</label>
                <input id="authoringworkspace-recipient-name" value={share.name} onChange={(e) => setShare({ ...share, name: e.target.value })} />
                <label htmlFor="authoringworkspace-access-level">{t('ws.accessLevel')}</label>
                {/* The access level sent is the server's own value. */}
                <select id="authoringworkspace-access-level" value={share.access} onChange={(e) => setShare({ ...share, access: e.target.value })}>
                  {SHARE_ACCESS.map((a) => <option key={a} value={a}>{t(`shareAccess.${a}`)}</option>)}
                </select>
              </div>
              <div className="pane">
                <label htmlFor="authoringworkspace-expires-in-days">{t('ws.expiresIn')}</label>
                <input id="authoringworkspace-expires-in-days" type="number" value={share.expires_days} onChange={(e) => setShare({ ...share, expires_days: e.target.value })} />
                <label htmlFor="authoringworkspace-response-due-in-days">{t('ws.responseDue')}</label>
                <input id="authoringworkspace-response-due-in-days" type="number" value={share.due_days} onChange={(e) => setShare({ ...share, due_days: e.target.value })} />
                <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontWeight: 400, marginTop: 12 }}>
                  <input type="checkbox" style={{ width: 'auto' }} checked={share.require_otp} onChange={(e) => setShare({ ...share, require_otp: e.target.checked })} /> {t('ws.requireOtp')}
                </label>
              </div>
            </div>
            <label htmlFor="authoringworkspace-cover-message">{t('ws.coverMessage')}</label>
            <textarea id="authoringworkspace-cover-message" rows={2} value={share.cover_message} onChange={(e) => setShare({ ...share, cover_message: e.target.value })} />
            <div className="toolbar" style={{ marginTop: 10 }}>
              <button onClick={createShare} disabled={!share.email.trim()}>{t('ws.createLink')}</button>
              <button className="secondary" onClick={() => setShareOpen(false)}>{t('action.close')}</button>
            </div>
            {shareLinks.length > 0 && (
              <>
                <h4>{t('ws.shareLinks')}</h4>
                <table className="grid">
                  <thead><tr><th>{t('ws.colRecipient')}</th><th>{t('ws.colAccess')}</th>
                    <th>{t('detail.colStatus')}</th><th>{t('ws.colOpens')}</th>
                    <th>{t('ws.colLink')}</th><th /></tr></thead>
                  <tbody>
                    {shareLinks.map((l) => (
                      <tr key={l.id}>
                        <td>{l.recipient_email}</td><td>{t(`shareAccess.${l.access}`)}</td>
                        <td>{l.revoked ? <span className="badge REJECTED">{t('ws.revoked')}</span> : l.valid ? <span className="badge VALIDATED">{t('ws.active')}</span> : <span className="badge warn">{l.invalid_reason}</span>}</td>
                        <td>{l.open_count || 0}</td>
                        <td>{!l.revoked && l.valid ? <a href={`/vendor/${l.token}`} target="_blank" rel="noreferrer">{t('ws.openLink')}</a> : '—'}</td>
                        <td>{!l.revoked && <button className="danger" onClick={() => revokeShare(l.id)}>{t('ws.revoke')}</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
        </Modal>
      )}

      {commentsOpen && (
        <Modal onClose={() => setCommentsOpen(false)} role="dialog" style={{ maxWidth: 560 }}>
            <h3>{t('ws.internalComments')} <span className="hint">{t('ws.internalCommentsHint')}</span></h3>
            {comments.map((c) => (
              <div key={c.id} className="snippet" style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>{c.body} <span className="hint">— {c.author || t('ws.someone')} · {c.created_at ? fmt.dateTime(c.created_at) : ''}</span></span>
                {!finalized && <button className="danger" aria-label={t('action.delete')} style={{ padding: '2px 8px' }} onClick={() => delComment(c.id)}>×</button>}
              </div>
            ))}
            {comments.length === 0 && <p className="hint">{t('ws.noComments')}</p>}
            {!finalized && (
              <div style={{ marginTop: 10 }}>
                <textarea rows={4} placeholder={t('ws.addNote')} aria-label={t('ws.addNote')} value={newComment}
                  onChange={(e) => setNewComment(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' }} />
                <div className="toolbar" style={{ marginTop: 6 }}>
                  <button onClick={addComment} disabled={!newComment.trim()}>{t('action.add')}</button>
                </div>
              </div>
            )}
            <div className="toolbar" style={{ marginTop: 8 }}><button className="secondary" onClick={() => setCommentsOpen(false)}>{t('action.close')}</button></div>
        </Modal>
      )}

      {refsOpen && (
        <Modal onClose={() => setRefsOpen(false)} role="dialog" style={{ maxWidth: 640 }}>
            <h3>{t('ws.definedTerms')}</h3>
            {!refs && <p className="hint">{t('ws.analysing')}</p>}
            {refs && (
              <>
                {refs.issues.length > 0 && (
                  <div className="card" style={{ background: '#fff6f4' }}>
                    <strong>{t('ws.issues', { count: refs.issues.length })}</strong>
                    <ul>{refs.issues.map((i, k) => <li key={k} className="hint" style={{ color: '#b5361f' }}>{i}</li>)}</ul>
                  </div>
                )}
                <div className="split">
                  <div className="pane">
                    <h4>{t('ws.definedTermsCount', { count: refs.defined_terms.length })}</h4>
                    {refs.defined_terms.length === 0 && <p className="hint">{t('ws.noneDetected')}</p>}
                    {refs.defined_terms.map((term) => (
                      <div key={term.term} className="snippet">
                        <strong>{term.term}</strong> <span className="hint">{t('ws.occurrences', { count: term.occurrences })}</span>
                        {term.unused && <span className="badge warn" style={{ marginLeft: 6 }}>{t('ws.unused')}</span>}
                      </div>
                    ))}
                  </div>
                  <div className="pane">
                    <h4>{t('ws.crossRefs', { count: refs.cross_refs.length })}</h4>
                    {refs.cross_refs.length === 0 && <p className="hint">{t('ws.noneDetected')}</p>}
                    {refs.cross_refs.map((c) => (
                      <div key={`${c.kind} ${c.number}`} className="snippet">
                        {c.kind} {c.number} <span className="hint">{t('ws.occurrences', { count: c.count })}</span>
                        {c.dangling && <span className="badge REJECTED" style={{ marginLeft: 6 }}>{t('ws.noTarget')}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
            <div className="toolbar" style={{ marginTop: 10 }}>
              <button className="secondary" onClick={openReferences}>{t('ws.rescan')}</button>
              <button className="secondary" onClick={() => setRefsOpen(false)}>{t('action.close')}</button>
            </div>
        </Modal>
      )}

      {review && (
        <Modal onClose={() => setReview(null)} role="dialog">
            <h3>{t('ws.aiReview')} <span className="hint">{t('ws.completeness', { pct: review.score })}</span></h3>
            <div className="progressbar" style={{ width: '100%' }}><div style={{ width: `${review.score}%` }} /></div>
            <div className="toolbar" style={{ margin: '10px 0' }}>
              <strong>{t('ws.missingClauses', { count: review.missing.length })}</strong>
              <span className="spacer" />
              {review.missing.some((m) => m.severity === 'Critical') &&
                <button className="secondary" onClick={insertAllCritical}>{t('ws.insertAllCritical')}</button>}
            </div>
            <table className="grid">
              <thead><tr><th>{t('ws.colClause')}</th><th>{t('ws.colSeverity')}</th>
                <th>{t('ws.colWhy')}</th><th /></tr></thead>
              <tbody>
                {review.missing.map((m) => (
                  <tr key={m.clause_type}>
                    <td>{clauseTypeLabel(m.clause_type, t)}</td>
                    <td><span className={`badge ${m.severity === 'Critical' ? 'REJECTED' : m.severity === 'Recommended' ? 'warn' : 'ARCHIVED'}`}>{t(`severity.${m.severity}`)}</span></td>
                    <td className="hint">{m.rationale}</td>
                    <td><button className="secondary" onClick={() => insertMissing(m)}>{t('ws.insert')}</button></td>
                  </tr>
                ))}
                {review.missing.length === 0 && <tr><td colSpan="4" className="hint">{t('ws.noMissing')}</td></tr>}
              </tbody>
            </table>
            {review.weak.length > 0 && (
              <>
                <h4>{t('ws.weak')}</h4>
                <ul>{review.weak.map((w) => (
                  <li key={w.clause_type} className="hint">
                    {clauseTypeLabel(w.clause_type, t)}: <span data-i18n="data">{w.note}</span>
                  </li>
                ))}</ul>
              </>
            )}
            {review.inconsistencies.length > 0 && (
              <>
                <h4>{t('ws.inconsistencies')}</h4>
                <ul>{review.inconsistencies.map((i, k) => <li key={k} className="hint" style={{ color: '#b5361f' }}>{i.message}</li>)}</ul>
              </>
            )}
            <div className="toolbar" style={{ marginTop: 10 }}>
              <button className="secondary" onClick={runReview}>{t('ws.rerun')}</button>
              <button className="secondary" onClick={() => setReview(null)}>{t('action.close')}</button>
            </div>
        </Modal>
      )}

      {deviations && (
        <Modal onClose={() => setDeviations(null)} role="dialog">
            <h3>{t('ws.playbookCheck')}{' '}
              {deviations.configured && (
                <span className={`badge ${deviations.risk_level === 'high' ? 'REJECTED' : deviations.risk_level === 'medium' ? 'warn' : 'VALIDATED'}`}>
                  {t('ws.playbookRisk', { score: deviations.risk_score, level: t(`risk.${deviations.risk_level}`) })}
                </span>
              )}
            </h3>
            {!deviations.configured ? (
              <p className="hint">{t('ws.noPlaybookSet')}</p>
            ) : (
              <>
                <p className="hint">{t('ws.onStandard', {
                  onStandard: deviations.on_standard, total: deviations.playbook_types.length,
                })}</p>
                <table className="grid">
                  <thead><tr><th>{t('ws.colClause')}</th><th>{t('ws.colPosition')}</th>
                    <th>{t('ws.colMatch')}</th><th>{t('ws.colNote')}</th></tr></thead>
                  <tbody>
                    {deviations.deviations.map((d) => (
                      <tr key={d.clause_type}>
                        <td>{clauseTypeLabel(d.clause_type, t)}</td>
                        <td><span className={`badge ${d.level === 'high' ? 'REJECTED' : d.level === 'watch' ? 'warn' : 'VALIDATED'}`}>{d.label}</span></td>
                        <td className="hint">{d.similarity != null ? `${Math.round(d.similarity * 100)}%` : '—'}</td>
                        <td className="hint">{d.note || (d.position === 'standard' ? t('ws.onPreferred') : '')}</td>
                      </tr>
                    ))}
                    {deviations.deviations.length === 0 && <tr><td colSpan="4" className="hint">{t('ws.noPlaybookTypes')}</td></tr>}
                  </tbody>
                </table>
              </>
            )}
            <div className="toolbar" style={{ marginTop: 10 }}>
              <button className="secondary" onClick={runPlaybookCheck}>{t('ws.recheck')}</button>
              <button className="secondary" onClick={() => setDeviations(null)}>{t('action.close')}</button>
            </div>
        </Modal>
      )}

      {clauseMap && (
        <Modal onClose={() => setClauseMap(null)} role="dialog" style={{ maxWidth: 820 }}>
            <h3>{t('ws.clauseMap')} <span className="hint">{t('ws.clauseMapSummary', {
              recognised: clauseMap.recognised, unmapped: clauseMap.unmapped, total: clauseMap.total_blocks,
            })}</span></h3>
            <p className="hint">{t('ws.clauseMapIntro', {
              playbook: clauseMap.has_playbook ? t('ws.withPlaybook') : '',
            })}</p>
            <table className="grid">
              <thead><tr><th>#</th><th>{t('ws.colClause')}</th><th>{t('ws.colLibraryMatch')}</th>
                {clauseMap.has_playbook && <th>{t('ws.colPlaybook')}</th>}<th>{t('ws.colText')}</th></tr></thead>
              <tbody>
                {clauseMap.clauses.map((c) => (
                  <tr key={c.index} style={!c.clause_type ? { background: 'var(--warn-bg, #fff6e5)' } : undefined}>
                    <td>{c.index + 1}</td>
                    <td>{c.clause_type ? clauseTypeLabel(c.clause_type, t) : <span className="hint">{t('ws.unrecognised')}</span>}</td>
                    <td className="hint">
                      {c.matched_version_id
                        ? <>{c.matched_label} · {c.risk_posture ? t(`riskPosture.${c.risk_posture}`) : ''}{c.legal_approved ? ' ✓' : ''} <span>({Math.round((c.library_similarity || 0) * 100)}%)</span></>
                        : (c.clause_type ? t('ws.noLibraryVersion') : '—')}
                    </td>
                    {clauseMap.has_playbook && (
                      <td>{c.playbook_position
                        ? <span className={`badge ${c.playbook_level === 'high' ? 'REJECTED' : c.playbook_level === 'watch' ? 'warn' : 'VALIDATED'}`}>{c.playbook_label}</span>
                        : <span className="hint">—</span>}</td>
                    )}
                    <td className="hint" style={{ maxWidth: 320 }}>{c.preview}</td>
                  </tr>
                ))}
                {clauseMap.clauses.length === 0 && <tr><td colSpan={clauseMap.has_playbook ? 5 : 4} className="hint">{t('ws.noBlocks')}</td></tr>}
              </tbody>
            </table>
            <div className="toolbar" style={{ marginTop: 10 }}>
              <button className="secondary" onClick={runClauseMap}>{t('ws.remap')}</button>
              <button className="secondary" onClick={() => setClauseMap(null)}>{t('action.close')}</button>
            </div>
        </Modal>
      )}

      {showVersions && (
        <Modal onClose={() => setShowVersions(false)} role="dialog" style={{ maxWidth: 520 }}>
            <h3>{t('ws.versionHistory')}</h3>
            <table className="grid">
              <thead><tr><th>{t('ws.colVersion')}</th><th>{t('ws.colNote')}</th>
                <th>{t('ws.colWhen')}</th><th /></tr></thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.version_no}>
                    <td>{t('templates.version', { n: v.version_no })}</td>
                    <td>{v.note || '—'}</td>
                    <td className="hint">{fmt.dateTime(v.created_at)}</td>
                    <td>
                      <div className="toolbar" style={{ margin: 0 }}>
                        <button className="secondary" onClick={() => compareVersion(v.version_no)} title={t('ws.compareTitle')}>{t('ws.compare')}</button>
                        {!finalized && <button className="secondary" onClick={() => restore(v.version_no)}>{t('ws.restore')}</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="toolbar" style={{ marginTop: 10 }}>
              <button className="secondary" onClick={() => setShowVersions(false)}>{t('action.close')}</button>
            </div>
        </Modal>
      )}

      {diff && (
        <Modal onClose={() => setDiff(null)} role="dialog" style={{ maxWidth: 980 }}>
            <h3>{t('ws.compareHeading', { base: diff.base, target: diff.target })} <span className="hint">{t('ws.changedBlocks', { count: diff.changed })}</span></h3>
            <div className="diff-view">
              <div className="diff-head">{diff.base}</div>
              <div className="diff-head">{diff.target}</div>
              {diff.rows.map((r, i) => (
                <div key={i} className={`diff-row ${r.tag}`} style={{ display: 'contents' }}>
                  <div className={`diff-cell ${r.tag === 'delete' || r.tag === 'replace' ? 'old' : ''}`}>{r.a ?? ''}</div>
                  <div className={`diff-cell ${r.tag === 'insert' || r.tag === 'replace' ? 'new' : ''}`}>{r.b ?? ''}</div>
                </div>
              ))}
              {diff.rows.length === 0 && <div className="hint" style={{ gridColumn: '1 / -1', padding: 8 }}>{t('ws.nothingToCompare')}</div>}
            </div>
            <div className="toolbar" style={{ marginTop: 10 }}>
              <button className="secondary" onClick={() => setDiff(null)}>{t('action.close')}</button>
            </div>
        </Modal>
      )}

      {leaveOpen && (
        <Modal onClose={() => setLeaveOpen(false)} role="dialog" style={{ maxWidth: 440 }}>
            <h3>{t('ws.unsaved')}</h3>
            <p className="hint">{t('ws.unsavedIntro')}</p>
            <div className="toolbar" style={{ marginTop: 12 }}>
              <button onClick={saveAndLeave}>{t('ws.saveAndLeave')}</button>
              <button className="danger" onClick={discardAndLeave}>{t('ws.discardAndLeave')}</button>
              <span className="spacer" />
              <button className="secondary" onClick={() => setLeaveOpen(false)}>{t('ws.keepEditing')}</button>
            </div>
        </Modal>
      )}
    </div>
  )
}
