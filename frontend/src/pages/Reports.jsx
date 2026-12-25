import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useI18n, useT } from '../i18n'
import BarChart from '../components/BarChart'

const STAGES = ['DRAFT', 'INTERNAL_REVIEW', 'SHARED_WITH_VENDOR', 'NEGOTIATION', 'INTERNAL_APPROVED', 'OUT_FOR_SIGNATURE']

function Tile({ label, s }) {
  const t = useT()
  const d = (v) => (v == null ? '—' : t('reports.days', { count: v }))
  return (
    <div className="stat">
      <div className="num">{s && s.avg_days != null ? t('reports.days', { count: s.avg_days }) : '—'}</div>
      <div className="label">{label}{s && s.count ? ` · ${t('reports.sampleSize', { count: s.count })}` : ''}
        {s && s.median_days != null && (
          <span className="hint"> · {t('reports.medP90', { med: d(s.median_days), p90: d(s.p90_days) })}</span>
        )}
      </div>
    </div>
  )
}

function CycleTime({ cycle }) {
  const t = useT()
  const d = (v) => (v == null ? '—' : t('reports.days', { count: v }))
  // The stage name is the server's enum; only the word shown is translated.
  const stageLabel = (s) => (STAGES.includes(s) ? t(`stage.${s}`) : s)
  const stages = Object.entries(cycle.stage_durations || {})
  return (
    <div className="card">
      <h3>{t('reports.cycleTime')}</h3>
      <p className="hint">{t('reports.cycleHint')}</p>
      <div className="statgrid">
        <Tile label={t('reports.validationTurnaround')} s={cycle.validation} />
        <Tile label={t('reports.approvalDecision')} s={cycle.approvals?.overall} />
        <Tile label={t('reports.signature')} s={cycle.signature} />
        <Tile label={t('reports.authoringToExecution')} s={cycle.authoring_to_execution} />
      </div>

      {cycle.in_flight?.length > 0 && (
        <>
          <h4 style={{ margin: '14px 0 4px' }}>{t('reports.inFlight')}</h4>
          <table className="grid">
            <thead><tr><th>{t('reports.colStage')}</th><th>{t('reports.colOpen')}</th>
              <th>{t('reports.colAvgAge')}</th><th>{t('reports.colOldest')}</th></tr></thead>
            <tbody>
              {cycle.in_flight.map((r) => (
                <tr key={r.stage}>
                  <td>{stageLabel(r.stage)}</td>
                  <td>{r.count}</td>
                  <td>{d(r.avg_age_days)}</td>
                  <td>{r.max_age_days > 14 ? <span className="badge warn">{d(r.max_age_days)}</span> : d(r.max_age_days)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {stages.length > 0 && (
        <>
          <h4 style={{ margin: '14px 0 4px' }}>{t('reports.avgTimeInStage')}</h4>
          <BarChart data={stages.map(([s, v]) => ({ label: stageLabel(s), value: v.avg_days || 0 }))}
                    format={(v) => t('reports.days', { count: v })} />
        </>
      )}
    </div>
  )
}

function SpendSummary({ summary }) {
  const { t, fmt } = useI18n()
  if (!summary || summary.by_currency.length === 0) return null
  return (
    <div className="card">
      <h3>{t('reports.spend')} <span className="hint">{t('reports.activeContracts', { count: summary.active_contracts })}</span></h3>
      {summary.base_currency && summary.spend_under_management_base != null && (
        <p className="hint">{t('reports.normalisedTotal', {
          amount: fmt.currency(summary.spend_under_management_base, summary.base_currency),
        })}</p>
      )}
      <table className="grid">
        <thead><tr><th>{t('reports.colCurrency')}</th><th>{t('reports.colUnderManagement')}</th>
          <th>{t('reports.colPaid')}</th><th>{t('reports.colInvoiced')}</th><th>{t('reports.colScheduled')}</th>
          <th>{t('reports.colOutstanding')}</th><th>{t('reports.colSavings')}</th></tr></thead>
        <tbody>
          {summary.by_currency.map((b) => (
            <tr key={b.currency}>
              <td><strong>{b.currency}</strong></td>
              <td>{fmt.currency(b.spend_under_management, b.currency)}</td>
              <td>{fmt.currency(b.paid, b.currency)}</td>
              <td>{fmt.currency(b.invoiced, b.currency)}</td>
              <td>{fmt.currency(b.scheduled, b.currency)}</td>
              <td>{fmt.currency(b.outstanding, b.currency)}</td>
              <td className={b.savings > 0 ? 'stat-good' : undefined}>{fmt.currency(b.savings, b.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function Reports() {
  const { t, fmt } = useI18n()
  const [departments, setDepartments] = useState([])
  const [spend, setSpend] = useState([])
  const [analytics, setAnalytics] = useState(null)
  const [conc, setConc] = useState(null)
  const [days, setDays] = useState(90)
  const [deptId, setDeptId] = useState('')
  const [q, setQ] = useState('')
  const [search, setSearch] = useState(null)
  const [cycle, setCycle] = useState(null)
  const [spendSummary, setSpendSummary] = useState(null)
  const [error, setError] = useState(null)

  // The value reports are rupee figures from the server; the reader's locale
  // decides how the digits are grouped, not the currency.
  const inr = (v) => fmt.currency(v, 'INR')

  useEffect(() => {
    api.get('/departments').then(setDepartments).catch(() => {})
    api.get('/reports/vendor-spend').then(setSpend).catch((e) => setError(e.message))
    api.get('/reports/value-analytics').then(setAnalytics).catch(() => {})
    api.get('/reports/vendor-concentration').then(setConc).catch(() => {})
    api.get('/reports/cycle-time').then(setCycle).catch(() => {})
    api.get('/payments/summary').then(setSpendSummary).catch(() => {})
  }, [])

  async function doSearch(e) {
    e.preventDefault()
    try {
      setSearch(await api.get(`/search?q=${encodeURIComponent(q)}`))
    } catch (err) { setError(err.message) }
  }

  return (
    <div>
      <h2>{t('reports.title')}</h2>
      {error && <div className="error">{error}</div>}

      {cycle && <CycleTime cycle={cycle} />}
      {spendSummary && <SpendSummary summary={spendSummary} />}

      <div className="card">
        <h3>{t('reports.globalSearch')}</h3>
        <form className="toolbar" onSubmit={doSearch}>
          <input placeholder={t('reports.searchPlaceholder')} aria-label={t('reports.globalSearch')}
                 value={q} onChange={(e) => setQ(e.target.value)} />
          <button>{t('action.search')}</button>
        </form>
        {search && (
          <>
            <h4>{t('reports.searchVendors', { count: search.vendors.length })}</h4>
            <ul>{search.vendors.map((v) => <li key={v.id}><Link to={`/vendors/${v.id}`}>{v.name}</Link></li>)}</ul>
            <h4>{t('reports.searchContracts', { count: search.contracts.length })}</h4>
            <table className="grid">
              <tbody>
                {search.contracts.map((c) => (
                  <tr key={c.sr_no}>
                    <td><Link to={`/contracts/${c.sr_no}`}>#{c.sr_no}</Link></td>
                    <td>{c.vendor_name}</td><td>{c.po_number}</td><td>{c.contract_service}</td>
                    <td>{fmt.date(c.end_date)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(search.text_matches || []).length > 0 && (
              <>
                <h4>{t('reports.searchInText', { count: search.text_matches.length })}</h4>
                {search.text_matches.map((c) => (
                  <div key={c.sr_no} style={{ marginBottom: 8 }}>
                    <Link to={`/contracts/${c.sr_no}`}>#{c.sr_no} — {c.vendor_name || t('reports.contractFallback')}</Link>
                    {c.snippet && <div className="snippet">{c.snippet}</div>}
                  </div>
                ))}
              </>
            )}
            {(search.drafts || []).length > 0 && (
              <>
                <h4>{t('reports.searchDrafts', { count: search.drafts.length })}</h4>
                <ul>{search.drafts.map((draft) => (
                  <li key={draft.id}>
                    <Link to={`/authoring/drafts/${draft.id}`}>
                      {draft.title || t('reports.draftNumber', { id: draft.id })}
                    </Link>
                    <span className="hint"> · {draft.contract_type || '—'} · {draft.status}</span>
                  </li>
                ))}</ul>
              </>
            )}
            {(search.clauses || []).length > 0 && (
              <>
                <h4>{t('reports.searchClauses', { count: search.clauses.length })}</h4>
                {search.clauses.map((cl) => (
                  <div key={cl.id} style={{ marginBottom: 8 }}>
                    <Link to="/authoring/clauses"><strong>{cl.clause_type}</strong></Link>
                    <span className="hint"> · {cl.label}</span>
                    {cl.playbook_tier && <span className="badge" style={{ marginLeft: 4 }}>{cl.playbook_tier}</span>}
                    <div className="snippet">{cl.snippet}</div>
                  </div>
                ))}
              </>
            )}
            {(search.obligations || []).length > 0 && (
              <>
                <h4>{t('reports.searchObligations', { count: search.obligations.length })}</h4>
                <ul>{search.obligations.map((o) => (
                  <li key={o.id}>
                    <Link to={`/contracts/${o.contract_id}`}>{o.title}</Link>
                    <span className="hint"> · #{o.contract_id} · {o.obligation_type || '—'} · {
                      t('reports.dueDate', { date: o.due_date ? fmt.date(o.due_date) : '—' })
                    }</span>
                  </li>
                ))}</ul>
              </>
            )}
          </>
        )}
      </div>

      {analytics && (
        <div className="card">
          <h3>{t('reports.valueAnalytics')}</h3>
          <div className="statgrid">
            <div className="stat"><div className="num">{inr(analytics.total_value)}</div>
              <div className="label">{t('reports.totalActiveValue')}</div></div>
            <div className="stat"><div className="num">{fmt.number(analytics.total_count)}</div>
              <div className="label">{t('reports.activeValidated')}</div></div>
          </div>
          <div className="split">
            <div className="pane">
              <h4>{t('reports.valueByDepartment')}</h4>
              <BarChart data={analytics.by_department.map((row) => ({ label: row.label, value: row.value }))} format={inr} />
            </div>
            <div className="pane">
              <h4>{t('reports.valueByType')}</h4>
              <BarChart data={analytics.by_type.map((row) => ({ label: row.label, value: row.value }))} format={inr} />
            </div>
          </div>
          <h4 style={{ marginTop: 12 }}>{t('reports.expiringValue')}</h4>
          <BarChart
            data={analytics.expiring_value_by_month.map((m) => ({
              label: fmt.date(`${m.month}-01`, { month: 'short', year: '2-digit' }),
              value: m.value,
            }))}
            format={inr}
          />
          <h4 style={{ marginTop: 12 }}>{t('reports.topVendors')}</h4>
          <table className="grid">
            <thead><tr><th>{t('reports.colVendor')}</th><th>{t('reports.colContracts')}</th>
              <th>{t('reports.colTotalValue')}</th></tr></thead>
            <tbody>
              {analytics.top_vendors.map((v) => (
                <tr key={v.vendor_id}>
                  <td><Link to={`/vendors/${v.vendor_id}`}>{v.label}</Link></td>
                  <td>{v.count}</td>
                  <td>{inr(v.value)}</td>
                </tr>
              ))}
              {analytics.top_vendors.length === 0 && (
                <tr><td colSpan={3} className="hint">{t('reports.noValued')}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {conc && conc.vendor_count > 0 && (
        <div className="card">
          <h3>{t('reports.concentration')}</h3>
          <div className="statgrid">
            <div className="stat"><div className="num">{(conc.hhi * 10000).toFixed(0)}</div>
              <div className="label">{t('reports.hhi', {
                verdict: conc.hhi > 0.25 ? t('reports.hhiConcentrated')
                  : conc.hhi > 0.15 ? t('reports.hhiModerate') : t('reports.hhiDiversified'),
              })}</div></div>
            <div className="stat"><div className="num">{(conc.top_share * 100).toFixed(1)}%</div>
              <div className="label">{t('reports.largestShare')}</div></div>
            <div className="stat"><div className="num">{conc.vendors_for_80pct}</div>
              <div className="label">{t('reports.vendorsFor80')}</div></div>
          </div>
          <table className="grid">
            <thead><tr><th>{t('reports.colVendor')}</th><th>{t('reports.colValue')}</th>
              <th>{t('reports.colShare')}</th><th>{t('reports.colCumulative')}</th><th></th></tr></thead>
            <tbody>
              {conc.vendors.slice(0, 15).map((v) => (
                <tr key={v.vendor_id}>
                  <td><Link to={`/vendors/${v.vendor_id}`}>{v.vendor}</Link></td>
                  <td>{inr(v.value)}</td>
                  <td>{(v.share * 100).toFixed(1)}%</td>
                  <td>{(v.cumulative_share * 100).toFixed(1)}%</td>
                  <td>{v.over_threshold && (
                    <span className="badge warn">{t('reports.overThreshold', { pct: (conc.threshold * 100).toFixed(0) })}</span>
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <h3>{t('reports.exports')}</h3>
        <div className="toolbar">
          <button onClick={() => api.download('/reports/register', 'contract_register.xlsx')}>
            {t('reports.fullRegister')}
          </button>
        </div>
        <div className="toolbar">
          <select aria-label={t('reports.expiryWindow')} value={days} onChange={(e) => setDays(e.target.value)}>
            <option value={30}>{t('reports.days30')}</option>
            <option value={60}>{t('reports.days60')}</option>
            <option value={90}>{t('reports.days90')}</option>
          </select>
          <button onClick={() => api.download(`/reports/expiry?days=${days}`, `expiry_report_${days}d.xlsx`)}>
            {t('reports.expiryReport')}
          </button>
        </div>
        <div className="toolbar">
          <select aria-label={t('reports.departmentSelect')} value={deptId} onChange={(e) => setDeptId(e.target.value)}>
            <option value="">{t('reports.departmentPlaceholder')}</option>
            {departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.name}</option>)}
          </select>
          <button disabled={!deptId} onClick={() => api.download(`/reports/department/${deptId}`, 'department_report.xlsx')}>
            {t('reports.departmentReport')}
          </button>
        </div>
      </div>

      <div className="card">
        <h3>{t('reports.vendorSpend')}</h3>
        <table className="grid">
          <thead><tr><th>{t('reports.colVendor')}</th><th>{t('reports.colContracts')}</th>
            <th>{t('reports.colTotalValue')}</th></tr></thead>
          <tbody>
            {spend.map((r) => (
              <tr key={r.vendor_id}>
                <td><Link to={`/vendors/${r.vendor_id}`}>{r.vendor}</Link></td>
                <td>{r.contract_count}</td>
                <td>{fmt.number(r.total_value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
