import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { useI18n } from '../i18n'
import { confirmDialog } from '../confirm'

// The key is the server's, the label is the reader's — as everywhere else
// here, translating one must not translate the other.
const TYPES = [
  { key: 'contract', labelKey: 'retention.contracts' },
  { key: 'vendor', labelKey: 'retention.vendors' },
  { key: 'department', labelKey: 'retention.departments' },
]

export default function Retention() {
  const { t, fmt } = useI18n()
  const [summary, setSummary] = useState({})
  const [entityType, setEntityType] = useState('contract')
  const [items, setItems] = useState([])
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)

  const loadSummary = useCallback(() => {
    api.get('/retention/summary').then(setSummary).catch((e) => setError(e.message))
  }, [])

  const load = useCallback(() => {
    api.get(`/retention/deleted?entity_type=${entityType}`)
      .then((r) => setItems(r.items)).catch((e) => setError(e.message))
  }, [entityType])

  useEffect(loadSummary, [loadSummary])
  useEffect(load, [load])

  async function restore(id) {
    setError(null); setMessage(null)
    try {
      await api.post('/retention/restore', { entity_type: entityType, id })
      setMessage(`Restored ${entityType} #${id}`)
      load(); loadSummary()
    } catch (e) { setError(e.message) }
  }

  async function purge(id, label) {
    if (!await confirmDialog(t('retention.purgeConfirm', { type: t(`retention.${entityType}s`), label }))) return
    setError(null); setMessage(null)
    try {
      await api.post('/retention/purge', { entity_type: entityType, id })
      setMessage(t('retention.purged', { type: t(`retention.${entityType}s`), id }))
      load(); loadSummary()
    } catch (e) { setError(e.message) }
  }

  return (
    <div>
      <h2>{t('retention.title')}</h2>
      <p className="hint">{t('retention.intro')}</p>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="toolbar">
        {TYPES.map((kind) => (
          <button key={kind.key} className={entityType === kind.key ? '' : 'secondary'} onClick={() => setEntityType(kind.key)}>
            {t(kind.labelKey)} ({summary[kind.key] ?? 0})
          </button>
        ))}
      </div>

      <table className="grid">
        <thead><tr><th>{t('retention.colId')}</th><th>{t('retention.colRecord')}</th>
          <th>{t('retention.colDeletedAt')}</th><th></th></tr></thead>
        <tbody>
          {items.map((it) => (
            <tr key={it.id}>
              <td>{it.id}</td>
              <td>{it.label}</td>
              <td>{fmt.dateTime(it.deleted_at)}</td>
              <td>
                <div className="toolbar" style={{ margin: 0 }}>
                  <button className="secondary" onClick={() => restore(it.id)}>{t('retention.restore')}</button>
                  <button className="danger" onClick={() => purge(it.id, it.label)}>{t('retention.purge')}</button>
                </div>
              </td>
            </tr>
          ))}
          {items.length === 0 && <tr><td colSpan={4} className="hint">{t('retention.empty')}</td></tr>}
        </tbody>
      </table>
    </div>
  )
}
