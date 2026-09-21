import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../../api'
import { useT } from '../../i18n'

export default function RedlineInbox() {
  const t = useT()
  const [rows, setRows] = useState([])
  const [error, setError] = useState(null)
  useEffect(() => { api.get('/authoring/inbox').then(setRows).catch((e) => setError(e.message)) }, [])
  return (
    <div>
      <h2>{t('redlineInbox.title')}</h2>
      <p className="hint">{t('redlineInbox.intro')}</p>
      {error && <div className="error">{error}</div>}
      <table className="grid">
        <thead><tr><th>{t('redlineInbox.colDraft')}</th><th>{t('redlineInbox.colCounterparty')}</th>
          <th>{t('redlineInbox.colStatus')}</th><th>{t('redlineInbox.colPending')}</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.draft_id}>
              <td>#{r.draft_id} — {r.title}</td>
              <td>{r.vendor_name || '—'}</td>
              <td><span className="badge">{t(`stage.${r.status}`)}</span></td>
              <td>{r.pending_changes > 0 ? <span className="badge warn">{r.pending_changes}</span> : 0}</td>
              <td><Link className="btn" to={`/authoring/drafts/${r.draft_id}/redline`}>{t('redlineInbox.review')}</Link></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan="5" className="hint">{t('redlineInbox.nothing')}</td></tr>}
        </tbody>
      </table>
    </div>
  )
}
