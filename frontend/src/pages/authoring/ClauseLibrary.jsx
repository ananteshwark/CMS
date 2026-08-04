import { useEffect, useState } from 'react'
import { api } from '../../api'
import { useAuth } from '../../auth'

const RISK = ['', 'VENDOR_FAVOURABLE', 'BALANCED', 'COMPANY_FAVOURABLE']
const STATUS = ['', 'DRAFT', 'APPROVED', 'DEPRECATED']

export default function ClauseLibrary() {
  const { isAdmin, isLegal } = useAuth()
  const [ai, setAi] = useState(null)
  const [taxonomy, setTaxonomy] = useState([])
  const [stats, setStats] = useState([])
  const [rows, setRows] = useState([])
  const [type, setType] = useState('')
  const [risk, setRisk] = useState('')
  const [status, setStatus] = useState('')
  const [q, setQ] = useState('')
  const [mostUsed, setMostUsed] = useState(false)
  const [selected, setSelected] = useState(null)
  const [learn, setLearn] = useState(null)
  const [challenged, setChallenged] = useState([])
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)

  const loadStats = () => api.get('/clauses/stats').then(setStats).catch(() => {})
  useEffect(() => {
    api.get('/clauses/taxonomy').then((r) => setTaxonomy(r.types)).catch(() => {})
    api.get('/clauses/ai-status').then(setAi).catch(() => {})
    api.get('/authoring/insights/most-challenged').then((r) => setChallenged(r.slice(0, 8))).catch(() => {})
    loadStats()
  }, [])

  useEffect(() => {
    const p = new URLSearchParams()
    if (type) p.set('clause_type', type)
    if (risk) p.set('risk_posture', risk)
    if (status) p.set('status', status)
    if (q) p.set('q', q)
    if (mostUsed) p.set('most_used', 'true')
    const t = setTimeout(() => api.get(`/clauses?${p}`).then(setRows).catch((e) => setError(e.message)), 200)
    return () => clearTimeout(t)
  }, [type, risk, status, q, mostUsed])

  async function open(v) {
    setSelected(await api.get(`/clauses/${v.id}`).catch(() => null))
  }

  async function act(fn) {
    try { await fn(); setMessage('Updated'); loadStats(); if (selected) open(selected) }
    catch (e) { setError(e.message) }
  }

  async function runLearn(reset) {
    setError(null)
    setMessage(`Learning clauses from existing contracts${ai && ai.enabled ? ` with ${ai.model}` : ''}…`)
    try {
      const r = await api.post(`/clauses/learn${reset ? '?reset=true' : ''}`)
      setLearn(r)
      const aiNote = r.ai ? ` (AI-segmented ${r.ai_used}/${r.processed})` : ' (rule-based)'
      setMessage(`Learned ${r.clauses} clause(s) from ${r.processed} contract(s)${aiNote}.`)
      loadStats()
    } catch (e) { setError(e.message) }
  }

  return (
    <div>
      <h2>Clause Library</h2>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="card">
        <div className="toolbar" style={{ margin: 0 }}>
          <strong>Learned from validated + authored contracts</strong>
          <span className="hint">{stats.reduce((a, s) => a + s.versions, 0)} versions across {stats.length} clause types</span>
          {ai && <span className={`badge ${ai.enabled ? 'VALIDATED' : 'ARCHIVED'}`} title={`Provider: ${ai.provider} · model: ${ai.model || '—'}`}>AI {ai.enabled ? `on (${ai.model})` : 'off'}</span>}
          {isLegal && <button className="secondary" onClick={() => setStatus(status === 'DRAFT' ? '' : 'DRAFT')} title="Clause versions awaiting Legal review">
            {status === 'DRAFT' ? 'Show all' : 'Needs review (Legal)'}
          </button>}
          <span className="spacer" />
          {isAdmin && <button className="secondary" onClick={() => runLearn(false)}>Learn new</button>}
          {isAdmin && <button className="secondary" onClick={() => runLearn(true)}>Re-learn all</button>}
        </div>
      </div>

      {challenged.length > 0 && (
        <div className="card">
          <h3>Most challenged clauses <span className="hint">— across all vendor negotiations</span></h3>
          <table className="grid">
            <thead><tr><th>Clause type</th><th>Challenged</th><th>Accepted</th><th>Rejected</th></tr></thead>
            <tbody>
              {challenged.map((c) => (
                <tr key={c.clause_type}>
                  <td><span style={{ cursor: 'pointer', color: '#14508a' }} onClick={() => setType(c.clause_type)}>{c.clause_type}</span></td>
                  <td>{c.challenged}</td><td>{c.accepted}</td><td>{c.rejected}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="split">
        <div className="pane" style={{ flex: '0 0 260px' }}>
          <div className="card">
            <h3>Clause types</h3>
            <div style={{ maxHeight: '60vh', overflow: 'auto' }}>
              <div className={`clause-type${type === '' ? ' active' : ''}`} onClick={() => setType('')}>All types</div>
              {taxonomy.map((t) => {
                const s = stats.find((x) => x.clause_type === t)
                return (
                  <div key={t} className={`clause-type${type === t ? ' active' : ''}`} onClick={() => setType(t)}>
                    {t} <span className="hint">{s ? `${s.versions}·${s.usage}` : '0'}</span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>

        <div className="pane">
          <div className="toolbar">
            <input placeholder="Search clause text…" value={q} onChange={(e) => setQ(e.target.value)} />
            <select value={risk} onChange={(e) => setRisk(e.target.value)}>
              {RISK.map((r) => <option key={r} value={r}>{r || 'Any risk'}</option>)}
            </select>
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              {STATUS.map((s) => <option key={s} value={s}>{s || 'Any status'}</option>)}
            </select>
            <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
              <input type="checkbox" style={{ width: 'auto' }} checked={mostUsed} onChange={(e) => setMostUsed(e.target.checked)} /> most used
            </label>
          </div>
          <table className="grid">
            <thead><tr><th>Type</th><th>Ver</th><th>Risk</th><th>Status</th><th>Used</th><th /></tr></thead>
            <tbody>
              {rows.map((v) => (
                <tr key={v.id}>
                  <td>{v.clause_type}</td><td>{v.label}</td>
                  <td><span className={`riskbadge ${v.risk_posture}`}>{v.risk_posture.replace('_', ' ').toLowerCase()}</span></td>
                  <td><span className={`badge ${v.status === 'APPROVED' ? 'VALIDATED' : v.status === 'DEPRECATED' ? 'REJECTED' : 'PENDING_VALIDATION'}`}>{v.status}</span></td>
                  <td>{v.usage_count}</td>
                  <td><button className="secondary" onClick={() => open(v)}>View</button></td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan="6" className="hint">No clauses — run “Learn new”.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {selected && (
        <div className="modal-backdrop" onClick={() => setSelected(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{selected.clause_type} · {selected.label}</h3>
            <div className="toolbar" style={{ margin: '0 0 8px' }}>
              <span className={`riskbadge ${selected.risk_posture}`}>{selected.risk_posture.replace('_', ' ').toLowerCase()}</span>
              <span className={`badge ${selected.status === 'APPROVED' ? 'VALIDATED' : 'PENDING_VALIDATION'}`}>{selected.status}</span>
              <span className="hint">used {selected.usage_count}× · {selected.used_by_vendors} vendor(s) · {selected.used_by_departments} dept(s)</span>
              <span className="spacer" />
              <select defaultValue={selected.risk_posture} onChange={(e) => act(() => api.put(`/clauses/versions/${selected.id}`, { risk_posture: e.target.value }))}>
                {RISK.slice(1).map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
              <button className="secondary" onClick={() => act(() => api.post(`/clauses/versions/${selected.id}/summarize`))}>Summarize (AI)</button>
              {isLegal && <button className="secondary" onClick={() => act(() => api.post(`/clauses/versions/${selected.id}/approve`))}>Approve</button>}
              {isLegal && <button className="secondary" onClick={() => act(() => api.post(`/clauses/versions/${selected.id}/deprecate`))}>Deprecate</button>}
            </div>
            {selected.summary && <p className="hint">Difference summary: {selected.summary}</p>}
            <div className="snippet" style={{ whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto' }}>{selected.text}</div>
            {selected.siblings && selected.siblings.length > 0 && (
              <>
                <h4>Other versions</h4>
                <table className="grid">
                  <thead><tr><th>Label</th><th>Risk</th><th>Status</th><th>Used</th><th /></tr></thead>
                  <tbody>
                    {selected.siblings.map((s) => (
                      <tr key={s.id}>
                        <td>{s.label}</td><td>{s.risk_posture}</td><td>{s.status}</td><td>{s.usage_count}</td>
                        <td><button className="secondary" onClick={() => act(() => api.post('/clauses/versions/merge', { keep_id: selected.id, merge_id: s.id }))}>Merge into this</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            <div className="toolbar" style={{ marginTop: 10 }}><button className="secondary" onClick={() => setSelected(null)}>Close</button></div>
          </div>
        </div>
      )}
    </div>
  )
}
