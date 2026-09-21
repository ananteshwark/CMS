import { cloneElement, isValidElement, useEffect, useId, useRef, useState } from 'react'
import { api } from '../api'
import { useT } from '../i18n'
import CustomFields from './CustomFields'

// ---- Live date <-> tenure math (mirrors backend app/services/dates.py) ----
// End dates are inclusive: 1 year from 2025-01-01 ends 2025-12-31 (start + n - 1 day).
function _parseISO(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '')
  return m ? { y: +m[1], mo: +m[2], d: +m[3] } : null
}
function _iso({ y, mo, d }) {
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}
function _daysInMonth(y, mo) { return new Date(Date.UTC(y, mo, 0)).getUTCDate() }
function _addDays(dt, n) {
  const j = new Date(Date.UTC(dt.y, dt.mo - 1, dt.d) + n * 86400000)
  return { y: j.getUTCFullYear(), mo: j.getUTCMonth() + 1, d: j.getUTCDate() }
}
function _addMonths(dt, months) {
  const total = dt.y * 12 + (dt.mo - 1) + months
  const y = Math.floor(total / 12)
  const mo = (total % 12) + 1
  return { y, mo, d: Math.min(dt.d, _daysInMonth(y, mo)) }
}
function _tenureToMonths(numStr, unit) {
  const n = parseFloat(numStr)
  if (!n || n <= 0) return null
  return unit === 'Years' ? Math.round(n * 12) : Math.round(n)
}
export function monthsFromTenure(s) {
  const m = /(\d+(?:\.\d+)?)\s*(year|month)/i.exec(s || '')
  if (!m) return null
  return _tenureToMonths(m[1], /year/i.test(m[2]) ? 'Years' : 'Months')
}
function _formatMonths(total) {
  if (!total || total <= 0) return null
  if (total % 12 === 0) { const y = total / 12; return `${y} Year${y !== 1 ? 's' : ''}` }
  return `${total} Month${total !== 1 ? 's' : ''}`
}
// End date from start + N months (inclusive), as an ISO string.
export function endFromStartMonths(startISO, months) {
  const s = _parseISO(startISO)
  if (!s || !months) return null
  return _iso(_addDays(_addMonths(s, months), -1))
}
// Whole-month/year tenure label from two dates (inclusive end).
function tenureFromDates(startISO, endISO) {
  const s = _parseISO(startISO), e = _parseISO(endISO)
  if (!s || !e) return null
  const ep = _addDays(e, 1)  // inclusive end
  if (Date.UTC(ep.y, ep.mo - 1, ep.d) <= Date.UTC(s.y, s.mo - 1, s.d)) return null
  let y = ep.y - s.y, mo = ep.mo - s.mo, d = ep.d - s.d
  if (d < 0) {
    mo -= 1
    let by = ep.y, bm = ep.mo - 1
    if (bm < 1) { bm = 12; by -= 1 }
    d += _daysInMonth(by, bm)
  }
  if (mo < 0) { y -= 1; mo += 12 }
  return _formatMonths(y * 12 + mo + (d >= 15 ? 1 : 0))
}

const CONFIDENCE_KEY = {
  signing_entity: 'signing_entity',
  vendor_name_raw: 'vendor',
  vendor_address: 'vendor_address',
  start_date: 'start_date',
  end_date: 'end_date',
  contract_tenure: 'contract_tenure',
  po_number: 'po_number',
  contract_value: 'contract_value',
  currency: 'currency',
  iks_signing_authority: 'iks_signing_authority',
  vendor_signing_authority: 'vendor_signing_authority',
  contract_service: 'contract_service',
  service_summary: 'service_summary',
  payment_term: 'payment_term',
  notice_period: 'notice_period',
  location: 'location',
}

// Fields that block validation. Fetched from the server so the form cannot
// disagree with the rule that actually rejects the save; this is the fallback
// used until that request lands (and if it fails).
const DEFAULT_MANDATORY = [
  'signing_entity', 'vendor_name_raw', 'start_date', 'end_date',
  'department_id', 'contract_service', 'po_number',
]

export function useMandatoryFields() {
  const [fields, setFields] = useState(DEFAULT_MANDATORY)
  useEffect(() => {
    api.get('/contracts/mandatory-fields')
      .then((r) => setFields((r.mandatory || []).map((m) => m.form_field || m.field)))
      .catch(() => {})
  }, [])
  return fields
}

