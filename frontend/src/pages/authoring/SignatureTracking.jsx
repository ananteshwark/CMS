import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../../api'
import { useI18n } from '../../i18n'
import Modal from '../../components/Modal'

const BADGE = {
  SENT: 'PENDING_VALIDATION', DELIVERED: 'PENDING_VALIDATION', VIEWED: 'DUPLICATE',
  SIGNED: 'DUPLICATE', COMPLETED: 'VALIDATED', DECLINED: 'REJECTED', VOIDED: 'ARCHIVED', CREATED: 'ARCHIVED',
}

export default function SignatureTracking() {
  const { t, fmt } = useI18n()
  const [rows, setRows] = useState([])
  const [error, setError] = useState(null)
  const [sel, setSel] = useState(null)

  const load = () => api.get('/esign/envelopes').then(setRows).catch((e) => setError(e.message))
  useEffect(load, [])

  async function voidEnv(e) {
    const reason = prompt(t('signatures.voidReason'))
    if (!reason) return
    try { await api.post(`/esign/envelopes/${e.id}/void?reason=${encodeURIComponent(reason)}`); load() }
    catch (err) { setError(err.message) }
  }
  async function resend(e) {
    try { await api.post(`/esign/envelopes/${e.id}/resend`); alert(t('signatures.resent')) } catch (err) { setError(err.message) }
  }

  return (
    <div>
      <h2>{t('signatures.title')}</h2>
      {error && <div className="error">{error}</div>}
      <table className="grid">
        <thead><tr><th>{t('signatures.colEnvelope')}</th><th>{t('signatures.colDraft')}</th>
          <th>{t('signatures.colProvider')}</th><th>{t('signatures.colStatus')}</th>
          <th>{t('signatures.colSigners')}</th><th>{t('signatures.colContract')}</th><th /></tr></thead>
        <tbody>
          {rows.map((e) => (
            <tr key={e.id}>
              <td className="hint">{e.external_id}</td>
              <td><Link to={`/authoring/drafts/${e.draft_id}`}>#{e.draft_id}</Link></td>
              <td>{e.provider}</td>
              <td><span className={`badge ${BADGE[e.status]}`}>{t(`esign.${e.status}`)}</span></td>
              <td>{(e.signers || []).map((s) => s.email).join(', ')}</td>
              <td>{e.contract_id ? <Link to={`/contracts/${e.contract_id}`}>#{e.contract_id}</Link> : '—'}</td>
              <td>
                <div className="toolbar" style={{ margin: 0 }}>
                  <button className="secondary" onClick={() => setSel(e)}>{t('signatures.trail')}</button>
                  {!['COMPLETED', 'VOIDED', 'DECLINED'].includes(e.status) && <>
                    <button className="secondary" onClick={() => resend(e)}>{t('signatures.resend')}</button>
                    <button className="danger" onClick={() => voidEnv(e)}>{t('signatures.void')}</button>
                  </>}
                </div>
              </td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan="7" className="hint">{t('signatures.noEnvelopes')}</td></tr>}
        </tbody>
      </table>

      {sel && (
        <Modal onClose={() => setSel(null)} style={{ maxWidth: 560 }}
               label={t('signatures.auditTrail', { id: sel.external_id })}>
            <h3>{t('signatures.auditTrail', { id: sel.external_id })}</h3>
            <table className="grid">
              <thead><tr><th>{t('signatures.colEvent')}</th><th>{t('signatures.colRecipient')}</th>
                <th>{t('signatures.colStatus')}</th><th>{t('signatures.colWhen')}</th></tr></thead>
              <tbody>
                {sel.events.map((ev, i) => (
                  <tr key={i}><td>{ev.event_type}</td><td>{ev.recipient || '—'}</td><td>{ev.status || '—'}</td>
                    <td className="hint">{ev.occurred_at ? fmt.dateTime(ev.occurred_at) : ''}</td></tr>
                ))}
              </tbody>
            </table>
            <div className="toolbar" style={{ marginTop: 10 }}>
              <button className="secondary" onClick={() => setSel(null)}>{t('action.close')}</button>
            </div>
        </Modal>
      )}
    </div>
  )
}
