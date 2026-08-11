import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'

export default function Contracts() {
  const { canValidate, canAuthor, isSuperAdmin } = useAuth()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const init = (k) => searchParams.get(k) || ''
  const [data, setData] = useState({ total: 0, items: [] })
  const [departments, setDepartments] = useState([])
  const [types, setTypes] = useState([])
  const [tags, setTags] = useState([])
  const [entities, setEntities] = useState([])
  // Default to the validated view unless the URL explicitly sets a status.
  const [status, setStatus] = useState(searchParams.has('status') ? init('status') : 'VALIDATED')
  const [deptId, setDeptId] = useState(init('department_id'))
  const [ctype, setCtype] = useState(init('contract_type'))
  const [tagId, setTagId] = useState(init('tag_id'))
  const [entity, setEntity] = useState(init('signing_entity'))
  const [lifecycle, setLifecycle] = useState(init('lifecycle_status'))
  const [q, setQ] = useState(init('q'))
  const [inText, setInText] = useState(searchParams.get('in_text') === 'true')
  const [expiringDays, setExpiringDays] = useState(init('expiring_days'))
  const [sort, setSort] = useState(init('sort') || 'sr_no')
  const [order, setOrder] = useState(init('order') || 'desc')
  const [page, setPage] = useState(Number(init('page')) || 0)
  const [savedFilters, setSavedFilters] = useState([])
  const [error, setError] = useState(null)
  const PAGE = 50

  const loadSaved = () => api.get('/saved-filters').then(setSavedFilters).catch(() => {})

  useEffect(() => {
    api.get('/departments').then(setDepartments).catch(() => {})
    api.get('/contracts/types').then((r) => setTypes(r.types)).catch(() => {})
    api.get('/tags').then(setTags).catch(() => {})
    api.get('/contracts/signing-entities').then((r) => setEntities(r.entities)).catch(() => {})
    loadSaved()
  }, [])
  // Reset to page 1 when a filter/sort changes — but not on the initial mount,
  // so a page restored from the URL (e.g. via the browser Back button) survives.
  const firstRender = useRef(true)
  useEffect(() => {
    if (firstRender.current) { firstRender.current = false; return }
    setPage(0)
  }, [status, deptId, ctype, tagId, entity, lifecycle, q, inText, expiringDays, sort, order])

  // Columns: [label, sortKey]. A null sortKey means the column isn't sortable.
  const COLUMNS = [
    ['#', 'sr_no'], ['Vendor', 'vendor'], ['Service', 'service'], ['Type', 'type'],
    ['Location', 'location'], ['Tags', null], ['Department', 'department'], ['PO', 'po'],
    ['Start', 'start'], ['End', 'end'], ['Value', 'value'], ['Status', 'status'],
    ['Lifecycle', 'lifecycle'], ['', null],
  ]
  function toggleSort(key) {
    if (!key) return
    if (sort === key) setOrder((o) => (o === 'asc' ? 'desc' : 'asc'))
    else { setSort(key); setOrder('asc') }
  }

  // The filter state as a plain object — the shape persisted in saved views.
  function currentParams() {
    return {
      status: status || '',
      department_id: deptId || '',
      contract_type: ctype || '',
      tag_id: tagId || '',
      signing_entity: entity || '',
      lifecycle_status: lifecycle || '',
      q: q || '',
      in_text: inText || false,
    }
  }

  function applyParams(p) {
    setStatus(p.status || '')
    setDeptId(p.department_id != null ? String(p.department_id) : '')
    setCtype(p.contract_type || '')
    setTagId(p.tag_id != null ? String(p.tag_id) : '')
    setEntity(p.signing_entity || '')
    setLifecycle(p.lifecycle_status || '')
    setQ(p.q || '')
    setInText(!!p.in_text)
  }

  function buildParams() {
    const p = new URLSearchParams()
    if (status) p.set('status', status)
    if (deptId) p.set('department_id', deptId)
    if (ctype) p.set('contract_type', ctype)
    if (tagId) p.set('tag_id', tagId)
    if (entity) p.set('signing_entity', entity)
    if (lifecycle) p.set('lifecycle_status', lifecycle)
    if (q) p.set('q', q)
    if (inText) p.set('in_text', 'true')
    if (expiringDays) p.set('expiring_days', expiringDays)
    return p
  }

  async function saveCurrentView() {
    const name = prompt('Save this filter view as:')
    if (!name || !name.trim()) return
    try {
      await api.post('/saved-filters', { name: name.trim(), params: currentParams() })
      loadSaved()
    } catch (e) { setError(e.message) }
  }

  async function deleteSavedView(id) {
    try {
      await api.del(`/saved-filters/${id}`)
      loadSaved()
    } catch (e) { setError(e.message) }
  }

  async function renew(srNo) {
    try {
      const d = await api.post('/authoring/drafts', { origin: 'duplicate', source_contract_id: srNo, link_as: 'renewal' })
      navigate(`/authoring/drafts/${d.id}`)
    } catch (e) { setError(e.message) }
  }

  async function deleteContract(srNo) {
    if (!confirm(`Delete contract #${srNo}? It moves to Data Retention where it can be restored or purged.`)) return
    setError(null)
    try {
      await api.del(`/contracts/${srNo}`)
      const params = buildParams()
      params.set('sort', sort); params.set('order', order)
      params.set('limit', PAGE); params.set('offset', page * PAGE)
      setData(await api.get(`/contracts?${params}`))
    } catch (e) { setError(e.message) }
  }

  const hasActiveFilter = !!(status || deptId || ctype || tagId || entity || lifecycle || q || inText || expiringDays)

  useEffect(() => {
    const t = setTimeout(() => {
      const params = buildParams()
      params.set('sort', sort); params.set('order', order)
      params.set('limit', PAGE); params.set('offset', page * PAGE)
      api.get(`/contracts?${params}`).then(setData).catch((e) => setError(e.message))
    }, 250)
    return () => clearTimeout(t)
  }, [status, deptId, ctype, tagId, entity, lifecycle, q, inText, expiringDays, page, sort, order])

  // Mirror the active filters/sort/page into the URL (replacing history, not
  // stacking entries) so leaving the page and returning via Back restores them.
  useEffect(() => {
    const p = buildParams()
    p.set('status', status)   // keep even when '' (All) so Back doesn't re-default to VALIDATED
    if (sort !== 'sr_no') p.set('sort', sort)
    if (order !== 'desc') p.set('order', order)
    if (page) p.set('page', String(page))
    setSearchParams(p, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, deptId, ctype, tagId, entity, lifecycle, q, inText, expiringDays, sort, order, page])

  const maxPage = Math.max(0, Math.ceil(data.total / PAGE) - 1)

  return (
    <div>
      <h2>Contracts</h2>
      <div className="toolbar">
        <span className="hint" style={{ fontWeight: 600 }}>Saved views:</span>
        {savedFilters.length === 0 && <span className="hint">none yet</span>}
        {savedFilters.map((f) => (
          <span key={f.id} className="saved-view">
            <button className="secondary" style={{ borderRadius: '10px 0 0 10px' }} onClick={() => applyParams(f.params)}>{f.name}</button>
            <button className="secondary" style={{ borderRadius: '0 10px 10px 0', padding: '7px 8px' }} title="Delete saved view" onClick={() => deleteSavedView(f.id)}>×</button>
          </span>
        ))}
        <span className="spacer" />
        <button className="secondary" disabled={!hasActiveFilter} onClick={saveCurrentView}>Save current view</button>
      </div>
      <div className="toolbar">
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {['PENDING_VALIDATION', 'VALIDATED', 'REJECTED', 'ARCHIVED'].map((s) => <option key={s}>{s}</option>)}
        </select>
        <select value={lifecycle} onChange={(e) => setLifecycle(e.target.value)}>
          <option value="">All lifecycles</option>
          {['ACTIVE', 'EXPIRED', 'RENEWED', 'TERMINATED'].map((s) => <option key={s}>{s}</option>)}
        </select>
        <select value={deptId} onChange={(e) => setDeptId(e.target.value)}>
          <option value="">All departments</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <select value={ctype} onChange={(e) => setCtype(e.target.value)}>
          <option value="">All types</option>
          {types.map((t) => <option key={t}>{t}</option>)}
        </select>
        <select value={entity} onChange={(e) => setEntity(e.target.value)}>
          <option value="">All signing entities</option>
          {entities.map((en) => <option key={en}>{en}</option>)}
        </select>
        <select value={tagId} onChange={(e) => setTagId(e.target.value)}>
          <option value="">All tags</option>
          {tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <input placeholder="Search vendor / PO / service…" value={q} onChange={(e) => setQ(e.target.value)} />
        <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400, whiteSpace: 'nowrap' }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={inText} onChange={(e) => setInText(e.target.checked)} /> in document text
        </label>
        {expiringDays && (
          <span className="tag-chip" style={{ cursor: 'pointer' }} title="Clear expiry filter"
            onClick={() => setExpiringDays('')}>
            Expiring ≤ {expiringDays} days ✕
          </span>
        )}
        <span className="hint">{data.total} contract(s)</span>
        <span className="spacer" />
        <button className="secondary" onClick={() => {
          api.download(`/contracts/export?${buildParams()}`, 'contracts_export.xlsx')
        }}>Export view</button>
        <button className="secondary" title="Download expirations as an iCalendar file" onClick={() => {
          api.download(`/contracts/calendar.ics?${buildParams()}`, 'contract_expirations.ics')
        }}>Calendar</button>
        {canValidate && <Link className="btn secondary" to="/contracts/import">Import</Link>}
        {canValidate && <Link className="btn" to="/contracts/new">+ New contract</Link>}
      </div>
      {error && <div className="error">{error}</div>}
      <table className="grid">
        <thead>
          <tr>
            {COLUMNS.map(([label, key], i) => (
              <th key={i}
                  onClick={() => toggleSort(key)}
                  className={key ? 'sortable' : undefined}
                  title={key ? 'Click to sort' : undefined}
                  style={key ? { cursor: 'pointer', whiteSpace: 'nowrap' } : undefined}>
                {label}{key && sort === key ? (order === 'asc' ? ' ▲' : ' ▼') : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.items.map((c) => (
            <tr key={c.sr_no}>
              <td><Link to={`/contracts/${c.sr_no}`}>{c.sr_no}</Link></td>
              <td>{c.vendor_name}</td>
              <td>{c.contract_service}</td>
              <td>{c.contract_type || '—'}</td>
              <td>{c.location || '—'}</td>
              <td>
                {(c.tags && c.tags.length)
                  ? c.tags.map((t) => (
                      <span key={t.id} className="tag-chip" style={t.color ? { borderColor: t.color, color: t.color } : undefined}>{t.name}</span>
                    ))
                  : '—'}
              </td>
              <td>{c.department_name || '—'}</td>
              <td>{c.po_number || '—'}</td>
              <td>{c.start_date}</td>
              <td>{c.end_date}</td>
              <td>{c.contract_value != null ? c.contract_value.toLocaleString('en-IN') : '—'}</td>
              <td><span className={`badge ${c.status}`}>{c.status}</span></td>
              <td><span className={`badge ${c.lifecycle_status}`}>{c.lifecycle_status}</span></td>
              <td>
                <div className="toolbar" style={{ margin: 0 }}>
                  <Link className="btn secondary" to={`/contracts/${c.sr_no}`}>View details</Link>
                  {canAuthor && <button className="secondary" onClick={() => renew(c.sr_no)} title="Open a renewal copy in the editor with the term rolled forward">Renew</button>}
                  {isSuperAdmin && <button className="danger" onClick={() => deleteContract(c.sr_no)} title="Delete this contract (super admin only)">Delete</button>}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 12 }}>
        <button className="secondary" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>← Prev</button>
        <span className="hint">Page {page + 1} of {maxPage + 1}</span>
        <button className="secondary" disabled={page >= maxPage} onClick={() => setPage((p) => p + 1)}>Next →</button>
      </div>
    </div>
  )
}