export function fieldClass(contract, field, threshold = 0.8, mandatory = []) {
  const classes = []
  const key = CONFIDENCE_KEY[field]
  const conf = contract.confidence?.[key]
  if (typeof conf === 'number' && conf < threshold) classes.push('field-low-confidence')
  if ((contract.derived_fields || []).includes(field)) classes.push('field-derived')
  if ((contract.learned_fields || []).includes(field)) classes.push('field-derived')
  if (mandatory.includes(field)) classes.push('field-mandatory')
  return classes.join(' ')
}

// The asterisk alone read as decoration; required fields now carry it in the
// accent colour with a title, so what will block a save is visible at a glance.
export function RequiredMark() {
  const t = useT()
  return <span className="req-mark" title={t('contractForm.requiredMark')}> *</span>
}

// `label` is the field's own name, translated from `field.<name>` — the same
// key the validation screen's suggestion tables use, so the two cannot drift
// into two different words for one column.
function Field({ contract, field, children, threshold, mandatory = [] }) {
  const t = useT()
  const key = CONFIDENCE_KEY[field]
  const conf = contract.confidence?.[key]
  const derived = (contract.derived_fields || []).includes(field)
  const learned = (contract.learned_fields || []).includes(field)
  const required = mandatory.includes(field)
  // The label used to sit beside the control with nothing tying the two
  // together, so every field on this form — the whole validation screen and
  // the new-contract form — was an unlabelled box to a screen reader. The
  // linting did not see it: the label has text and the rule stops there. Axe
  // in a browser did, which is the argument for running both.
  const generated = useId()
  const child = isValidElement(children) ? children : null
  const controlId = child?.props?.id || generated
  return (
    <div className={fieldClass(contract, field, threshold, mandatory)}>
      <label htmlFor={controlId}>
        {t(`field.${field}`)}{required && <RequiredMark />}
        {typeof conf === 'number' && conf < threshold && (
          <span className="hint warn"> {t('contractForm.lowConfidence', { pct: (conf * 100).toFixed(0) })}</span>
        )}
        {derived && (
          <span className="hint derived"> {t('contractForm.derivedNote', {
            how: t(field === 'start_date' || field === 'end_date'
              ? 'contractForm.autoDerived' : 'contractForm.autoAdjusted'),
          })}</span>
        )}
        {learned && <span className="hint derived"> {t('contractForm.learnedNote')}</span>}
      </label>
      {child ? cloneElement(child, { id: controlId }) : children}
    </div>
  )
}

