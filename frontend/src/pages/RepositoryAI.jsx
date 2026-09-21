import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { useT } from '../i18n'

// Repository-scale AI (G6): semantic search + "chat with contracts". Both run
// offline (deterministic embeddings + fallback answers) and light up further
// when a model is configured in Admin Settings.

function Citations({ items }) {
  const t = useT()
  if (!items || items.length === 0) return null
  return (
    <div style={{ marginTop: 8 }}>
      <div className="hint">{t('repoAI.sources')}</div>
      {items.map((c) => (
        <div key={c.sr_no} className="thread-msg">
          <Link to={`/contracts/${c.sr_no}`}><strong>#{c.sr_no}</strong> {c.vendor_name || t('repoAI.contractFallback')}</Link>
          {c.summary && <div className="hint">{c.summary}</div>}
        </div>
      ))}
    </div>
  )
}

export default function RepositoryAI() {
  const t = useT()
  const { isAdmin } = useAuth()
  const [tab, setTab] = useState('search')
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)

  // Search
  const [q, setQ] = useState('')
  const [results, setResults] = useState(null)
  const [searching, setSearching] = useState(false)

  // Ask
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState(null)
  const [asking, setAsking] = useState(false)

  // Index health + compare
  const [index, setIndex] = useState(null)
  const [compareIds, setCompareIds] = useState('')
  // These are query terms, matched against the contracts' own wording by the
  // server. They are not labels, so they stay in the language the documents
  // are written in — translating them would quietly return nothing.
  const [compareAttrs, setCompareAttrs] = useState('counterparty, value, end, liability cap')
  const [comparison, setComparison] = useState(null)

  const loadIndex = () => api.get('/repo-ai/index-status').then(setIndex).catch(() => {})
  useEffect(() => { loadIndex() }, [])

  async function runCompare() {
    const ids = compareIds.split(',').map((s) => parseInt(s.trim(), 10)).filter(Boolean)
    if (ids.length === 0) return
    setError(null)
    try {
      setComparison(await api.post('/repo-ai/compare', {
        sr_nos: ids,
        attributes: compareAttrs.split(',').map((s) => s.trim()).filter(Boolean),
      }))
    } catch (e) { setError(e.message) }
  }

  async function runSearch() {
    if (!q.trim()) return
    setSearching(true); setError(null)
    try { setResults(await api.get(`/repo-ai/search?q=${encodeURIComponent(q.trim())}&limit=15`)) }
    catch (e) { setError(e.message) }
    finally { setSearching(false) }
  }
  async function runAsk() {
    if (!question.trim()) return
    setAsking(true); setError(null); setAnswer(null)
    try { setAnswer(await api.post('/repo-ai/ask', { question: question.trim() })) }
    catch (e) { setError(e.message) }
    finally { setAsking(false) }
  }
  async function reindex() {
    setError(null); setMessage(t('repoAI.indexing'))
    try {
      const r = await api.post('/repo-ai/reindex')
      setMessage(t(r.remaining ? 'repoAI.indexedMore' : 'repoAI.indexed',
        { count: r.indexed, remaining: r.remaining }))
    } catch (e) { setError(e.message); setMessage(null) }
  }

  return (
    <div>
      <div className="toolbar" style={{ alignItems: 'center' }}>
        <h2 style={{ margin: 0 }}>{t('repoAI.title')}</h2>
        <span className="spacer" />
        {isAdmin && (
          <button className="secondary" onClick={reindex} title={t('repoAI.reindexTitle')}>
            {t('repoAI.reindex')}
          </button>
        )}
      </div>
      <p className="hint">{t('repoAI.intro')}</p>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      {index && index.stale > 0 && (
        <div className="error" style={{ background: 'var(--warn-bg, #fff6e5)', color: 'inherit' }}>
          {t('repoAI.stale', { stale: index.stale, total: index.total, provider: index.provider })}
          {isAdmin && <> <button className="secondary" style={{ marginLeft: 8 }} onClick={async () => { await reindex(); loadIndex() }}>{t('repoAI.reindexNow')}</button></>}
        </div>
      )}

      <div className="tabs" style={{ margin: '10px 0' }}>
        <button className={`secondary${tab === 'search' ? ' active' : ''}`} onClick={() => setTab('search')}>{t('repoAI.tabSearch')}</button>
        <button className={`secondary${tab === 'ask' ? ' active' : ''}`} onClick={() => setTab('ask')}>{t('repoAI.tabAsk')}</button>
        <button className={`secondary${tab === 'compare' ? ' active' : ''}`} onClick={() => setTab('compare')}>{t('repoAI.tabCompare')}</button>
      </div>

      {tab === 'search' && (
        <div className="card">
          <div className="toolbar" style={{ margin: 0 }}>
            <input placeholder={t('repoAI.searchPlaceholder')} aria-label={t('repoAI.tabSearch')}
              value={q} onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') runSearch() }} style={{ flex: 1 }} />
            <button disabled={searching || !q.trim()} onClick={runSearch}>
              {searching ? t('repoAI.searching') : t('action.search')}
            </button>
          </div>
          {results && (
            <table className="grid" style={{ marginTop: 10 }}>
              <thead><tr><th>#</th><th>{t('repoAI.colCounterparty')}</th><th>{t('repoAI.colType')}</th>
                <th>{t('repoAI.colWhy')}</th><th>{t('repoAI.colScore')}</th></tr></thead>
              <tbody>
                {results.results.map((r) => (
                  <tr key={r.sr_no}>
                    <td><Link to={`/contracts/${r.sr_no}`}>#{r.sr_no}</Link></td>
                    <td>{r.vendor_name || '—'}</td>
                    <td>{r.contract_type || '—'}</td>
                    <td className="hint">{r.summary || r.contract_service || '—'}
                      {r.keyword_hit && <span className="badge VALIDATED" style={{ marginLeft: 4 }}>{t('repoAI.keyword')}</span>}</td>
                    <td>{Math.round(r.score * 100)}%</td>
                  </tr>
                ))}
                {results.results.length === 0 && (
                  <tr><td colSpan="5" className="hint">
                    {t('repoAI.noMatches')} {results.indexed_count === 0 ? t('repoAI.nothingIndexed') : ''}
                  </td></tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === 'ask' && (
        <div className="card">
          <div className="toolbar" style={{ margin: 0 }}>
            <input placeholder={t('repoAI.askPlaceholder')} aria-label={t('repoAI.tabAsk')} value={question}
              onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') runAsk() }} style={{ flex: 1 }} />
            <button disabled={asking || !question.trim()} onClick={runAsk}>
              {asking ? t('repoAI.thinking') : t('repoAI.ask')}
            </button>
          </div>
          {answer && (
            <div style={{ marginTop: 10 }}>
              {!answer.ai && <span className="badge ARCHIVED" title={t('repoAI.offlineTitle')}>{t('repoAI.offline')}</span>}
              {answer.ai && (answer.verified
                ? <span className="badge VALIDATED" title={t('repoAI.verifiedTitle')}>✓ {t('repoAI.verified')}</span>
                : <span className="badge REJECTED" title={t('repoAI.unverifiedTitle')}>⚠ {t('repoAI.unverified')}</span>)}
              <div className="snippet" style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{answer.answer}</div>
              {answer.citation_report && (answer.citation_report.problems || []).length > 0 && (
                <div className="error" style={{ marginTop: 8 }}>
                  <strong>{t('repoAI.unverifiedClaims')}</strong>
                  <ul style={{ margin: '6px 0 0' }}>
                    {answer.citation_report.problems.map((p, i) => (
                      <li key={i}>[#{p.contract_id}] {p.reason} <span className="hint">“{p.sentence}”</span></li>
                    ))}
                  </ul>
                </div>
              )}
              <Citations items={answer.citations} />
            </div>
          )}
        </div>
      )}

      {tab === 'compare' && (
        <div className="card">
          <p className="hint">{t('repoAI.compareIntro')}</p>
          <div className="toolbar" style={{ margin: 0, flexWrap: 'wrap' }}>
            <input placeholder={t('repoAI.compareIdsPlaceholder')} aria-label={t('repoAI.compareIdsPlaceholder')}
              value={compareIds} onChange={(e) => setCompareIds(e.target.value)} style={{ flex: 1, minWidth: 180 }} />
            <input placeholder={t('repoAI.compareAttrsPlaceholder')} aria-label={t('repoAI.compareAttrsPlaceholder')}
              value={compareAttrs} onChange={(e) => setCompareAttrs(e.target.value)} style={{ flex: 2, minWidth: 220 }} />
            <button disabled={!compareIds.trim()} onClick={runCompare}>{t('repoAI.compare')}</button>
          </div>
          <p className="hint">{t('repoAI.attrsNote')}</p>
          {comparison && (
            <div style={{ overflowX: 'auto', marginTop: 12 }}>
              <table className="grid">
                {/* The attribute headers echo what was typed into the box above,
                    so they are data rather than furniture. */}
                <thead><tr><th>{t('repoAI.colContract')}</th>
                  {comparison.columns.map((c) => <th key={c.key} data-i18n="data">{c.label}</th>)}</tr></thead>
                <tbody>
                  {comparison.rows.map((r) => (
                    <tr key={r.sr_no}>
                      <td><Link to={`/contracts/${r.sr_no}`}>#{r.sr_no}</Link><div className="hint">{r.vendor_name}</div></td>
                      {comparison.columns.map((c) => (
                        <td key={c.key} className="hint">{r.cells[c.key] || '—'}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
