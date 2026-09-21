import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { useI18n, useT } from '../i18n'

// Phase J: clause terms as data. "Every contract with uncapped liability" is a
// filter here, not a search that might match a clause saying the opposite.

// `labelKey` is what the reader sees; `filters` is what the server is asked
// for. Keeping them apart is what stops a translated button from filtering on
// a word the API has never heard of.
const PRESETS = [
  { labelKey: 'portfolio.presetUncapped', filters: [{ key: 'liability_capped', op: 'eq', value: false }] },
  { labelKey: 'portfolio.presetAutoRenew', filters: [{ key: 'auto_renews', op: 'eq', value: true }] },
  { labelKey: 'portfolio.presetNotice', filters: [{ key: 'notice_days', op: 'gte', value: 90 }] },
  { labelKey: 'portfolio.presetIndemnify', filters: [{ key: 'indemnity_direction', op: 'eq', value: 'us_to_vendor' }] },
  { labelKey: 'portfolio.presetPayment', filters: [{ key: 'payment_days', op: 'gt', value: 45 }] },
]

// The attributes the extractor knows about, mirroring ATTRIBUTES in
// backend/app/services/clause_attributes.py. A key the server adds and this
// list has not falls back to the humanised key rather than showing "attr.x".
const ATTRIBUTE_KEYS = new Set([
  'liability_cap_basis', 'liability_capped', 'liability_cap_months', 'liability_cap_amount',
  'notice_days', 'auto_renews', 'payment_days', 'uptime_pct', 'indemnity_direction', 'governing_law',
])

function Stat({ label, value, sub, tone }) {
  return (
    <div className="stat">
      <div className="num" style={tone === 'bad' ? { color: 'var(--danger, #b5361f)' } : undefined}>{value}</div>
      <div className="label">{label}</div>
      {sub && <div className="hint">{sub}</div>}
    </div>
  )
}

export default function Portfolio() {
  const { t, fmt } = useI18n()
  const { canValidate } = useAuth()
  const [catalogue, setCatalogue] = useState(null)
  const [exposure, setExposure] = useState(null)
  const [trend, setTrend] = useState(null)
  const [results, setResults] = useState(null)
  const [filters, setFilters] = useState(PRESETS[0].filters)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(null)
  const [error, setError] = useState(null)

  const attrLabel = (key) => (ATTRIBUTE_KEYS.has(key) ? t(`attr.${key}`) : key.replace(/_/g, ' '))

  // A boolean is ours to word; anything else is whatever the extractor read
  // out of the contract and stays as it was written.
  const cellText = (entry) => {
    if (entry == null) return '—'
    const v = entry.value
    if (typeof v === 'boolean') return v ? t('common.yes') : t('common.no')
    return String(v)
  }

  const loadHeadline = useCallback(() => {
    api.get('/portfolio/exposure').then(setExposure).catch((e) => setError(e.message))
    api.get('/portfolio/risk-trend?months=12').then(setTrend).catch(() => {})
  }, [])
  useEffect(() => {
    loadHeadline()
    api.get('/portfolio/attributes').then(setCatalogue).catch(() => {})
  }, [loadHeadline])

  async function run(f) {
    setFilters(f); setError(null)
    try { setResults(await api.post('/portfolio/query', { filters: f, limit: 200 })) }
    catch (e) { setError(e.message) }
  }

  // J3: bulk work is bounded per call, so drive it to completion with feedback.
  async function extractAll() {
    setBusy(true); setError(null); setProgress(t('portfolio.starting'))
    try {
      for (let i = 0; i < 50; i++) {
        const r = await api.post('/portfolio/bulk-ai', { operation: 'attributes', limit: 300 })
        setProgress(t('portfolio.extractProgress', { done: r.processed, remaining: r.remaining }))
        if (r.done) break
      }
      setProgress(t('portfolio.done'))
      loadHeadline()
      if (results) run(filters)
    } catch (e) { setError(e.message); setProgress(null) }
    finally { setBusy(false) }
  }

  const maxHigh = Math.max(1, ...((trend?.series || []).map((b) => b.high_pct)))

  return (
    <div>
      <div className="toolbar" style={{ alignItems: 'center' }}>
        <h2 style={{ margin: 0 }}>{t('portfolio.title')}</h2>
        <span className="spacer" />
        {canValidate && (
          <button className="secondary" disabled={busy} onClick={extractAll}
            title={t('portfolio.extractTitle')}>
            {busy ? t('portfolio.extracting') : t('portfolio.extractTerms')}
          </button>
        )}
      </div>
      <p className="hint">{t('portfolio.intro')}</p>
      {error && <div className="error">{error}</div>}
      {progress && <div className="success">{progress}</div>}

      {exposure && (
        <>
          {exposure.with_attributes < exposure.total && (
            <div className="error" style={{ background: 'var(--warn-bg, #fff6e5)', color: 'inherit' }}>
              {t('portfolio.noTermsYet', {
                count: exposure.total - exposure.with_attributes,
                missing: exposure.total - exposure.with_attributes,
                total: exposure.total,
              })}
            </div>
          )}
          <div className="statgrid">
            <Stat label={t('portfolio.presetUncapped')} value={exposure.uncapped_liability.count}
              tone={exposure.uncapped_liability.count ? 'bad' : undefined}
              sub={t('portfolio.exposed', {
                amount: fmt.currency(exposure.uncapped_liability.value_in_base, exposure.base_currency),
              })} />
            <Stat label={t('portfolio.presetAutoRenew')} value={exposure.auto_renewing} />
            <Stat label={t('portfolio.presetNotice')} value={exposure.long_notice_90d_plus} />
            <Stat label={t('portfolio.presetIndemnify')} value={exposure.we_indemnify_them}
              tone={exposure.we_indemnify_them ? 'bad' : undefined} />
          </div>
        </>
      )}

      {trend && trend.series.length > 0 && (
        <div className="card">
          <h3>{t('portfolio.riskTrend')} <span className="hint">{t('portfolio.riskTrendHint')}</span></h3>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 120, marginTop: 10 }}>
            {trend.series.map((b) => (
              <div key={b.month} style={{ flex: 1, textAlign: 'center' }}
                   title={t('portfolio.trendBarTitle', { month: b.month, high: b.high, total: b.total })}>
                <div style={{
                  height: `${Math.round((b.high_pct / maxHigh) * 90)}px`,
                  background: b.high_pct >= 40 ? 'var(--danger, #b5361f)' : 'var(--accent, #14508a)',
                  borderRadius: '3px 3px 0 0', minHeight: 2,
                }} />
                <div className="hint" style={{ fontSize: '0.625rem', marginTop: 4 }}>{b.month.slice(5)}</div>
              </div>
            ))}
          </div>
          <p className="hint" style={{ marginTop: 8 }}>
            {t('portfolio.nowCounts', {
              high: trend.current.high, medium: trend.current.medium, low: trend.current.low,
            })}
          </p>
        </div>
      )}

      <div className="card">
        <h3>{t('portfolio.ask')}</h3>
        <div className="toolbar" style={{ margin: 0, flexWrap: 'wrap' }}>
          {PRESETS.map((p) => (
            <button key={p.labelKey} className="secondary" onClick={() => run(p.filters)}>{t(p.labelKey)}</button>
          ))}
        </div>
        {catalogue && (
          <p className="hint" style={{ marginTop: 8 }}>
            {t('portfolio.filterableTerms', {
              list: catalogue.attributes.map((a) => attrLabel(a.key)).join(' · '),
            })}
          </p>
        )}
      </div>

      {results && (
        <>
          <div className="toolbar">
            <strong>{t('portfolio.matchCount', { count: results.total })}</strong>
            {results.unextracted > 0 && (
              <span className="hint">{t('portfolio.notExtracted', { count: results.unextracted })}</span>
            )}
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table className="grid">
              <thead><tr>
                <th>#</th><th>{t('portfolio.colCounterparty')}</th><th>{t('portfolio.colType')}</th>
                <th>{t('portfolio.colEnds')}</th><th>{t('portfolio.colRisk')}</th>
                {Object.keys(results.items[0]?.attributes || {}).map((k) => <th key={k}>{attrLabel(k)}</th>)}
              </tr></thead>
              <tbody>
                {results.items.map((r) => (
                  <tr key={r.sr_no}>
                    <td><Link to={`/contracts/${r.sr_no}`}>#{r.sr_no}</Link></td>
                    <td>{r.vendor_name || '—'}</td>
                    <td>{r.contract_type || '—'}</td>
                    <td>{fmt.date(r.end_date)}</td>
                    <td>{r.risk_level
                      ? <span className={`badge ${r.risk_level === 'high' ? 'REJECTED' : r.risk_level === 'medium' ? 'warn' : 'VALIDATED'}`}>{t(`risk.${r.risk_level}`)}</span>
                      : '—'}</td>
                    {Object.entries(r.attributes).map(([k, entry]) => (
                      <td key={k} className="hint" title={entry?.evidence || ''}>{cellText(entry)}</td>
                    ))}
                  </tr>
                ))}
                {results.items.length === 0 && (
                  <tr><td colSpan="8" className="hint">{t('portfolio.nothingMatches')}</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="hint" style={{ marginTop: 6 }}>{t('portfolio.hoverHint')}</p>
        </>
      )}

      <CounterpartyRanking />
    </div>
  )
}

