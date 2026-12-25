import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'
import BarChart from '../components/BarChart'
import { Skeleton, TextSkeleton } from '../components/Skeleton'

const inr = (v) => v.toLocaleString('en-IN')

function ContractSearch() {
  const { t } = useI18n()
  const [vendor, setVendor] = useState('')
  const [month, setMonth] = useState('')
  const [results, setResults] = useState(null)
  const [vendors, setVendors] = useState([])
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  async function search(e) {
    e?.preventDefault()
    if (!vendor && !month) return
    setBusy(true)
    setError(null)
    try {
      const params = new URLSearchParams()
      if (vendor) params.set('q', vendor)
      if (month) params.set('expiry_month', month)
      const res = await api.get(`/contracts?${params}`)
      setResults(res)
      setVendors(vendor ? await api.get(`/vendors?q=${encodeURIComponent(vendor)}`) : [])
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card">
      <h3>{t('dashboard.searchContracts')}</h3>
      <form className="toolbar" onSubmit={search}>
        <input placeholder={t('dashboard.vendorPlaceholder')} aria-label={t('dashboard.vendorPlaceholder')}
          value={vendor} onChange={(e) => setVendor(e.target.value)} style={{ minWidth: 220 }} />
        <label style={{ margin: 0, whiteSpace: 'nowrap' }} htmlFor="dashboard-expiring-in-month">{t('dashboard.expiringInMonth')}</label>
        <input id="dashboard-expiring-in-month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        <button disabled={busy || (!vendor && !month)}>{t('action.search')}</button>
        {results && (
          <button type="button" className="secondary" onClick={() => { setResults(null); setVendors([]); setVendor(''); setMonth('') }}>
            {t('action.clear')}
          </button>
        )}
      </form>
      {error && <div className="error">{error}</div>}
      {results && (
        <>
          {vendors.length > 0 && (
            <p>
              Matching vendors:{' '}
              {vendors.slice(0, 8).map((v, i) => (
                <span key={v.id}>{i > 0 && ' · '}<Link to={`/vendors/${v.id}`}>{v.name}</Link></span>
              ))}
            </p>
          )}
          <p className="hint">{month
            ? t('dashboard.searchResultsMonth', { count: results.total, month })
            : t('dashboard.searchResults', { count: results.total })}</p>
          <table className="grid">
            <thead>
              <tr><th>#</th><th>{t('dashboard.colVendor')}</th><th>{t('dashboard.colService')}</th>
                <th>{t('dashboard.colDepartment')}</th><th>{t('dashboard.colEndDate')}</th>
                <th>{t('dashboard.colValue')}</th><th>{t('dashboard.colStatus')}</th></tr>
            </thead>
            <tbody>
              {results.items.map((c) => (
                <tr key={c.sr_no}>
                  <td><Link to={`/contracts/${c.sr_no}`}>{c.sr_no}</Link></td>
                  <td>{c.vendor_name}</td>
                  <td>{c.contract_service}</td>
                  <td>{c.department_name || '—'}</td>
                  <td>{c.end_date || '—'}</td>
                  <td>{c.contract_value != null ? `${c.currency} ${c.contract_value.toLocaleString('en-IN')}` : '—'}</td>
                  <td><span className={`badge ${c.status}`}>{c.status}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}

function toQuery(params) {
  const p = new URLSearchParams()
  Object.entries(params || {}).forEach(([k, v]) => { if (v !== '' && v != null) p.set(k, v) })
  return p.toString()
}

function SavedViews() {
  const { t } = useI18n()
  const [views, setViews] = useState([])
  useEffect(() => { api.get('/saved-filters').then(setViews).catch(() => {}) }, [])
  if (views.length === 0) return null
  return (
    <div className="card">
      <h3>{t('dashboard.savedViews')}</h3>
      <div className="toolbar" style={{ margin: 0 }}>
        {views.map((v) => (
          <Link key={v.id} className="btn secondary" to={`/contracts?${toQuery(v.params)}`}>{v.name}</Link>
        ))}
      </div>
    </div>
  )
}

/**
 * What this person has to decide, and how late it already is.
 *
 * Until this card existed there was no approval queue anywhere — pending
 * approvals were on no dashboard and in no task list, and the only route to one
 * was the emailed link. A missed email meant a draft sat indefinitely with
 * nothing surfacing it.
 *
 * It renders even when empty, unlike the other cards here. "Nothing is waiting
 * on you" is the answer to a question an approver actually has, and a card that
 * vanishes when the queue clears cannot distinguish an empty queue from a
 * broken one.
 */
function AwaitingMyApproval() {
  const { t, fmt } = useI18n()
  const [data, setData] = useState(null)
  useEffect(() => { api.get('/dashboard/my-approvals').then(setData).catch(() => {}) }, [])
  if (!data) return null

  return (
    <div className="card">
      <h3>
        {t('dashboard.awaitingApproval')}{' '}
        {data.count > 0 && <span className="badge warn">{fmt.number(data.count)}</span>}{' '}
        {data.overdue > 0 && (
          <span className="badge REJECTED">{t('dashboard.nOverdue', { count: data.overdue })}</span>
        )}
      </h3>
      {data.rows.length === 0 ? (
        <p className="hint">{t('dashboard.noApprovalsWaiting')}</p>
      ) : (
        <table className="grid">
          <thead>
            <tr><th>{t('dashboard.colDraft')}</th><th>{t('dashboard.colStage')}</th>
              <th>{t('dashboard.colDue')}</th></tr>
          </thead>
          <tbody>
            {data.rows.slice(0, 6).map((row) => (
              <tr key={row.approval_id}>
                {/* The draft's own title. */}
                <td data-i18n="data">
                  <Link to={`/authoring/drafts/${row.draft_id}`}>
                    {row.draft_title || `#${row.draft_id}`}
                  </Link>
                </td>
                {/* The stage is named by whoever wrote the approval policy. */}
                <td data-i18n="data">{row.stage_name}</td>
                <td>
                  {row.due_at
                    ? (row.overdue
                      ? <span className="badge REJECTED">{fmt.date(row.due_at)}</span>
                      : fmt.date(row.due_at))
                    : t('common.none')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

function MyTasks() {
  const { t } = useI18n()
  const [tasks, setTasks] = useState([])
  useEffect(() => { api.get('/tasks?mine=true&status=open').then((r) => setTasks(r.tasks)).catch(() => {}) }, [])
  if (tasks.length === 0) return null
  const today = new Date().toISOString().slice(0, 10)
  return (
    <div className="card">
      <h3>{t('dashboard.myOpenTasks')} <span className="badge warn">{tasks.length}</span></h3>
      <table className="grid">
        <thead><tr><th>{t('dashboard.colTask')}</th><th>{t('dashboard.colDue')}</th><th>{t('dashboard.colPriority')}</th></tr></thead>
        <tbody>
          {tasks.slice(0, 6).map((t) => (
            <tr key={t.id}>
              <td>{t.title}</td>
              <td>{t.due_date ? (t.due_date < today ? <span className="badge REJECTED">{t.due_date}</span> : t.due_date) : '—'}</td>
              <td>{t.priority === 'high' ? <span className="badge warn">high</span> : t.priority}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Link className="btn secondary" to="/tasks" style={{ marginTop: 8 }}>All tasks →</Link>
    </div>
  )
}

function Workload() {
  const { t } = useI18n()
  const [wl, setWl] = useState(null)
  useEffect(() => { api.get('/dashboard/workload').then(setWl).catch(() => {}) }, [])
  if (!wl || wl.total_pending === 0) return null
  return (
    <div className="card">
      <h3>{t('dashboard.workload')}</h3>
      <p className="hint">
        {wl.unassigned_pending
          ? t('dashboard.workloadHintUnassigned', { pending: wl.total_pending, unassigned: wl.unassigned_pending })
          : t('dashboard.workloadHint', { pending: wl.total_pending })}
      </p>
      <table className="grid">
        <thead><tr><th>{t('dashboard.colAssignee')}</th><th>{t('dashboard.colPending')}</th>
          <th>{t('dashboard.colStale')}</th><th>{t('dashboard.colWithEndDate')}</th></tr></thead>
        <tbody>
          {wl.rows.map((r) => (
            <tr key={r.assignee_id ?? 'unassigned'}>
              <td>{r.unassigned ? <em>{t('dashboard.unassigned')}</em> : r.assignee_name}</td>
              <td>{r.pending}</td>
              <td>{r.stale > 0 ? <span className="badge warn">{r.stale}</span> : r.stale}</td>
              <td>{r.with_end_date}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function UpcomingMilestones() {
  const { t } = useI18n()
  const [ms, setMs] = useState([])
  useEffect(() => { api.get('/dashboard/upcoming-milestones').then(setMs).catch(() => {}) }, [])
  if (ms.length === 0) return null
  return (
    <div className="card">
      <h3>{t('dashboard.upcomingMilestones')}</h3>
      <table className="grid">
        <thead><tr><th>{t('dashboard.colContract')}</th><th>{t('dashboard.colVendor')}</th>
          <th>{t('dashboard.colMilestone')}</th><th>{t('dashboard.colDue')}</th></tr></thead>
        <tbody>
          {ms.map((m) => (
            <tr key={m.id}>
              <td><Link to={`/contracts/${m.contract_id}`}>#{m.contract_id}</Link></td>
              <td>{m.vendor || '—'}</td>
              <td>{m.title}</td>
              <td>{m.due_date} {m.overdue && <span className="badge REJECTED">overdue</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// F3: obligations, playbook risk and spend — four phases of work that were
// previously invisible from the landing page.
function PortfolioPanel({ data }) {
  const { t, fmt } = useI18n()
  const ob = data.obligations
  const risk = data.risk
  const spend = data.spend
  if (!ob && !risk && !spend) return null

  return (
    <div className="split">
      {ob && (
        <div className="pane card">
          <h3>{t('dashboard.obligations')}</h3>
          <div className="statgrid">
            <div className="stat">
              <div className="num"><Link to="/obligations?status=PENDING">{ob.open}</Link></div>
              <div className="label">{t('dashboard.open')}</div>
            </div>
            <div className="stat">
              <div className="num" style={ob.overdue ? { color: 'var(--danger, #b5361f)' } : undefined}>
                <Link to="/obligations?overdue=true">{ob.overdue}</Link>
              </div>
              <div className="label">{t('dashboard.overdue')}</div>
            </div>
            <div className="stat">
              <div className="num">{ob.due_30}</div>
              <div className="label">{t('dashboard.dueIn30')}</div>
            </div>
          </div>
          {(ob.by_type || []).length > 0 && (
            <p className="hint" style={{ marginTop: 8 }}>
              {ob.by_type.map((row) => `${t(`obligationType.${row.type}`)} ${row.count}`).join(' · ')}
            </p>
          )}
        </div>
      )}

      {risk && (
        <div className="pane card">
          <h3>{t('dashboard.playbookRisk')}</h3>
          <div className="statgrid">
            <div className="stat">
              <div className="num"><Link to="/contracts?risk_level=high">{risk.high}</Link></div>
              <div className="label">{t('dashboard.highRisk')}</div>
            </div>
            <div className="stat">
              <div className="num"><Link to="/contracts?risk_level=medium">{risk.medium}</Link></div>
              <div className="label">{t('dashboard.medium')}</div>
            </div>
            <div className="stat">
              <div className="num"><Link to="/contracts?risk_level=low">{risk.low}</Link></div>
              <div className="label">{t('dashboard.low')}</div>
            </div>
            <div className="stat">
              <div className="num"><Link to="/contracts?legal_hold=true">{risk.legal_hold}</Link></div>
              <div className="label">{t('dashboard.onLegalHold')}</div>
            </div>
          </div>
          {risk.unscored > 0 && (
            <p className="hint" style={{ marginTop: 8 }}>
              {t('dashboard.unscored', { count: risk.unscored })}
            </p>
          )}
          {spend && (
            <p className="hint" style={{ marginTop: 8 }}>
              {t('dashboard.spendUnderManagement')} <strong>{fmt.currency(spend.under_management, spend.base_currency)}</strong>
            </p>
          )}
        </div>
      )}
    </div>
  )
}

export default function Dashboard() {
  const { t, fmt } = useI18n()
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [window, setWindow] = useState('30')
  const [includePending, setIncludePending] = useState(
    () => localStorage.getItem('cms_dash_include_pending') === 'true')

  useEffect(() => {
    setData(null)
    api.get(`/dashboard${includePending ? '?include_pending=true' : ''}`).then(setData).catch((e) => setError(e.message))
  }, [includePending])

  function togglePending(v) {
    setIncludePending(v)
    localStorage.setItem('cms_dash_include_pending', v ? 'true' : 'false')
  }

  if (error) return <div className="error">{error}</div>
  if (!data) {
    return (
      <div>
        <h2>{t('dashboard.title')}</h2>
        <div className="statgrid">
          {Array.from({ length: 6 }).map((_, i) => (
            <div className="stat" key={i}>
              <Skeleton width="48px" height={28} style={{ marginBottom: 8 }} />
              <Skeleton width="80%" height={12} />
            </div>
          ))}
        </div>
        <div className="split">
          <div className="pane card"><Skeleton width="60%" height={16} style={{ marginBottom: 14 }} /><TextSkeleton lines={5} /></div>
          <div className="pane card"><Skeleton width="60%" height={16} style={{ marginBottom: 14 }} /><TextSkeleton lines={5} /></div>
        </div>
      </div>
    )
  }

  const expiring = data.expiring[window]
  return (
    <div>
      <div className="toolbar" style={{ alignItems: 'center' }}>
        <h2 style={{ margin: 0 }}>{t('dashboard.title')}</h2>
        <span className="spacer" />
        <label className="toolbar" style={{ margin: 0, gap: 6, cursor: 'pointer', whiteSpace: 'nowrap' }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={includePending}
            onChange={(e) => togglePending(e.target.checked)} />
          {t('dashboard.includePending')}
        </label>
      </div>
      {includePending && <p className="hint">{t('dashboard.includePendingHint')}</p>}
      <SavedViews />
      <PortfolioPanel data={data} />
      <AwaitingMyApproval />
      <MyTasks />
      <Workload />
      <UpcomingMilestones />
      <ContractSearch />
      <div className="statgrid">
        <div className="stat">
          <div className="num"><Link to="/contracts?status=PENDING_VALIDATION">{data.pending_validation}</Link></div>
          <div className="label">{t('dashboard.pendingValidation')}</div>
        </div>
        <div className="stat">
          <div className="num"><Link to="/contracts?status=VALIDATED">{data.total_validated}</Link></div>
          <div className="label">{t('dashboard.activeValidated')}</div>
        </div>
        <div className="stat">
          <div className="num"><Link to="/contracts?status=VALIDATED&expiring_days=30">{data.expiring['30'].count}</Link></div>
          <div className="label">{t('dashboard.expiringIn', { days: 30 })}</div>
        </div>
        <div className="stat">
          <div className="num"><Link to="/contracts?status=VALIDATED&expiring_days=60">{data.expiring['60'].count}</Link></div>
          <div className="label">{t('dashboard.expiringIn', { days: 60 })}</div>
        </div>
        <div className="stat">
          <div className="num"><Link to="/contracts?status=VALIDATED&expiring_days=90">{data.expiring['90'].count}</Link></div>
          <div className="label">{t('dashboard.expiringIn', { days: 90 })}</div>
        </div>
        <div className="stat">
          <div className="num"><Link to="/ingestion?status=FAILED">{data.failed_extractions.length}</Link></div>
          <div className="label">{t('dashboard.failedExtractions')}</div>
        </div>
      </div>

      <div className="split">
        <div className="pane card">
          <h3>{t('dashboard.expirations12Months')}</h3>
          <BarChart
            data={(data.expiry_by_month || []).map((m) => ({
              label: fmt.date(`${m.month}-01`, { month: 'short', year: '2-digit' }),
              value: m.count,
            }))}
          />
        </div>
        <div className="pane card">
          <h3>{t('dashboard.activeByDepartment')}</h3>
          <BarChart
            data={(data.departments || []).map((d) => ({ label: d.name, value: d.contract_count }))}
          />
        </div>
      </div>

      <div className="card">
        <h3>{t('dashboard.activeValueByDepartment')}</h3>
        <p className="hint">{t('dashboard.activeValidatedHint')}</p>
        <BarChart
          data={(data.departments || []).map((d) => ({ label: d.name, value: d.total_value }))}
          format={inr}
        />
      </div>

      <div className="split">
        <div className="pane card">
          <h3>{t('dashboard.activeByEntity')}</h3>
          <BarChart
            data={(data.entities || []).map((e) => ({ label: e.name, value: e.contract_count }))}
          />
        </div>
        <div className="pane card">
          <h3>{t('dashboard.activeValueByEntity')}</h3>
          <BarChart
            data={(data.entities || []).map((e) => ({ label: e.name, value: e.total_value }))}
            format={inr}
          />
        </div>
      </div>

      <div className="card">
        <h3>{t('dashboard.entityTable')}</h3>
        <p className="hint">{t('dashboard.activeValidatedHint')}</p>
        <table className="grid">
          <thead><tr><th>{t('dashboard.colSigningEntity')}</th><th>{t('dashboard.colContracts')}</th><th>{t('dashboard.colTotalValue')}</th></tr></thead>
          <tbody>
            {(data.entities || []).map((e) => (
              <tr key={e.name}>
                <td>{e.name}</td>
                <td>
                  {e.name === '(unspecified)'
                    ? e.contract_count
                    : <Link to={`/contracts?status=VALIDATED&signing_entity=${encodeURIComponent(e.name)}`}>{e.contract_count}</Link>}
                </td>
                <td>{fmt.number(e.total_value)}</td>
              </tr>
            ))}
            {(data.entities || []).length === 0 && (
              <tr><td colSpan="3" className="hint">{t('dashboard.noActiveContracts')}</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h3>{t('dashboard.upcomingByDepartment')}</h3>
        <div className="toolbar">
          <select aria-label={t('dashboard.windowLabel')} value={window} onChange={(e) => setWindow(e.target.value)}>
            <option value="30">{t('dashboard.next30')}</option>
            <option value="60">{t('dashboard.next60')}</option>
            <option value="90">{t('dashboard.next90')}</option>
          </select>
        </div>
        {Object.keys(expiring.by_department).length === 0 && <p className="hint">{t('dashboard.nothingExpiring')}</p>}
        {Object.entries(expiring.by_department).map(([dept, contracts]) => (
          <div key={dept} style={{ marginBottom: 14 }}>
            <strong>{dept}</strong> ({contracts.length})
            <table className="grid">
              <thead>
                <tr><th>#</th><th>{t('dashboard.colVendor')}</th><th>{t('dashboard.colService')}</th><th>{t('dashboard.colEndDate')}</th></tr>
              </thead>
              <tbody>
                {contracts.map((c) => (
                  <tr key={c.sr_no}>
                    <td><Link to={`/contracts/${c.sr_no}`}>#{c.sr_no}</Link></td>
                    <td>{c.vendor_name}</td>
                    <td>{c.contract_service}</td>
                    <td>{c.end_date}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>

      <div className="card">
        <h3>{t('dashboard.departmentTable')}</h3>
        <table className="grid">
          <thead><tr><th>{t('dashboard.colDepartment')}</th><th>{t('dashboard.colContracts')}</th><th>{t('dashboard.colTotalValue')}</th></tr></thead>
          <tbody>
            {data.departments.map((d) => (
              <tr key={d.name}>
                <td>{d.name}</td>
                <td>{d.id ? <Link to={`/contracts?status=VALIDATED&department_id=${d.id}`}>{d.contract_count}</Link> : d.contract_count}</td>
                <td>{fmt.number(d.total_value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h3>{t('dashboard.recentIngestion')}</h3>
        <table className="grid">
          <thead><tr><th>{t('dashboard.colFile')}</th><th>{t('dashboard.colStatus')}</th><th>{t('dashboard.colDetected')}</th></tr></thead>
          <tbody>
            {data.recent_ingestion.map((f) => (
              <tr key={f.id}>
                <td>{f.filename}</td>
                <td><span className={`badge ${f.status}`}>{f.status}</span></td>
                <td>{fmt.dateTime(f.detected_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
