import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { useI18n, useT } from '../i18n'

// Phase I: what the AI produced, whether a human kept it, how the golden sets
// score, and which prompt/model each feature runs on.

const OUTCOME_BADGE = { accepted: 'VALIDATED', edited: 'warn', rejected: 'REJECTED' }

function Stat({ label, value, tone }) {
  return (
    <div className="stat">
      <div className="num" style={tone === 'bad' ? { color: 'var(--danger, #b5361f)' } : undefined}>{value}</div>
      <div className="label">{label}</div>
    </div>
  )
}

export default function AiGovernance() {
  const { t, fmt } = useI18n()
  const { isAdmin } = useAuth()
  const [tab, setTab] = useState('runs')
  const [runs, setRuns] = useState([])
  const [stats, setStats] = useState(null)
  const [evals, setEvals] = useState(null)
  const [registry, setRegistry] = useState(null)
  const [feature, setFeature] = useState('')
  const [unjudged, setUnjudged] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState(null)

  const load = useCallback(() => {
    const p = new URLSearchParams({ limit: '100' })
    if (feature) p.set('feature', feature)
    if (unjudged) p.set('unjudged', 'true')
    api.get(`/ai/runs?${p}`).then((r) => setRuns(r.runs)).catch((e) => setError(e.message))
    api.get('/ai/stats').then(setStats).catch(() => {})
  }, [feature, unjudged])
  useEffect(() => { load() }, [load])
  useEffect(() => {
    if (isAdmin) api.get('/ai/registry').then((r) => setRegistry(r.features)).catch(() => {})
  }, [isAdmin])

  async function judge(id, outcome) {
    try { await api.post(`/ai/runs/${id}/outcome`, { outcome }); load() }
    catch (e) { setError(e.message) }
  }
  async function runEvals() {
    setRunning(true); setError(null)
    try { setEvals(await api.post('/ai/evals/run')) }
    catch (e) { setError(e.message) }
    finally { setRunning(false) }
  }

  const features = [...new Set(runs.map((r) => r.feature))].sort()

  return (
    <div>
      <h2>{t('aiGov.title')}</h2>
      <p className="hint">{t('aiGov.intro')}</p>
      {error && <div className="error">{error}</div>}

      {stats && (
        <div className="statgrid">
          <Stat label={t('aiGov.runsRecorded')} value={fmt.number(stats.total_runs)} />
          <Stat label={t('aiGov.judged')} value={fmt.number(stats.judged)} />
          <Stat label={t('aiGov.acceptanceRate')}
            value={stats.acceptance_rate != null ? `${Math.round(stats.acceptance_rate * 100)}%` : '—'}
            tone={stats.acceptance_rate != null && stats.acceptance_rate < 0.5 ? 'bad' : undefined} />
        </div>
      )}

      <div className="tabs" style={{ margin: '10px 0' }}>
        <button className={`secondary${tab === 'runs' ? ' active' : ''}`} onClick={() => setTab('runs')}>{t('aiGov.tabRuns')}</button>
        <button className={`secondary${tab === 'evals' ? ' active' : ''}`} onClick={() => setTab('evals')}>{t('aiGov.tabEvals')}</button>
        {isAdmin && <button className={`secondary${tab === 'registry' ? ' active' : ''}`} onClick={() => setTab('registry')}>{t('aiGov.tabRegistry')}</button>}
      </div>

      {tab === 'runs' && (
        <>
          <div className="card">
            <div className="toolbar" style={{ margin: 0, flexWrap: 'wrap' }}>
              {/* Feature names are the server's own keys and are sent back as
                  typed; only the "all" option is a label. */}
              <select aria-label={t('aiGov.featuresFilter')} value={feature} onChange={(e) => setFeature(e.target.value)}>
                <option value="">{t('aiGov.allFeatures')}</option>
                {features.map((f) => <option key={f} value={f}>{f}</option>)}
              </select>
              <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
                <input type="checkbox" style={{ width: 'auto' }} checked={unjudged}
                  onChange={(e) => setUnjudged(e.target.checked)} /> {t('aiGov.needsVerdict')}
              </label>
            </div>
          </div>
          <table className="grid">
            <thead><tr>
              <th>{t('aiGov.colWhen')}</th><th>{t('aiGov.colFeature')}</th><th>{t('aiGov.colSource')}</th>
              <th>{t('aiGov.colOutput')}</th><th>{t('aiGov.colModel')}</th><th>{t('aiGov.colVerdict')}</th>
            </tr></thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="hint" style={{ whiteSpace: 'nowrap' }}>
                    {r.created_at ? fmt.dateTime(r.created_at) : '—'}
                  </td>
                  <td>
                    {r.feature}
                    {!r.ai_used && <span className="badge ARCHIVED" style={{ marginLeft: 4 }} title={t('aiGov.ruleTitle')}>{t('aiGov.rule')}</span>}
                    {r.verified === false && <span className="badge REJECTED" style={{ marginLeft: 4 }}>{t('aiGov.unverified')}</span>}
                  </td>
                  <td>{r.entity_type === 'contract' && r.entity_id
                    ? <Link to={`/contracts/${r.entity_id}`}>#{r.entity_id}</Link>
                    : <span className="hint">—</span>}</td>
                  <td className="hint" style={{ maxWidth: 380 }}>
                    {(r.output || '').slice(0, 160)}
                    {!r.ai_used && r.error && (
                      <div style={{ color: 'var(--required)', marginTop: 2 }} title={r.error}>
                        ⚠ {r.error.slice(0, 140)}
                      </div>
                    )}
                  </td>
                  <td className="hint" style={{ whiteSpace: 'nowrap' }}>
                    {r.model || '—'}<br />{r.prompt_version || ''}
                    {r.latency_ms != null && <> · {r.latency_ms}ms</>}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {r.outcome
                      ? <span className={`badge ${OUTCOME_BADGE[r.outcome] || ''}`}>{t(`outcome.${r.outcome}`)}</span>
                      : (
                        <div className="toolbar" style={{ margin: 0 }}>
                          <button className="secondary" onClick={() => judge(r.id, 'accepted')}
                                  title={t('aiGov.keptAsIs')} aria-label={t('aiGov.keptAsIs')}>✓</button>
                          <button className="secondary" onClick={() => judge(r.id, 'edited')}
                                  title={t('aiGov.keptEdited')} aria-label={t('aiGov.keptEdited')}>✎</button>
                          <button className="danger" onClick={() => judge(r.id, 'rejected')}
                                  title={t('aiGov.discarded')} aria-label={t('aiGov.discarded')}>✗</button>
                        </div>
                      )}
                  </td>
                </tr>
              ))}
              {runs.length === 0 && <tr><td colSpan="6" className="hint">{t('aiGov.noRuns')}</td></tr>}
            </tbody>
          </table>
        </>
      )}

      {tab === 'evals' && (
        <div className="card">
          <div className="toolbar" style={{ marginTop: 0 }}>
            <h3 style={{ margin: 0 }}>{t('aiGov.goldenSets')}</h3>
            <span className="spacer" />
            <button disabled={running} onClick={runEvals}>{running ? t('aiGov.running') : t('aiGov.runEvals')}</button>
          </div>
          <p className="hint">{t('aiGov.evalsIntro')}</p>
          {evals && (
            <>
              <div className={evals.ok ? 'success' : 'error'}>
                {evals.ok ? '✓ ' : '✗ '}
                {t('aiGov.evalsSummary', {
                  verdict: evals.ok ? t('aiGov.allPassing') : t('aiGov.regressions'),
                  passed: evals.passed, total: evals.total, pct: Math.round(evals.score * 100),
                })}
              </div>
              <table className="grid" style={{ marginTop: 10 }}>
                <thead><tr><th>{t('aiGov.colSuite')}</th><th>{t('aiGov.colPassed')}</th>
                  <th>{t('aiGov.colScore')}</th><th>{t('aiGov.colFailures')}</th></tr></thead>
                <tbody>
                  {evals.suites.map((s) => (
                    <tr key={s.name}>
                      <td>{s.name}</td>
                      <td>{s.passed}/{s.total}</td>
                      <td>
                        <span className={`badge ${s.failed === 0 ? 'VALIDATED' : 'REJECTED'}`}>
                          {Math.round(s.score * 100)}%
                        </span>
                      </td>
                      <td className="hint">
                        {s.failures.length === 0 ? '—' : (
                          <ul style={{ margin: 0, paddingLeft: 16 }}>
                            {s.failures.map((f, i) => <li key={i}>{f}</li>)}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}

      {tab === 'evals' && <RetrievalQuality />}

      {tab === 'registry' && registry && (
        <div className="card">
          <h3>{t('aiGov.promptsModels')}</h3>
          <p className="hint">{t('aiGov.registryIntro')}</p>
          <table className="grid">
            <thead><tr><th>{t('aiGov.colFeature')}</th><th>{t('aiGov.colVersion')}</th>
              <th>{t('aiGov.colModel')}</th><th>{t('aiGov.colPrompt')}</th></tr></thead>
            <tbody>
              {registry.map((f) => (
                <tr key={f.feature}>
                  <td>
                    {f.feature}
                    {f.cheap_ok && <span className="badge" style={{ marginLeft: 4 }} title={t('aiGov.cheapOkTitle')}>{t('aiGov.cheapOk')}</span>}
                  </td>
                  <td>
                    {f.version}
                    {f.customized && <span className="badge warn" style={{ marginLeft: 4 }}>{t('aiGov.custom')}</span>}
                  </td>
                  <td className="hint">{f.model || '—'}{f.model_override && <span className="badge warn" style={{ marginLeft: 4 }}>{t('aiGov.routed')}</span>}</td>
                  <td className="hint" style={{ maxWidth: 420 }}>
                    <details>
                      <summary>{(f.prompt || '').slice(0, 70)}…</summary>
                      <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.75rem' }}>{f.prompt}</pre>
                    </details>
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

function ProviderTable({ data }) {
  const t = useT()
  return (
    <table className="grid" style={{ marginTop: 6 }}>
      <thead>
        <tr>
          <th>{t('aiGov.colProvider')}</th>
          {data.cutoffs.map((k) => <th key={k}>{t('aiGov.recallAt', { k })}</th>)}
          <th>{t('aiGov.mrr')}</th><th>{t('aiGov.missed')}</th>
        </tr>
      </thead>
      <tbody>
        {data.results.map((r) => (
          <tr key={r.provider}>
            <td>
              {r.provider}
              {r.provider === data.active && <span className="hint"> {t('aiGov.inUse')}</span>}
            </td>
            {r.unavailable
              ? <td colSpan={data.cutoffs.length + 2} className="hint">{r.unavailable}</td>
              : (
                <>
                  {data.cutoffs.map((k) => <td key={k}>{r.recall[String(k)] ?? '—'}</td>)}
                  <td>{r.mrr}</td>
                  <td className="hint">{r.misses.length}</td>
                </>
              )}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/**
 * Whether search actually finds the right clause.
 *
 * The separability eval above can pass while the answer sits at rank forty, so
 * this measures recall@k over a corpus instead. Both sets are shown because the
 * gap between them is the finding: a hand-built synonym list lifts the
 * questions it was written for and generalises to none of the others.
 */
function RetrievalQuality() {
  const t = useT()
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    let cancelled = false
    api.get('/ai/retrieval-quality')
      .then((d) => { if (!cancelled) setData(d) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [])

  if (error) return <div className="card"><div className="error">{error}</div></div>
  if (!data) return null

  const held = data.held_out
  const misses = (held.results.find((r) => r.provider === held.active) || {}).misses || []

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>{t('aiGov.retrievalTitle')}</h3>
      <p className="hint">{t('aiGov.retrievalIntro', { count: held.corpus_size })}</p>

      {/* The development row is the one people would otherwise quote, so each
          set says plainly what its number means. */}
      <h4 style={{ marginBottom: 2 }}>{t('aiGov.heldOut')}</h4>
      <p className="hint" style={{ margin: 0 }}>{t('aiGov.heldOutBlurb')}</p>
      <ProviderTable data={held} />

      <h4 style={{ marginBottom: 2, marginTop: 16 }}>{t('aiGov.development')}</h4>
      <p className="hint" style={{ margin: 0 }}>{t('aiGov.developmentBlurb')}</p>
      <ProviderTable data={data.development} />

      {misses.length > 0 && (
        <>
          <h4 style={{ marginBottom: 6, marginTop: 16 }}>{t('aiGov.missesTitle')}</h4>
          <table className="grid">
            <thead><tr><th>{t('aiGov.colQuestion')}</th><th>{t('aiGov.colWanted')}</th>
              <th>{t('aiGov.colCameBack')}</th></tr></thead>
            <tbody>
              {misses.map((m) => (
                <tr key={m.query}>
                  <td>{m.query}</td>
                  <td className="hint">{m.expected.join(', ')}</td>
                  <td className="hint">{m.returned.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}
