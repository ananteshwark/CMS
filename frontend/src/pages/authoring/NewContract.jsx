import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../../api'
import { useI18n } from '../../i18n'
import StartContractOptions from '../../components/StartContractOptions'

export default function NewContract() {
  const { t, fmt } = useI18n()
  const navigate = useNavigate()
  const [error, setError] = useState(null)
  const [deleted, setDeleted] = useState([])

  const loadDeleted = () => api.get('/authoring/drafts/deleted').then(setDeleted).catch(() => {})
  useEffect(() => { loadDeleted() }, [])

  async function restoreDraft(id) {
    try { await api.post(`/authoring/drafts/${id}/restore-deleted`); navigate(`/authoring/drafts/${id}`) }
    catch (e) { setError(e.message) }
  }

  return (
    <div>
      <h2>{t('newContract.title')}</h2>
      <p className="hint">{t('newContract.intro')}</p>
      {error && <div className="error">{error}</div>}

      <StartContractOptions
        onError={setError}
        onCreated={(d) => navigate(`/authoring/drafts/${d.id}`)}
      />

      {deleted.length > 0 && (
        <div className="card">
          <h3>{t('newContract.recentlyDeleted')} <span className="hint">{t('newContract.restoreHint')}</span></h3>
          <table className="grid">
            <tbody>
              {deleted.map((d) => (
                <tr key={d.id}>
                  <td>{d.title || t('draftQueue.draftNumber', { id: d.id })} <span className="hint">
                    {d.contract_type || ''} · {t('newContract.deletedOn', { date: fmt.date(d.deleted_at) })}</span></td>
                  <td style={{ width: 90 }}>
                    <button className="secondary" onClick={() => restoreDraft(d.id)}>{t('newContract.restore')}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
