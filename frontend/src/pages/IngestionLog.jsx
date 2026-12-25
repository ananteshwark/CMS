import { useCallback, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'
import { useAuth } from '../auth'
import { usePersistedState, clearPersisted } from '../usePersistedState'

const STATUSES = ['', 'QUEUED', 'EXTRACTING', 'EXTRACTED', 'PENDING_VALIDATION', 'VALIDATED', 'DUPLICATE', 'ARCHIVED', 'FAILED']
const K = 'cms_filters_ingestion'

// Where a file came from. A source missing from here reads as "Local", which
// is wrong and hides the provenance — so every source belongs in this map.
// The source is the server's enum; what a reader sees comes from the
// catalogue, as everywhere else.

export default function IngestionLog() {
  const { t, fmt } = useI18n()
  const { canValidate } = useAuth()
  const [searchParams] = useSearchParams()
  const [status, setStatus] = usePersistedState(`${K}_status`, '')
  const [q, setQ] = usePersistedState(`${K}_q`, '')
  const [page, setPage] = useState(0)
  // A ?status= link (e.g. from the dashboard) overrides the persisted filter.
  useEffect(() => { const s = searchParams.get('status'); if (s) setStatus(s) }, [searchParams])
  const [data, setData] = useState({ total: 0, items: [] })
  const [usage, setUsage] = useState(null)
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const PAGE = 50

  const load = useCallback(() => {
    const params = new URLSearchParams({ limit: PAGE, offset: page * PAGE })
    if (status) params.set('status', status)
    if (q) params.set('q', q)
    api.get(`/ingestion?${params}`).then(setData).catch((e) => setError(e.message))
    api.get('/ingestion/token-usage').then(setUsage).catch(() => {})
  }, [status, q, page])

  useEffect(() => { setPage(0) }, [status, q])

  useEffect(() => {
    load()
    const timer = setInterval(load, 10000)
    return () => clearInterval(timer)
  }, [load])

  const maxPage = Math.max(0, Math.ceil(data.total / PAGE) - 1)

  async function retry(id, secondary = false) {
    try {
      await api.post(`/ingestion/${id}/retry${secondary ? '?secondary=true' : ''}`)
      load()
    } catch (e) {
      setError(e.message)
    }
  }

  // An archived file was judged unsigned and never extracted. The check is a
  // heuristic — a faint scan or an unusual signature block is exactly what it
  // gets wrong — so whoever has opened the document can overrule it.
  async function processAnyway(id) {
    setError(null)
    try {
      await api.post(`/ingestion/${id}/process-anyway`)
      setMessage('Queued for extraction despite looking unsigned')
      load()
    } catch (e) {
      setError(e.message)
    }
  }

  return (
    <div>
      <h2>{t('ingestion.title')}</h2>
      <div className="toolbar">
        <select aria-label={t('ingestion.statusFilter')} value={status} onChange={(e) => setStatus(e.target.value)}>
          {STATUSES.map((s) => (
            <option key={s} value={s}>{s ? t(`fileStatus.${s}`) : t('ingestion.allStatuses')}</option>
          ))}
        </select>
        <input placeholder={t('ingestion.searchPlaceholder')} aria-label={t('ingestion.searchPlaceholder')}
          value={q} onChange={(e) => setQ(e.target.value)} />
        {(status || q) && (
          <button className="secondary" onClick={() => { setStatus(''); setQ(''); clearPersisted(`${K}_status`, `${K}_q`) }}>{t('ingestion.clearFilters')}</button>
        )}
        <span className="hint">{t('ingestion.fileCount', { count: data.total })}</span>
        {usage && usage.files_processed > 0 && (
          <span className="hint" style={{ marginLeft: 'auto' }}>
            {t('ingestion.tokenUsage', {
              total: fmt.number(usage.total_tokens),
              files: usage.files_processed,
              input: fmt.number(usage.input_tokens),
              output: fmt.number(usage.output_tokens),
            })}
          </span>
        )}
      </div>
      {error && <div className="error">{error}</div>}
      {message && (
        <div className="success" role="status">
          {message}
          <button type="button" className="as-button" aria-label={t('ingestion.dismiss')}
                  style={{ marginLeft: 10, fontWeight: 700 }} onClick={() => setMessage(null)}>×</button>
        </div>
      )}
      <table className="grid">
        <thead>
          <tr>
            <th>{t('ingestion.colFile')}</th><th>{t('ingestion.colSource')}</th>
            <th>{t('ingestion.colSubfolder')}</th><th>{t('ingestion.colStatus')}</th>
            <th>{t('ingestion.colConfidence')}</th><th>{t('ingestion.colCompleteness')}</th>
            <th>{t('ingestion.colTokens')}</th><th>{t('ingestion.colDetected')}</th>
            <th>{t('ingestion.colProcessed')}</th><th>{t('ingestion.colContract')}</th>
            <th>{t('ingestion.colError')}</th><th></th>
          </tr>
        </thead>
        <tbody>
          {data.items.map((f) => (
            <tr key={f.id}>
              <td title={f.path}>{f.filename}<div className="hint">{(f.size_bytes / 1024).toFixed(0)} KB · {f.sha256.slice(0, 10)}…</div></td>
              <td><span className="badge">{t(`source.${f.source || 'LOCAL'}`)}</span></td>
              <td>{f.subfolder}</td>
              <td><span className={`badge ${f.status}`}>{t(`fileStatus.${f.status}`)}</span></td>
              <td>
                {f.min_confidence != null ? (
                  <span className={`badge ${f.low_confidence ? 'warn' : 'VALIDATED'}`}
                    title={f.low_confidence ? 'Low confidence — consider retrying (optionally with a more accurate model)' : ''}>
                    {(f.min_confidence * 100).toFixed(0)}%
                  </span>
                ) : '—'}
              </td>
              <td>
                {f.completeness != null ? (
                  <span title={`${f.completeness}% of key fields filled`}>
                    <div className="progressbar"><div style={{ width: `${f.completeness}%` }} /></div>
                    <span className="hint"> {f.completeness}%</span>
                  </span>
                ) : '—'}
              </td>
              <td>
                {f.total_tokens != null ? (
                  <span title={`${f.input_tokens ?? '?'} in / ${f.output_tokens ?? '?'} out`}>
                    {fmt.number(f.total_tokens)}
                  </span>
                ) : '—'}
              </td>
              <td>{fmt.dateTime(f.detected_at)}</td>
              <td>{fmt.dateTime(f.processed_at)}</td>
              <td>{f.contract_id ? <Link to={`/contracts/${f.contract_id}`}>#{f.contract_id}</Link> : '—'}</td>
              <td>
                {f.error}
                {f.duplicate_of_id && <div className="hint">{t('ingestion.originalIngestion', { id: f.duplicate_of_id })}</div>}
              </td>
              <td>
                <div className="toolbar" style={{ margin: 0 }}>
                  {canValidate && (f.status === 'FAILED' || f.low_confidence) && (
                    <button onClick={() => retry(f.id)}
                      title={f.low_confidence ? t('ingestion.retryLowConfidenceTitle') : t('ingestion.retryTitle')}>
                      {t('ingestion.retry')}
                    </button>
                  )}
                  {canValidate && f.status === 'ARCHIVED' && (
                    <button onClick={() => processAnyway(f.id)}
                      title={t('ingestion.processAnywayTitle')}>
                      {t('ingestion.processAnyway')}
                    </button>
                  )}
                  {canValidate && data.secondary_enabled && (f.status === 'FAILED' || (f.completeness != null && f.completeness < 50)) && (
                    <button className="secondary" onClick={() => retry(f.id, true)}
                      title={t('ingestion.retrySecondaryTitle')}>
                      {t('ingestion.retrySecondary')}
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 12 }}>
        <button className="secondary" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>{t('ingestion.prev')}</button>
        <span className="hint">{t('ingestion.pageOf', { page: page + 1, total: maxPage + 1 })}</span>
        <button className="secondary" disabled={page >= maxPage} onClick={() => setPage((p) => p + 1)}>{t('ingestion.next')}</button>
      </div>
    </div>
  )
}
