import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'
import { useAuth } from '../auth'
import MultiSelect from '../components/MultiSelect'
import { TableSkeleton } from '../components/Skeleton'
import { confirmDialog } from '../confirm'
import { StartContractModal } from '../components/StartContractOptions'
import { clearPersisted } from '../usePersistedState'

const STORAGE_KEY = 'cms_filters_contracts'

export default function Contracts() {
  const { t, fmt } = useI18n()
  const { canValidate, canAuthor, isSuperAdmin } = useAuth()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  // Initial values come from the URL first (so shared links / Back work); when
  // the URL carries no filters, fall back to the last-used view saved in
  // localStorage so filters are retained across navigation until cleared.
  const urlEmpty = [...searchParams.keys()].length === 0
  const persisted = (() => {
    if (!urlEmpty) return {}
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') } catch { return {} }
  })()
  const init = (k) => searchParams.get(k) || (persisted[k] != null ? String(persisted[k]) : '')
  const initArr = (k) => {
    const fromUrl = searchParams.getAll(k)
    const v = fromUrl.length ? fromUrl
      : (Array.isArray(persisted[k]) ? persisted[k].map(String)
        : (persisted[k] == null || persisted[k] === '' ? [] : [String(persisted[k])]))
    return v.filter((x) => x !== '' && x != null)  // never carry empty entries into state
  }
  const [data, setData] = useState({ total: 0, items: [] })
  const [departments, setDepartments] = useState([])
  const [types, setTypes] = useState([])
  const [tags, setTags] = useState([])
  const [entities, setEntities] = useState([])
  // Filters are multi-select (arrays). Status defaults to the validated view
  // unless the URL sets it, or explicitly marks "all" (status_all=1).
  const [status, setStatus] = useState(
    searchParams.get('status_all') === '1' ? []
      : (initArr('status').length ? initArr('status')
        : (urlEmpty && 'status' in persisted
          ? (Array.isArray(persisted.status) ? persisted.status.map(String) : [])
          : ['VALIDATED'])))
  const [deptId, setDeptId] = useState(initArr('department_id'))
  const [ctype, setCtype] = useState(initArr('contract_type'))
  const [tagId, setTagId] = useState(initArr('tag_id'))
  const [entity, setEntity] = useState(initArr('signing_entity'))
  const [lifecycle, setLifecycle] = useState(initArr('lifecycle_status'))
  const [phi, setPhi] = useState(init('phi_shared'))   // '' | 'true' | 'false'
  const [riskLevel, setRiskLevel] = useState(initArr('risk_level'))
  const [hold, setHold] = useState(init('legal_hold'))  // '' | 'true' | 'false'
  const [q, setQ] = useState(init('q'))
  const [inText, setInText] = useState(searchParams.get('in_text') === 'true')
  const [expiringDays, setExpiringDays] = useState(init('expiring_days'))
  const [sort, setSort] = useState(init('sort') || 'sr_no')
  const [order, setOrder] = useState(init('order') || 'desc')
  const [page, setPage] = useState(Number(init('page')) || 0)
  const [savedFilters, setSavedFilters] = useState([])
  const [error, setError] = useState(null)
  const [starting, setStarting] = useState(null)   // { title, context } for the four-option chooser
  const [loading, setLoading] = useState(true)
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
  }, [status, deptId, ctype, tagId, entity, lifecycle, phi, riskLevel, hold, q, inText, expiringDays, sort, order])

  // Columns: [label, sortKey]. A null sortKey means the column isn't sortable.
  const COLUMNS = [
    ['#', 'sr_no'], [t('contracts.colCounterparty'), 'vendor'], [t('contracts.colService'), 'service'],
    [t('contracts.colType'), 'type'], [t('contracts.colBusinessUnit'), 'location'],
    [t('contracts.colTags'), null], [t('contracts.colDepartment'), 'department'], [t('contracts.colPo'), 'po'],
    [t('contracts.colStart'), 'start'], [t('contracts.colEnd'), 'end'], [t('contracts.colValue'), 'value'],
    [t('contracts.colStatus'), 'status'], [t('contracts.colLifecycle'), 'lifecycle'],
    [t('contracts.colRisk'), null], [t('contracts.colDocument'), null], [t('contracts.colValidatedBy'), null],
    ['', null],
  ]
  function toggleSort(key) {
    if (!key) return
    if (sort === key) setOrder((o) => (o === 'asc' ? 'desc' : 'asc'))
    else { setSort(key); setOrder('asc') }
  }

  // Coerce a saved value (may be a legacy scalar or an array) to a string array.
  const toArr = (v) => (Array.isArray(v) ? v.map(String) : (v == null || v === '' ? [] : [String(v)]))

  // The filter state as a plain object — the shape persisted in saved views AND
  // in localStorage. Captures EVERY filter/sort so a saved view restores exactly.
  function currentParams() {
    return {
      status, department_id: deptId, contract_type: ctype, tag_id: tagId,
      signing_entity: entity, lifecycle_status: lifecycle, phi_shared: phi || '',
      risk_level: riskLevel, legal_hold: hold || '',
      q: q || '', in_text: inText || false,
      expiring_days: expiringDays || '', sort, order,
    }
  }

  function applyParams(p) {
    setStatus(toArr(p.status))
    setDeptId(toArr(p.department_id))
    setCtype(toArr(p.contract_type))
    setTagId(toArr(p.tag_id))
    setEntity(toArr(p.signing_entity))
    setLifecycle(toArr(p.lifecycle_status))
    setPhi(p.phi_shared != null ? String(p.phi_shared) : '')
    setRiskLevel(toArr(p.risk_level))
    setHold(p.legal_hold != null ? String(p.legal_hold) : '')
    setQ(p.q || '')
    setInText(!!p.in_text)
    setExpiringDays(p.expiring_days != null ? String(p.expiring_days) : '')
    if (p.sort) setSort(p.sort)
    if (p.order) setOrder(p.order)
  }

  // Reset every filter to its default and forget the persisted view.
  function clearFilters() {
    setStatus(['VALIDATED']); setDeptId([]); setCtype([]); setTagId([]); setEntity([])
    setLifecycle([]); setPhi(''); setRiskLevel([]); setHold('')
    setQ(''); setInText(false); setExpiringDays('')
    setSort('sr_no'); setOrder('desc'); setPage(0)
    clearPersisted(STORAGE_KEY)
  }

  function buildParams() {
    const p = new URLSearchParams()
    // Skip empty entries — an empty department_id/tag_id would fail int parsing
    // on the backend (these can sneak in from a persisted/saved view).
    const addAll = (key, arr) => (arr || []).forEach((v) => {
      if (v !== '' && v != null) p.append(key, v)
    })
    addAll('status', status)
    addAll('department_id', deptId)
    addAll('contract_type', ctype)
    addAll('tag_id', tagId)
    addAll('signing_entity', entity)
    addAll('lifecycle_status', lifecycle)
    addAll('risk_level', riskLevel)
    if (phi) p.set('phi_shared', phi)
    if (hold) p.set('legal_hold', hold)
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

  // Renewing is still usually a duplicate, so that option arrives pre-selected —
  // but an author who wants to start from the current template, or from the
  // counterparty's paper, no longer has to work around the button.
  function renew(c) {
    setStarting({
      title: `Renew contract #${c.sr_no}`,
      context: { sourceContract: c, linkAs: 'renewal', contractType: c.contract_type || '' },
    })
  }

  async function openDraft(d) {
    setStarting(null)
    if (d.reused && !await confirmDialog('A renewal draft for this contract is already in the queue. Open it?')) return
    navigate(`/authoring/drafts/${d.id}`)
  }

  async function deleteContract(srNo) {
    if (!await confirmDialog(`Delete contract #${srNo}? It moves to Data Retention where it can be restored or purged.`)) return
    setError(null)
    try {
      await api.del(`/contracts/${srNo}`)
      const params = buildParams()
      params.set('sort', sort); params.set('order', order)
      params.set('limit', PAGE); params.set('offset', page * PAGE)
      setData(await api.get(`/contracts?${params}`))
    } catch (e) { setError(e.message) }
  }

  const hasActiveFilter = !!(phi || status.length || deptId.length || ctype.length || tagId.length
    || entity.length || lifecycle.length || q || inText || expiringDays)

  useEffect(() => {
    const t = setTimeout(() => {
      const params = buildParams()
      params.set('sort', sort); params.set('order', order)
      params.set('limit', PAGE); params.set('offset', page * PAGE)
      setLoading(true)
      api.get(`/contracts?${params}`).then(setData).catch((e) => setError(e.message)).finally(() => setLoading(false))
    }, 250)
    return () => clearTimeout(t)
  }, [status, deptId, ctype, tagId, entity, lifecycle, phi, riskLevel, hold, q, inText, expiringDays, page, sort, order])

  // Mirror the active filters/sort/page into the URL (replacing history, not
  // stacking entries) so leaving the page and returning via Back restores them.
  useEffect(() => {
    const p = buildParams()
    if (status.length === 0) p.set('status_all', '1')  // mark explicit "All statuses" so Back doesn't re-default
    if (sort !== 'sr_no') p.set('sort', sort)
    if (order !== 'desc') p.set('order', order)
    if (page) p.set('page', String(page))
    setSearchParams(p, { replace: true })
    // Persist the full filter set so it's retained on the next visit until cleared.
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(currentParams())) } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, deptId, ctype, tagId, entity, lifecycle, phi, riskLevel, hold, q, inText, expiringDays, sort, order, page])

  const maxPage = Math.max(0, Math.ceil(data.total / PAGE) - 1)

  return (
    <div>
      <h2>{t('contracts.title')}</h2>
      <div className="toolbar">
        <span className="hint" style={{ fontWeight: 600 }}>{t('contracts.savedViews')}</span>
        {savedFilters.length === 0 && <span className="hint">{t('contracts.noSavedViews')}</span>}
        {savedFilters.map((f) => (
          <span key={f.id} className="saved-view">
            <button className="secondary" style={{ borderRadius: '10px 0 0 10px' }} onClick={() => applyParams(f.params)}>{f.name}</button>
            <button className="secondary" style={{ borderRadius: '0 10px 10px 0', padding: '7px 8px' }}
              title={t('contracts.deleteSavedView')} aria-label={t('contracts.deleteSavedView')}
              onClick={() => deleteSavedView(f.id)}>×</button>
          </span>
        ))}
        <span className="spacer" />
        <button className="secondary" disabled={!hasActiveFilter} onClick={clearFilters}>{t('contracts.clearFilters')}</button>
        <button className="secondary" disabled={!hasActiveFilter} onClick={saveCurrentView}>{t('contracts.saveCurrentView')}</button>
      </div>
      <div className="toolbar">
        {/* The status and lifecycle values are the server's own enum names.
            The option a person reads is translated; the value sent back is
            not, because the filter has to keep meaning the same thing. */}
        <MultiSelect allLabel={t('contracts.allStatuses')} noun={t('contracts.statuses')} value={status} onChange={setStatus}
          options={['PENDING_VALIDATION', 'VALIDATED', 'REJECTED', 'ARCHIVED']
            .map((v) => ({ value: v, label: t(`status.${v}`) }))} />
        <MultiSelect allLabel={t('contracts.allLifecycles')} noun={t('contracts.lifecycles')} value={lifecycle} onChange={setLifecycle}
          options={['ACTIVE', 'EXPIRED', 'RENEWED', 'TERMINATED']
            .map((v) => ({ value: v, label: t(`lifecycle.${v}`) }))} />
        <MultiSelect allLabel={t('contracts.allDepartments')} noun={t('contracts.departments')} value={deptId} onChange={setDeptId}
          options={departments.map((d) => ({ value: String(d.id), label: d.name }))} />
        <MultiSelect allLabel={t('contracts.allTypes')} noun={t('contracts.types')} value={ctype} onChange={setCtype} options={types} />
        <MultiSelect allLabel={t('contracts.allEntities')} noun={t('contracts.entities')} value={entity} onChange={setEntity} options={entities} />
        <MultiSelect allLabel={t('contracts.allTags')} noun={t('contracts.tags')} value={tagId} onChange={setTagId}
          options={tags.map((tag) => ({ value: String(tag.id), label: tag.name }))} />
        <select aria-label={t('contracts.phiAny')} value={phi} onChange={(e) => setPhi(e.target.value)} title={t('contracts.phiTitle')}>
          <option value="">{t('contracts.phiAny')}</option>
          <option value="true">{t('contracts.phiYes')}</option>
          <option value="false">{t('contracts.phiNo')}</option>
        </select>
        <MultiSelect allLabel={t('contracts.anyRisk')} noun={t('contracts.risks')} value={riskLevel} onChange={setRiskLevel}
          options={[{ value: 'high', label: t('contracts.riskHigh') }, { value: 'medium', label: t('contracts.riskMedium') }, { value: 'low', label: t('contracts.riskLow') }]} />
        <select aria-label={t('contracts.holdAny')} value={hold} onChange={(e) => setHold(e.target.value)} title={t('contracts.holdTitle')}>
          <option value="">{t('contracts.holdAny')}</option>
          <option value="true">{t('contracts.holdOn')}</option>
          <option value="false">{t('contracts.holdOff')}</option>
        </select>
        <input placeholder={t('contracts.searchPlaceholder')} aria-label={t('contracts.searchPlaceholder')}
          value={q} onChange={(e) => setQ(e.target.value)} />
        <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400, whiteSpace: 'nowrap' }}>
          <input type="checkbox" style={{ width: 'auto' }} checked={inText} onChange={(e) => setInText(e.target.checked)} /> {t('contracts.inDocumentText')}
        </label>
        {expiringDays && (
          <button type="button" className="as-button tag-chip" title={t('contracts.clearExpiry')}
            onClick={() => setExpiringDays('')}>
            {t('contracts.expiringChip', { days: expiringDays })}
          </button>
        )}
        <span className="hint">{t('contracts.totalCount', { count: data.total })}</span>
        <span className="spacer" />
        <button className="secondary" title={t('contracts.exportXlsxTitle')} onClick={() => {
          const p = buildParams(); p.set('sort', sort); p.set('order', order)
          api.download(`/contracts/export?${p}`, 'contracts_export.xlsx')
        }}>{t('contracts.exportXlsx')}</button>
        <button className="secondary" title={t('contracts.exportCsvTitle')} onClick={() => {
          const p = buildParams(); p.set('sort', sort); p.set('order', order); p.set('fmt', 'csv')
          api.download(`/contracts/export?${p}`, 'contracts_export.csv')
        }}>{t('contracts.exportCsv')}</button>
        <button className="secondary" title={t('contracts.calendarTitle')} onClick={() => {
          api.download(`/contracts/calendar.ics?${buildParams()}`, 'contract_expirations.ics')
        }}>{t('contracts.calendar')}</button>
        {canValidate && <Link className="btn secondary" to="/contracts/import">{t('contracts.import')}</Link>}
        {canValidate && (
          <button onClick={() => setStarting({ title: t('contracts.newContract'), context: {} })}>+ {t('contracts.newContract')}</button>
        )}
        {/* Recording an already-signed contract is not authoring, so it keeps its own form. */}
        {canValidate && <Link className="btn secondary" to="/contracts/new" title={t('contracts.recordSignedTitle')}>{t('contracts.recordSigned')}</Link>}
      </div>
      {error && <div className="error">{error}</div>}
      <table className="grid">
        <thead>
          <tr>
            {COLUMNS.map(([label, key], i) => (
              <th key={i}
                  onClick={() => toggleSort(key)}
                  className={key ? 'sortable' : undefined}
                  title={key ? t('contracts.clickToSort') : undefined}
                  aria-sort={key && sort === key ? (order === 'asc' ? 'ascending' : 'descending') : (key ? 'none' : undefined)}
                  style={key ? { cursor: 'pointer', whiteSpace: 'nowrap' } : undefined}>
                {label}{key && sort === key ? (order === 'asc' ? ' ▲' : ' ▼') : ''}
              </th>
            ))}
          </tr>
        </thead>
        {loading && data.items.length === 0 && <TableSkeleton rows={10} cols={16} />}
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
                  ? c.tags.map((tag) => (
                      <span key={tag.id} className="tag-chip" style={tag.color ? { borderColor: tag.color, color: tag.color } : undefined}>{tag.name}</span>
                    ))
                  : '—'}
              </td>
              <td>{c.department_name || '—'}</td>
              <td>{c.po_number || '—'}</td>
              <td>{c.start_date}</td>
              <td>{c.end_date}</td>
              <td>{c.contract_value != null ? fmt.number(c.contract_value) : '—'}</td>
              <td><span className={`badge ${c.status}`}>{t(`status.${c.status}`)}</span></td>
              <td><span className={`badge ${c.lifecycle_status}`}>{t(`lifecycle.${c.lifecycle_status}`)}</span></td>
              <td style={{ whiteSpace: 'nowrap' }}>
                {c.risk_level
                  ? <span className={`badge ${c.risk_level === 'high' ? 'REJECTED' : c.risk_level === 'medium' ? 'warn' : 'VALIDATED'}`}
                          title={t('contracts.riskScoreTitle', { score: c.risk_score })}>{t(`risk.${c.risk_level}`)}</span>
                  : <span className="hint">—</span>}
                {c.legal_hold && <span className="badge REJECTED" title={t('contracts.underLegalHold')} style={{ marginLeft: 4 }}>🔒</span>}
              </td>
              {/* The source document's own file name — how people refer to a
                  contract before it has a vendor and a number. Truncated in the
                  cell, full name on hover. */}
              <td className="filename-cell" title={c.document_filename || undefined}>
                {c.document_filename || <span className="hint">—</span>}
              </td>
              <td>{c.validated_by_name || <span className="hint">—</span>}</td>
              <td>
                <div className="toolbar" style={{ margin: 0 }}>
                  <Link className="btn secondary" to={`/contracts/${c.sr_no}`}>{t('contracts.viewDetails')}</Link>
                  {canAuthor && <button className="secondary" onClick={() => renew(c)} title={t('contracts.renewTitle')}>{t('contracts.renew')}</button>}
                  {isSuperAdmin && <button className="danger" onClick={() => deleteContract(c.sr_no)} title={t('contracts.deleteTitle')}>{t('action.delete')}</button>}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="toolbar" style={{ marginTop: 12 }}>
        <button className="secondary" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>{t('contracts.prev')}</button>
        <span className="hint">{t('contracts.pageOf', { page: page + 1, total: maxPage + 1 })}</span>
        <button className="secondary" disabled={page >= maxPage} onClick={() => setPage((p) => p + 1)}>{t('contracts.next')}</button>
      </div>

      {starting && (
        <StartContractModal
          title={starting.title}
          context={starting.context}
          onClose={() => setStarting(null)}
          onCreated={openDraft}
        />
      )}
    </div>
  )
}