/**
 * Counterparties ranked by what the register knows about them.
 *
 * Deliberately a short list rather than every supplier: the point is where to
 * look first before a renewal, and a table of two hundred rows answers a
 * different question nobody asked.
 */
function CounterpartyRanking() {
  const t = useT()
  const [rows, setRows] = useState(null)
  const [all, setAll] = useState(false)

  useEffect(() => {
    let cancelled = false
    api.get('/vendors/risk/portfolio')
      .then((d) => { if (!cancelled) setRows(d) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  if (!rows || rows.counterparties.length === 0) return null
  const shown = all ? rows.counterparties : rows.counterparties.slice(0, 10)

  return (
    <div className="card">
      <div className="toolbar" style={{ margin: 0, alignItems: 'baseline' }}>
        <h3 style={{ margin: 0 }}>{t('portfolio.ranking')}</h3>
        <span className="hint">{t('portfolio.rankingHint', { max: rows.max_score })}</span>
      </div>
      <table className="grid" style={{ marginTop: 8 }}>
        <thead>
          <tr><th>{t('portfolio.colCounterparty')}</th><th>{t('portfolio.colScore')}</th>
            <th>{t('portfolio.colBand')}</th><th>{t('portfolio.colLiveContracts')}</th><th></th></tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <tr key={r.vendor_id}>
              <td><Link to={`/vendors/${r.vendor_id}`}>{r.vendor}</Link></td>
              <td>{r.score}</td>
              <td>
                <span className={`badge ${r.band === 'high' ? 'REJECTED' : r.band === 'medium' ? 'warn' : 'VALIDATED'}`}>
                  {t(`risk.${r.band}`)}
                </span>
              </td>
              <td className="hint">{r.contract_count}</td>
              <td className="hint">
                {r.disagrees && t('portfolio.recordedAs', { rating: r.stated_rating })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.counterparties.length > shown.length && (
        <button className="secondary" style={{ marginTop: 8 }} onClick={() => setAll(true)}>
          {t('portfolio.showAll', { count: rows.counterparties.length })}
        </button>
      )}
    </div>
  )
}
