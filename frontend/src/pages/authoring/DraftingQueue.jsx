import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../../api'
import { useAuth } from '../../auth'
import { useI18n, useT } from '../../i18n'
import { confirmDialog } from '../../confirm'

// The authoring workflow's stages, in the order STAGE_LABELS has them in
// backend/app/api/authoring_api.py. The server sends the labels and an index
// into them; the index is what this reads, and a list of a different length
// means the two have drifted, so the server's own words are used instead.
const STAGE_KEYS = [
  'authorStage.draftCompletion', 'authorStage.internalReview', 'authorStage.vendorReview',
  'authorStage.readyForSignature', 'authorStage.sentForSignature', 'authorStage.signed',
]

// A compact stepper showing where a draft sits in the authoring workflow.
function StageBar({ stages, index }) {
  const t = useT()
  const label = (i) => (stages.length === STAGE_KEYS.length ? t(STAGE_KEYS[i]) : stages[i])
  return (
    <div className="stage-bar" title={label(index)}>
      {stages.map((s, i) => (
        <span key={i} className={`stage-dot${i < index ? ' done' : i === index ? ' current' : ''}`} title={label(i)} />
      ))}
      <span className="hint" style={{ marginLeft: 6 }}>{label(index)}</span>
    </div>
  )
}

export default function DraftingQueue() {
  const { t, fmt } = useI18n()
  const navigate = useNavigate()
  const { isSuperAdmin } = useAuth()
  const [rows, setRows] = useState([])
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [mine, setMine] = useState(false)
  const [showDone, setShowDone] = useState(false)

  const load = () => api.get(`/authoring/drafts?include_finalized=${showDone}${mine ? '&mine=true' : ''}`)
    .then(setRows).catch((e) => setError(e.message))
  useEffect(() => { load() }, [mine, showDone])  // eslint-disable-line react-hooks/exhaustive-deps

  const visible = useMemo(
    () => rows.filter((d) => showDone || d.contract_id == null),
    [rows, showDone],
  )

  function download(id, kind, title) {
    api.download(`/authoring/drafts/${id}/export.${kind}`, `${title || 'contract'}.${kind}`)
      .catch((e) => setError(e.message))
  }

  async function deleteDraft(d) {
    const name = d.title || t('draftQueue.draftNumber', { id: d.id })
    if (!await confirmDialog(t('draftQueue.deleteConfirm', { name }))) return
    setError(null); setMessage(null)
    try {
      const r = await api.del(`/authoring/drafts/${d.id}`)
      // Deleting a converted draft sends its request back to the triage queue.
      // Say so — otherwise the request quietly reappearing looks like a bug.
      const reopened = r?.requests_reopened || []
      if (reopened.length) {
        setMessage(t('draftQueue.reopened', {
          count: reopened.length, ids: reopened.map((id) => `#${id}`).join(', '),
        }))
      }
      load()
    } catch (e) { setError(e.message) }
  }

  return (
    <div>
      <h2>{t('draftQueue.title')}</h2>
      <p className="hint">{t('draftQueue.intro')}</p>
      <div className="toolbar">
        <button onClick={() => navigate('/authoring/new')}>+ {t('draftQueue.startNew')}</button>
        <span className="spacer" />
        <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={mine} onChange={(e) => setMine(e.target.checked)} /> {t('draftQueue.onlyMine')}
        </label>
        <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> {t('draftQueue.includeFinalized')}
        </label>
      </div>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}
      <table className="grid">
        <thead>
          <tr><th>{t('draftQueue.colTitle')}</th><th>{t('draftQueue.colType')}</th>
            <th>{t('draftQueue.colCounterparty')}</th><th>{t('draftQueue.colStage')}</th>
            <th>{t('draftQueue.colUpdated')}</th><th></th></tr>
        </thead>
        <tbody>
          {visible.map((d) => (
            <tr key={d.id}>
              <td><Link to={`/authoring/drafts/${d.id}`}>{d.title || t('draftQueue.draftNumber', { id: d.id })}</Link>
                {d.origin === 'renewal' && <span className="badge" style={{ marginLeft: 6 }}>{t('draftQueue.renewal')}</span>}
                {d.contract_id && <span className="badge VALIDATED" style={{ marginLeft: 6 }}>#{d.contract_id}</span>}
              </td>
              <td>{d.contract_type || '—'}</td>
              <td>{d.vendor_name || '—'}</td>
              <td><StageBar stages={d.stages || []} index={d.stage_index || 0} /></td>
              <td className="hint">{d.updated_at ? fmt.dateTime(d.updated_at) : '—'}</td>
              <td>
                <div className="toolbar" style={{ margin: 0 }}>
                  <Link className="btn secondary" to={`/authoring/drafts/${d.id}`}>{t('draftQueue.open')}</Link>
                  <button className="secondary" title={t('draftQueue.downloadWord')} onClick={() => download(d.id, 'docx', d.title)}>DOCX</button>
                  <button className="secondary" title={t('draftQueue.downloadPdf')} onClick={() => download(d.id, 'pdf', d.title)}>PDF</button>
                  {isSuperAdmin && <button className="danger" title={t('draftQueue.deleteTitle')} onClick={() => deleteDraft(d)}>{t('action.delete')}</button>}
                </div>
              </td>
            </tr>
          ))}
          {visible.length === 0 && <tr><td colSpan="6" className="hint">{t('draftQueue.noDrafts')}</td></tr>}
        </tbody>
      </table>
    </div>
  )
}
