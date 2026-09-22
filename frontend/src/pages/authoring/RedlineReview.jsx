import { useCallback, useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { api } from '../../api'
import { confirmDialog } from '../../confirm'
import { useI18n, useT } from '../../i18n'

const DISPO_BADGE = { ACCEPTED: 'VALIDATED', REJECTED: 'REJECTED', COUNTERED: 'DUPLICATE', PENDING: 'PENDING_VALIDATION' }

const REC_BADGE = { accept: 'VALIDATED', counter: 'warn', reject: 'REJECTED', review: '' }

// H2: what the playbook and this counterparty's history say we should do, plus a
// drafted reply. Advice only — the decision buttons stay where they were.
function Copilot({ changeId }) {
  const t = useT()
  const [advice, setAdvice] = useState(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)

  async function ask() {
    setBusy(true); setErr(null)
    try { setAdvice(await api.get(`/authoring/changes/${changeId}/advice`)) }
    catch (e) { setErr(e.message) }
    finally { setBusy(false) }
  }

  if (!advice) {
    return (
      <>
        <button className="secondary" disabled={busy} onClick={ask}
          title={t('redline.copilotTitle')}>
          {busy ? t('redline.thinking') : `🤝 ${t('redline.copilot')}`}
        </button>
        {err && <span className="hint" style={{ color: 'var(--danger,#b5361f)' }}>{err}</span>}
      </>
    )
  }

  const h = advice.history || {}
  return (
    <div style={{ width: '100%', marginTop: 8 }}>
      <div className="snippet">
        <div className="toolbar" style={{ margin: 0 }}>
          <span className={`badge ${REC_BADGE[advice.recommendation] || ''}`}>
            {t(`recommendation.${advice.recommendation}`)}
          </span>
          {advice.position && (
            <span className="hint">{t('redline.theirWording', {
              position: t(`riskPosture.${advice.position}`),
            })}</span>
          )}
          <span className="spacer" />
          <button className="secondary" onClick={() => setAdvice(null)}>{t('redline.hide')}</button>
        </div>
        <p style={{ margin: '6px 0' }}>{advice.rationale}</p>
        {h.seen > 0 && (
          <p className="hint" style={{ margin: 0 }}>{t('redline.historyLine', {
            seen: h.seen, accepted: h.accepted, rejected: h.rejected, countered: h.countered,
          })}</p>
        )}
        {advice.counter_text && (
          <>
            <div className="hint" style={{ marginTop: 8 }}>{t('redline.counterWording')}</div>
            <div className="diff" style={{ whiteSpace: 'pre-wrap' }}>{advice.counter_text}</div>
          </>
        )}
        {advice.reply && (
          <>
            <div className="hint" style={{ marginTop: 8 }}>{t('redline.draftedReply')}</div>
            <textarea rows={4} readOnly value={advice.reply} style={{ width: '100%', fontFamily: 'inherit' }} />
            <button className="secondary" style={{ marginTop: 4 }}
              onClick={() => { navigator.clipboard?.writeText(advice.reply); window.dispatchEvent(new CustomEvent('cms:toast', { detail: { message: t('redline.replyCopied'), type: 'success' } })) }}>
              {t('redline.copyReply')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

export default function RedlineReview() {
  const { t, fmt } = useI18n()
  const { id } = useParams()
  const [changes, setChanges] = useState([])
  const [ledger, setLedger] = useState(null)
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [selected, setSelected] = useState([])

  const [ledgerDispo, setLedgerDispo] = useState('')
  const load = useCallback(() => {
    api.get(`/authoring/drafts/${id}/changes`).then(setChanges).catch((e) => setError(e.message))
    const q = ledgerDispo ? `?disposition=${ledgerDispo}` : ''
    api.get(`/authoring/drafts/${id}/ledger${q}`).then(setLedger).catch(() => {})
  }, [id, ledgerDispo])
  useEffect(load, [load])

  async function decide(c, decision) {
    let reason = null, countered = null
    if (decision === 'REJECTED') { reason = prompt(t('redline.rejectReason')); if (!reason) return }
    if (decision === 'COUNTERED') { countered = prompt(t('redline.counterText')); if (!countered) return }
    try {
      await api.post(`/authoring/changes/${c.id}/decide`, { decision, reason, countered_text: countered })
      load()
    } catch (e) { setError(e.message) }
  }

  async function bulkDecide(decision) {
    if (selected.length === 0) return
    let reason = null, countered = null
    if (decision === 'REJECTED') { reason = prompt(t('redline.bulkRejectReason', { count: selected.length })); if (!reason) return }
    if (decision === 'COUNTERED') { countered = prompt(t('redline.bulkCounterText')); if (!countered) return }
    try {
      await api.post('/authoring/changes/bulk-decide', { change_ids: selected, decision, reason, countered_text: countered })
      setSelected([]); load()
    } catch (e) { setError(e.message) }
  }
  function toggleSel(id) { setSelected((s) => s.includes(id) ? s.filter((x) => x !== id) : [...s, id]) }

  async function notifyVendor() {
    if (!await confirmDialog(t('redline.notifyConfirm'))) return
    try {
      const r = await api.post(`/authoring/drafts/${id}/notify-vendor`)
      setMessage(t('redline.notified', {
        round: r.round_no, accepted: r.summary.ACCEPTED || 0,
        rejected: r.summary.REJECTED || 0, countered: r.summary.COUNTERED || 0,
      }))
    } catch (e) { setError(e.message) }
  }

  const pending = changes.filter((c) => c.disposition === 'PENDING')

  return (
    <div>
      <h2>{t('redline.title', { id })}</h2>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}
      <div className="toolbar">
        <span className="hint">{t('redline.awaiting', { count: pending.length })}</span>
        {selected.length > 0 && <>
          <strong>{t('redline.selected', { count: selected.length })}</strong>
          <button className="secondary" onClick={() => bulkDecide('ACCEPTED')}>{t('redline.accept')}</button>
          <button className="danger" onClick={() => bulkDecide('REJECTED')}>{t('redline.reject')}</button>
          <button className="secondary" onClick={() => bulkDecide('COUNTERED')}>{t('redline.counter')}</button>
        </>}
        <span className="spacer" />
        <button className="secondary" onClick={() => api.download(`/authoring/drafts/${id}/redline.docx`, `draft-${id}-redline.docx`).catch((e) => setError(e.message))}>{t('redline.exportRedline')}</button>
        <button className="secondary" onClick={notifyVendor}>{t('redline.notifyVendor')}</button>
      </div>

      {changes.map((c) => (
        <div className="card" key={c.id}>
          <div className="toolbar" style={{ margin: 0 }}>
            {c.disposition === 'PENDING' && (
              <input type="checkbox" style={{ width: 'auto' }}
                aria-label={t('redline.selectChange', { clause: c.clause_type || t('redline.general') })}
                checked={selected.includes(c.id)} onChange={() => toggleSel(c.id)} />
            )}
            <strong>{c.clause_type || t('redline.general')}</strong>
            <span className="badge">{t(`changeType.${c.change_type}`)}</span>
            <span className="hint">{t('redline.by', { author: c.author_email })}</span>
            <span className="spacer" />
            <span className={`badge ${DISPO_BADGE[c.disposition]}`}>{t(`disposition.${c.disposition}`)}</span>
          </div>
          <div className="compare" style={{ marginTop: 8 }}>
            <div className="head">{t('redline.colOriginal')}</div>
            <div className="head">{t('redline.colProposed')}</div><div className="head" />
            <div className="diff" style={{ whiteSpace: 'pre-wrap' }}>{c.original_text || '—'}</div>
            <div className="diff" style={{ whiteSpace: 'pre-wrap' }}>{c.proposed_text
              || (c.change_type === 'DELETE' ? t('redline.deleted')
                : c.change_type === 'COMMENT' ? t('redline.comment') : '—')}</div>
            <div />
          </div>
          {c.rationale && <p className="hint" style={{ marginTop: 6 }}>{t('redline.vendorRationale', { rationale: c.rationale })}</p>}
          {c.risk_commentary && <div className="snippet"><strong>{t('redline.aiRisk')}</strong> {c.risk_commentary}<br /><strong>{t('redline.aiSuggested')}</strong> {c.suggested_response}</div>}
          {c.disposition_reason && <p className="hint">{t('redline.decisionReason', { reason: c.disposition_reason })}</p>}
          {c.countered_text && <p className="hint">{t('redline.counterLabel', { text: c.countered_text })}</p>}
          {c.disposition === 'PENDING' && (
            <div className="toolbar" style={{ marginTop: 8 }}>
              <button className="secondary" onClick={() => decide(c, 'ACCEPTED')}>{t('redline.accept')}</button>
              <button className="danger" onClick={() => decide(c, 'REJECTED')}>{t('redline.reject')}</button>
              <button className="secondary" onClick={() => decide(c, 'COUNTERED')}>{t('redline.counter')}</button>
              <Copilot changeId={c.id} />
            </div>
          )}
        </div>
      ))}
      {changes.length === 0 && <p className="hint">{t('redline.noChanges')}</p>}

      {ledger && ledger.rounds.length > 0 && (
        <div className="card">
          <div className="toolbar" style={{ margin: 0 }}>
            <h3 style={{ margin: 0 }}>{t('redline.ledger')}</h3>
            {/* The value sent is the server's own disposition name. */}
            <select aria-label={t('redline.dispositionFilter')} value={ledgerDispo} onChange={(e) => setLedgerDispo(e.target.value)}>
              <option value="">{t('redline.allDispositions')}</option>
              {['PENDING', 'ACCEPTED', 'REJECTED', 'COUNTERED', 'WITHDRAWN'].map((d) => (
                <option key={d} value={d}>{t(`disposition.${d}`)}</option>
              ))}
            </select>
            <span className="spacer" />
            <button className="secondary" onClick={() => api.download(`/authoring/drafts/${id}/ledger.xlsx${ledgerDispo ? `?disposition=${ledgerDispo}` : ''}`, `draft-${id}-ledger.xlsx`)}>{t('redline.excel')}</button>
            <button className="secondary" onClick={() => api.download(`/authoring/drafts/${id}/ledger.pdf${ledgerDispo ? `?disposition=${ledgerDispo}` : ''}`, `draft-${id}-ledger.pdf`)}>PDF</button>
          </div>
          {ledger.rounds.map((r) => (
            <div key={r.round_no} style={{ marginBottom: 10 }}>
              <strong>{t('redline.round', { n: r.round_no })}</strong> <span className="badge">{r.status}</span>
              <span className="hint"> {t('redline.sharedWith', {
                who: r.shared_with, when: r.shared_at ? fmt.dateTime(r.shared_at) : '',
              })}</span>
              <span className="hint"> {t('redline.roundChanges', { count: r.changes.length })}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
