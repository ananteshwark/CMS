import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'
import { useAuth } from '../auth'
import { confirmDialog } from '../confirm'
import { usePersistedState, clearPersisted } from '../usePersistedState'
import Modal from '../components/Modal'

const K = 'cms_filters_vendors'

// Sortable columns: label + a value accessor + whether it sorts numerically.
// `key` is the sort field the server knows; `labelKey` is what the reader
// sees. Keeping them apart is what stops a translated column from sorting by
// a field name that no longer exists.
const VENDOR_COLUMNS = [
  { key: 'name', labelKey: 'vendors.colVendor', get: (v) => (v.name || '').toLowerCase() },
  { key: 'aliases', labelKey: 'vendors.colAliases', get: (v) => (v.aliases || []).join(', ').toLowerCase() },
  { key: 'addresses', labelKey: 'vendors.colAddresses', get: (v) => (v.addresses || []).join('; ').toLowerCase() },
  { key: 'contracts', labelKey: 'vendors.colContracts', get: (v) => v.contract_count ?? 0, num: true },
]

export default function Vendors() {
  const { t, fmt } = useI18n()
  const { canValidate } = useAuth()
  const [rows, setRows] = useState([])
  const [sort, setSort] = usePersistedState(`${K}_sort`, 'name')
  const [order, setOrder] = usePersistedState(`${K}_order`, 'asc')
  const [q, setQ] = usePersistedState(`${K}_q`, '')
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState({ name: '', aliases: '', addresses: '' })
  const [selected, setSelected] = useState([])          // vendor ids checked for merge
  const [mergeTarget, setMergeTarget] = useState(null)  // survivor id while merge modal open
  const [merges, setMerges] = useState(null)            // recent merges panel (null = hidden)
  const [offset, setOffset] = useState(0)               // server-side pagination cursor
  const [total, setTotal] = useState(0)
  const PAGE_SIZE = 50

  const load = useCallback(() => {
    const params = new URLSearchParams({
      paginate: 'true', sort, order, limit: String(PAGE_SIZE), offset: String(offset),
    })
    if (q) params.set('q', q)
    api.get(`/vendors?${params.toString()}`).then((res) => {
      setRows(res.items || [])
      setTotal(res.total || 0)
    }).catch((e) => setError(e.message))
  }, [q, sort, order, offset])

  useEffect(() => {
    const t = setTimeout(load, 250)
    return () => clearTimeout(t)
  }, [load])

  // Any change to the search/sort resets to the first page.
  useEffect(() => { setOffset(0) }, [q, sort, order])

  function toggle(id) {
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))
  }

  async function create() {
    try {
      await api.post('/vendors', {
        name: form.name,
        aliases: form.aliases.split(',').map((s) => s.trim()).filter(Boolean),
        addresses: form.addresses.split('\n').map((s) => s.trim()).filter(Boolean),
        contacts: [],
      })
      setCreating(false)
      setForm({ name: '', aliases: '', addresses: '' })
      load()
    } catch (e) {
      setError(e.message)
    }
  }

  async function doMerge() {
    setError(null)
    const sources = selected.filter((id) => id !== mergeTarget)
    try {
      const res = await api.post(`/vendors/${mergeTarget}/merge`, { source_ids: sources })
      setMessage(t('vendors.merged', {
        count: res.absorbed.length, target: res.target.name, moved: res.contracts_moved,
      }))
      setSelected([])
      setMergeTarget(null)
      load()
    } catch (e) {
      setError(e.message)
    }
  }

  async function openMerges() {
    setError(null)
    try {
      setMerges(await api.get('/vendors/merges?active_only=true'))
    } catch (e) { setError(e.message) }
  }

  async function undoMerge(batch) {
    if (!await confirmDialog(t('vendors.undoConfirm'))) return
    setError(null)
    try {
      const res = await api.post(`/vendors/merges/${batch.batch_id}/undo`)
      setMessage(t('vendors.restored', { count: res.count, names: res.restored.join(', ') }))
      setMerges(await api.get('/vendors/merges?active_only=true'))
      load()
    } catch (e) { setError(e.message) }
  }

  function toggleSort(key) {
    if (sort === key) setOrder((o) => (o === 'asc' ? 'desc' : 'asc'))
    else { setSort(key); setOrder('asc') }
  }

  const sortedRows = useMemo(() => {
    const col = VENDOR_COLUMNS.find((c) => c.key === sort) || VENDOR_COLUMNS[0]
    const dir = order === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => {
      const av = col.get(a); const bv = col.get(b)
      if (av < bv) return -dir
      if (av > bv) return dir
      return (a.name || '').localeCompare(b.name || '')  // stable tiebreak by name
    })
  }, [rows, sort, order])

  const selectedVendors = rows.filter((v) => selected.includes(v.id))

  return (
    <div>
      <h2>{t('vendors.title')}</h2>
      <div className="toolbar">
        <input placeholder={t('vendors.searchPlaceholder')} aria-label={t('vendors.searchPlaceholder')}
          value={q} onChange={(e) => setQ(e.target.value)} />
        {(q || sort !== 'name' || order !== 'asc') && (
          <button className="secondary" onClick={() => {
            setQ(''); setSort('name'); setOrder('asc')
            clearPersisted(`${K}_q`, `${K}_sort`, `${K}_order`)
          }}>{t('vendors.clearFilters')}</button>
        )}
        <span className="spacer" />
        {canValidate && selected.length >= 2 && (
          <button onClick={() => setMergeTarget(selected[0])}>{t('vendors.mergeN', { count: selected.length })}</button>
        )}
        {canValidate && <button className="secondary" onClick={openMerges}>{t('vendors.recentMerges')}</button>}
        {canValidate && <button onClick={() => setCreating(true)}>+ {t('vendors.newVendor')}</button>}
      </div>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}
      <table className="grid">
        <thead>
          <tr>
            {canValidate && <th></th>}
            {VENDOR_COLUMNS.map((c) => (
              <th key={c.key} className="sortable" style={{ cursor: 'pointer', whiteSpace: 'nowrap' }}
                  title={t('vendors.clickToSort')} onClick={() => toggleSort(c.key)}
                  aria-sort={sort === c.key ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}>
                {t(c.labelKey)}{sort === c.key ? (order === 'asc' ? ' ▲' : ' ▼') : ''}
              </th>
            ))}
            <th></th>
          </tr>
        </thead>
        <tbody>
          {sortedRows.map((v) => (
            <tr key={v.id}>
              {canValidate && (
                <td><input type="checkbox" style={{ width: 'auto' }} aria-label={t('vendors.selectOne', { name: v.name })}
                  checked={selected.includes(v.id)} onChange={() => toggle(v.id)} /></td>
              )}
              <td><Link to={`/vendors/${v.id}`}>{v.name}</Link></td>
              <td>{v.aliases.join(', ') || '—'}</td>
              <td>{(v.addresses || []).join('; ') || '—'}</td>
              <td>{v.contract_count ?? 0}</td>
              <td><Link to={`/vendors/${v.id}`}>{t('vendors.history')}</Link></td>
            </tr>
          ))}
        </tbody>
      </table>

      {total > 0 && (
        <div className="toolbar" style={{ marginTop: 10, alignItems: 'center' }}>
          <span className="hint">
            {rows.length === 0 ? '0' : `${offset + 1}–${offset + rows.length}`} of {total}
          </span>
          <span className="spacer" />
          <button className="secondary" disabled={offset === 0}
                  onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}>← {t('vendors.prev')}</button>
          <button className="secondary" disabled={offset + rows.length >= total}
                  onClick={() => setOffset((o) => o + PAGE_SIZE)}>{t('vendors.next')}</button>
        </div>
      )}

      {creating && (
        <Modal onClose={() => setCreating(false)} label={t('vendors.newVendor')} style={{ maxWidth: 480 }}>
          <h3>{t('vendors.newVendor')}</h3>
          <label htmlFor="vendors-name">{t('vendors.name')}</label>
          <input id="vendors-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <label htmlFor="vendors-aliases-comma-separated">{t('vendors.aliasesLabel')}</label>
          <input id="vendors-aliases-comma-separated" value={form.aliases} onChange={(e) => setForm({ ...form, aliases: e.target.value })} />
          <label htmlFor="vendors-addresses-one-per-line">{t('vendors.addressesLabel')}</label>
          <textarea id="vendors-addresses-one-per-line" rows={2} value={form.addresses} onChange={(e) => setForm({ ...form, addresses: e.target.value })} />
          <div className="toolbar" style={{ marginTop: 12 }}>
            <button disabled={!form.name} onClick={create}>{t('vendors.create')}</button>
            <button className="secondary" onClick={() => setCreating(false)}>{t('action.cancel')}</button>
          </div>
        </Modal>
      )}

      {merges && (
        <Modal onClose={() => setMerges(null)} label={t('vendors.recentMerges')} style={{ maxWidth: 640 }}>
          <h3>{t('vendors.recentMerges')}</h3>
          <p className="hint">{t('vendors.mergesIntro')}</p>
          {merges.length === 0 && <p>{t('vendors.noMerges')}</p>}
          {merges.length > 0 && (
            <table className="grid">
              <thead><tr><th>{t('vendors.colWhen')}</th><th>{t('vendors.colSurvivor')}</th>
                <th>{t('vendors.colAbsorbed')}</th><th>{t('vendors.colContracts')}</th>
                <th>{t('vendors.colBy')}</th><th></th></tr></thead>
              <tbody>
                {merges.map((m) => (
                  <tr key={m.batch_id}>
                    <td>{fmt.dateTime(m.merged_at)}</td>
                    <td><Link to={`/vendors/${m.target_id}`}>{m.target_name}</Link></td>
                    <td>{m.sources.map((s) => s.name).join(', ')}</td>
                    <td>{m.contracts_moved}</td>
                    <td>{m.merged_by || t('audit.system')}</td>
                    <td><button className="danger" onClick={() => undoMerge(m)}>{t('vendors.undo')}</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="toolbar" style={{ marginTop: 12 }}>
            <button className="secondary" onClick={() => setMerges(null)}>{t('action.close')}</button>
          </div>
        </Modal>
      )}

      {mergeTarget && (
        <Modal onClose={() => setMergeTarget(null)} label={t('vendors.mergeTitle')} style={{ maxWidth: 520 }}>
          <h3>{t('vendors.mergeTitle')}</h3>
          <p className="hint">{t('vendors.mergeIntro')}</p>
          <label htmlFor="vendors-keep-survivor">{t('vendors.keepSurvivor')}</label>
          <select id="vendors-keep-survivor" value={mergeTarget} onChange={(e) => setMergeTarget(Number(e.target.value))}>
            {selectedVendors.map((v) => (
              <option key={v.id} value={v.id}>{t('vendors.optionWithCount', { name: v.name, count: v.contract_count ?? 0 })}</option>
            ))}
          </select>
          <p style={{ marginTop: 10 }}>
            {t('vendors.foldingIn', {
              names: selectedVendors.filter((v) => v.id !== mergeTarget).map((v) => v.name).join(', '),
            })}
          </p>
          <div className="toolbar" style={{ marginTop: 12 }}>
            <button onClick={doMerge}>{t('vendors.merge')}</button>
            <button className="secondary" onClick={() => setMergeTarget(null)}>{t('action.cancel')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}