// `id` lands on the search box rather than the wrapper, so the Field label
// above points at the thing a person actually types into.
export function VendorPicker({ id, value, rawName, onPick, onCreate }) {
  const t = useT()
  const [query, setQuery] = useState(rawName || '')
  const [options, setOptions] = useState([])
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState(null)
  const box = useRef(null)

  useEffect(() => {
    if (!value) return
    api.get('/vendors').then((vendors) => {
      const v = vendors.find((x) => x.id === value)
      if (v) { setPicked(v); setQuery(v.name) }
    }).catch(() => {})
  }, [value])

  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => {
      api.get(`/vendors?q=${encodeURIComponent(query)}`).then(setOptions).catch(() => {})
    }, 250)
    return () => clearTimeout(timer)
  }, [query, open])

  return (
    <div ref={box} style={{ position: 'relative' }}>
      <input
        id={id}
        value={query}
        placeholder={t('contractForm.vendorSearchPlaceholder')}
        onFocus={() => setOpen(true)}
        onChange={(e) => { setQuery(e.target.value); setPicked(null); setOpen(true) }}
        onBlur={() => setTimeout(() => setOpen(false), 200)}
      />
      {picked && <div className="hint">{t('contractForm.attachedTo', { id: picked.id, name: picked.name })}</div>}
      {!picked && <div className="hint warn">{t('contractForm.notAttached')}</div>}
      {open && (
        <div style={{
          position: 'absolute', zIndex: 20, background: '#fff', border: '1px solid #c6d0da',
          borderRadius: 6, width: '100%', maxHeight: 220, overflow: 'auto', boxShadow: '0 6px 18px rgba(0,0,0,.12)',
        }}>
          {options.map((v) => (
            <button key={v.id} type="button" className="as-button"
              style={{ padding: '7px 10px', display: 'block', width: '100%' }}
              onMouseDown={() => { setPicked(v); setQuery(v.name); onPick(v); setOpen(false) }}
              onClick={() => { setPicked(v); setQuery(v.name); onPick(v); setOpen(false) }}>
              {v.name} <span className="hint">({t('search.vendorContracts', { count: v.contract_count ?? 0 })})</span>
            </button>
          ))}
          {query && (
            <button type="button" className="as-button"
              style={{ padding: '7px 10px', display: 'block', width: '100%', borderTop: '1px solid #e6ebf0', color: '#1259a7' }}
              onMouseDown={() => { onCreate(query); setPicked({ id: 'new', name: query }); setOpen(false) }}
              onClick={() => { onCreate(query); setPicked({ id: 'new', name: query }); setOpen(false) }}>
              + {t('contractForm.createVendor', { name: query })}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export default function ContractForm({
  contract, form, setForm, departments, types = [], threshold = 0.8,
  signingEntities = [], currencies = [], businessUnits = [], onSuggestDepartment,
  mandatory = DEFAULT_MANDATORY,
}) {
  const t = useT()
  const set = (field) => (e) => setForm({ ...form, [field]: e.target.value === '' ? null : e.target.value })
  const [deptSuggesting, setDeptSuggesting] = useState(false)
  const [deptSuggestion, setDeptSuggestion] = useState(null)  // { department_name, confidence, basis } | 'none'

  async function suggestDepartment() {
    if (!onSuggestDepartment) return
    setDeptSuggesting(true)
    setDeptSuggestion(null)
    try {
      const r = await onSuggestDepartment()
      if (r && r.department_id) {
        setForm((f) => ({ ...f, department_id: Number(r.department_id) }))
        setDeptSuggestion(r)
      } else {
        setDeptSuggestion('none')
      }
    } catch { setDeptSuggestion('none') }
    finally { setDeptSuggesting(false) }
  }

  // Ensure the current currency/BU value is always selectable even if it isn't
  // in the admin-managed list (e.g. an older extracted value).
  const currencyOptions = [...new Set([...(currencies || []), form.currency].filter(Boolean))]

  const lineItems = form.line_items || []
  const setLineItem = (idx, field, numeric) => (e) => {
    const raw = e.target.value
    const value = raw === '' ? null : (numeric ? Number(raw) : raw)
    const items = lineItems.map((li, i) => (i === idx ? { ...li, [field]: value } : li))
    setForm({ ...form, line_items: items })
  }
  const addLineItem = () =>
    setForm({ ...form, line_items: [...lineItems, { item: '', unit: '', quantity: null, unit_rate: null, amount: null }] })
  const removeLineItem = (idx) =>
    setForm({ ...form, line_items: lineItems.filter((_, i) => i !== idx) })

  // Contract tenure is expressed only in Months or Years (a number + unit).
  const tenureMatch = /(\d+(?:\.\d+)?)\s*(year|month)/i.exec(form.contract_tenure || '')
  const tenureNum = tenureMatch ? tenureMatch[1] : ''
  const tenureUnit = tenureMatch && /year/i.test(tenureMatch[2]) ? 'Years' : 'Months'

  // Live recalculation: editing a date recomputes tenure (or fills the end date
  // from the tenure); editing the tenure recomputes the end date. Dates win when
  // both a date and the tenure are present.
  const onStartChange = (e) => {
    const start = e.target.value || null
    setForm((f) => {
      const next = { ...f, start_date: start }
      if (start && f.end_date) {
        const t = tenureFromDates(start, f.end_date); if (t) next.contract_tenure = t
      } else if (start && f.contract_tenure) {
        const end = endFromStartMonths(start, monthsFromTenure(f.contract_tenure)); if (end) next.end_date = end
      }
      return next
    })
  }
  const onEndChange = (e) => {
    const end = e.target.value || null
    setForm((f) => {
      const next = { ...f, end_date: end }
      if (end && f.start_date) {
        const t = tenureFromDates(f.start_date, end); if (t) next.contract_tenure = t
      }
      return next
    })
  }
  const setTenure = (num, unit) => {
    setForm((f) => {
      const next = { ...f, contract_tenure: num === '' || num == null ? null : `${num} ${unit}` }
      const months = _tenureToMonths(num, unit)
      if (months && f.start_date) {
        const end = endFromStartMonths(f.start_date, months); if (end) next.end_date = end
      }
      return next
    })
  }

  return (
    <div>
      <Field mandatory={mandatory} contract={contract} field="signing_entity" threshold={threshold}>
        {/* Entity names are the register's own values, not labels. */}
        <select aria-label={t('field.signing_entity')} value={form.signing_entity || ''} onChange={set('signing_entity')}>
          <option value="">{t('contractForm.selectEntity')}</option>
          {signingEntities.map((en) => <option key={en} value={en}>{en}</option>)}
          {form.signing_entity && !signingEntities.includes(form.signing_entity) && (
            <option value={form.signing_entity}>{t('contractForm.notPredefined', { name: form.signing_entity })}</option>
          )}
        </select>
        <span className="hint">{t('contractForm.entityHint')}</span>
      </Field>

      <Field mandatory={mandatory} contract={contract} field="vendor_name_raw" threshold={threshold}>
        <VendorPicker
          value={form.vendor_id}
          rawName={contract.vendor_name}
          onPick={(v) => setForm({ ...form, vendor_id: v.id, new_vendor_name: null })}
          onCreate={(name) => setForm({ ...form, vendor_id: null, new_vendor_name: name })}
        />
      </Field>

      <Field mandatory={mandatory} contract={contract} field="vendor_address" threshold={threshold}>
        <textarea rows={2} value={form.vendor_address || ''} onChange={set('vendor_address')} />
      </Field>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
        <Field mandatory={mandatory} contract={contract} field="start_date" threshold={threshold}>
          <input type="date" value={form.start_date || ''} onChange={onStartChange} />
        </Field>
        <Field mandatory={mandatory} contract={contract} field="end_date" threshold={threshold}>
          <input type="date" value={form.end_date || ''} onChange={onEndChange} />
        </Field>
        <Field mandatory={mandatory} contract={contract} field="contract_tenure" threshold={threshold}>
          <div className="toolbar" style={{ margin: 0 }}>
            <input type="number" min="0" step="1" style={{ maxWidth: 90 }} value={tenureNum}
              onChange={(e) => setTenure(e.target.value, tenureUnit)} placeholder={t('contractForm.tenurePlaceholder')} />
            {/* The unit is stored in the tenure string the server parses, so the
                value stays English while the word shown moves. */}
            <select aria-label={t('contractForm.tenureUnit')} value={tenureUnit}
                    onChange={(e) => setTenure(tenureNum || '', e.target.value)}>
              <option value="Months">{t('contractForm.months')}</option>
              <option value="Years">{t('contractForm.years')}</option>
            </select>
          </div>
        </Field>
      </div>
      <p className="hint">{t('contractForm.tenureHint')}</p>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <div className={`${(contract.learned_fields || []).includes('department_id') ? 'field-derived' : ''}${mandatory.includes('department_id') ? ' field-mandatory' : ''}`}>
          <label htmlFor="contractform-department">{t('field.department_id')}{mandatory.includes('department_id') && <RequiredMark />}
            {(contract.learned_fields || []).includes('department_id') && (
              <span className="hint derived"> {t('contractForm.learnedNote')}</span>
            )}
          </label>
          <div className="toolbar" style={{ margin: 0 }}>
            <select id="contractform-department" style={{ flex: 1 }} value={form.department_id || ''} onChange={(e) => setForm({ ...form, department_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">{t('common.select')}</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            {onSuggestDepartment && (
              <button type="button" className="secondary" disabled={deptSuggesting}
                title={t('contractForm.suggestDeptTitle')} onClick={suggestDepartment}>
                {deptSuggesting ? '…' : `✨ ${t('contractForm.suggest')}`}
              </button>
            )}
          </div>
          {deptSuggestion === 'none' && <span className="hint">{t('contractForm.noSuggestion')}</span>}
          {deptSuggestion && deptSuggestion !== 'none' && (
            <span className="hint derived">{t('contractForm.aiSuggested', {
              department: deptSuggestion.department_name,
              pct: Math.round((deptSuggestion.confidence || 0) * 100),
              basis: deptSuggestion.basis,
            })}</span>
          )}
        </div>
        <Field mandatory={mandatory} contract={contract} field="po_number" threshold={threshold}>
          <input value={form.po_number || ''} onChange={set('po_number')} />
        </Field>
      </div>

      <div className={(contract.learned_fields || []).includes('contract_type') ? 'field-derived' : ''}>
        <label htmlFor="contractform-contract-type">{t('field.contract_type')}
          {(contract.learned_fields || []).includes('contract_type')
            ? <span className="hint derived"> {t('contractForm.learnedNote')}</span>
            : <span className="hint"> {t('contractForm.typeAiHint')}</span>}
        </label>
        <input id="contractform-contract-type" list="contract-type-options" value={form.contract_type || ''}
          onChange={set('contract_type')} placeholder={t('contractForm.typePlaceholder')} />
        <datalist id="contract-type-options">
          {types.map((kind) => <option key={kind} value={kind} />)}
        </datalist>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
        <Field mandatory={mandatory} contract={contract} field="contract_value" threshold={threshold}>
          <input type="number" step="0.01" value={form.contract_value ?? ''} onChange={set('contract_value')} />
        </Field>
        <label>{t('field.savings_amount')}
          <input type="number" step="0.01" value={form.savings_amount ?? ''} onChange={set('savings_amount')}
            placeholder={t('contractForm.optional')} />
        </label>
        <Field mandatory={mandatory} contract={contract} field="currency" threshold={threshold}>
          <select aria-label={t('field.currency')} value={form.currency || 'INR'} onChange={set('currency')}>
            {!currencyOptions.includes('INR') && <option value="INR">INR</option>}
            {currencyOptions.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <Field mandatory={mandatory} contract={contract} field="iks_signing_authority" threshold={threshold}>
          <input value={form.iks_signing_authority || ''} onChange={set('iks_signing_authority')} />
        </Field>
        <Field mandatory={mandatory} contract={contract} field="vendor_signing_authority" threshold={threshold}>
          <input value={form.vendor_signing_authority || ''} onChange={set('vendor_signing_authority')} />
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
        <Field mandatory={mandatory} contract={contract} field="contract_service" threshold={threshold}>
          <input value={form.contract_service || ''} onChange={set('contract_service')} />
        </Field>
        <Field mandatory={mandatory} contract={contract} field="location" threshold={threshold}>
          <input list="business-unit-options" value={form.location || ''} onChange={set('location')}
            placeholder={t('contractForm.buPlaceholder')} autoComplete="off" />
          <datalist id="business-unit-options">
            {businessUnits.map((b) => <option key={b} value={b} />)}
          </datalist>
        </Field>
      </div>

      <Field mandatory={mandatory} contract={contract} field="service_summary" threshold={threshold}>
        <textarea rows={3} value={form.service_summary || ''} onChange={set('service_summary')} />
      </Field>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <Field mandatory={mandatory} contract={contract} field="payment_term" threshold={threshold}>
          <input value={form.payment_term || ''} onChange={set('payment_term')} placeholder={t('contractForm.paymentPlaceholder')} />
        </Field>
        <Field mandatory={mandatory} contract={contract} field="notice_period" threshold={threshold}>
          <input value={form.notice_period || ''} onChange={set('notice_period')} placeholder={t('contractForm.noticePlaceholder')} />
        </Field>
      </div>

      <CustomFields contractType={form.contract_type} values={form.custom_fields}
        onChange={(next) => setForm({ ...form, custom_fields: next })} />

      <div style={{ marginTop: 12 }}>
        <table className="grid">
          <caption className="field-label" style={{ textAlign: 'left' }}>
            {t('contractForm.lineItems')}
          </caption>
          <thead>
            <tr><th>{t('contractForm.colItem')}</th><th>{t('contractForm.colUnit')}</th>
              <th>{t('contractForm.colQty')}</th><th>{t('contractForm.colUnitRate')}</th>
              <th>{t('contractForm.colAmount')}</th><th /></tr>
          </thead>
          <tbody>
            {lineItems.map((li, idx) => (
              <tr key={idx}>
                <td><input value={li.item || ''} onChange={setLineItem(idx, 'item', false)} /></td>
                <td><input value={li.unit || ''} onChange={setLineItem(idx, 'unit', false)} placeholder={t('contractForm.unitPlaceholder')} /></td>
                <td><input type="number" step="any" value={li.quantity ?? ''} onChange={setLineItem(idx, 'quantity', true)} /></td>
                <td><input type="number" step="any" value={li.unit_rate ?? ''} onChange={setLineItem(idx, 'unit_rate', true)} /></td>
                <td><input type="number" step="any" value={li.amount ?? ''} onChange={setLineItem(idx, 'amount', true)} /></td>
                <td><button type="button" className="danger" aria-label={t('contractForm.removeLineItem')}
                            onClick={() => removeLineItem(idx)}>×</button></td>
              </tr>
            ))}
            {lineItems.length === 0 && (
              <tr><td colSpan={6} className="hint">{t('contractForm.noLineItems')}</td></tr>
            )}
          </tbody>
        </table>
        <button type="button" className="secondary" style={{ marginTop: 6 }} onClick={addLineItem}>+ {t('contractForm.addLineItem')}</button>
      </div>
    </div>
  )
}
