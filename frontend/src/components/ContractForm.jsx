import { useEffect, useRef, useState } from 'react'
import { api } from '../api'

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

export function fieldClass(contract, field, threshold = 0.8) {
  const classes = []
  const key = CONFIDENCE_KEY[field]
  const conf = contract.confidence?.[key]
  if (typeof conf === 'number' && conf < threshold) classes.push('field-low-confidence')
  if ((contract.derived_fields || []).includes(field)) classes.push('field-derived')
  if ((contract.learned_fields || []).includes(field)) classes.push('field-derived')
  return classes.join(' ')
}

function Field({ contract, field, label, children, threshold }) {
  const key = CONFIDENCE_KEY[field]
  const conf = contract.confidence?.[key]
  const derived = (contract.derived_fields || []).includes(field)
  const learned = (contract.learned_fields || []).includes(field)
  return (
    <div className={fieldClass(contract, field, threshold)}>
      <label>
        {label}
        {typeof conf === 'number' && conf < threshold && (
          <span className="hint warn"> · low confidence ({(conf * 100).toFixed(0)}%)</span>
        )}
        {derived && (
          <span className="hint derived">
            {' · '}{field === 'start_date' || field === 'end_date' ? 'auto-derived from tenure' : 'auto-adjusted'} — please review
          </span>
        )}
        {learned && (
          <span className="hint derived"> · filled from vendor history — please review</span>
        )}
      </label>
      {children}
    </div>
  )
}

export function VendorPicker({ value, rawName, onPick, onCreate }) {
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
    const t = setTimeout(() => {
      api.get(`/vendors?q=${encodeURIComponent(query)}`).then(setOptions).catch(() => {})
    }, 250)
    return () => clearTimeout(t)
  }, [query, open])

  return (
    <div ref={box} style={{ position: 'relative' }}>
      <input
        value={query}
        placeholder="Search vendor master…"
        onFocus={() => setOpen(true)}
        onChange={(e) => { setQuery(e.target.value); setPicked(null); setOpen(true) }}
        onBlur={() => setTimeout(() => setOpen(false), 200)}
      />
      {picked && <div className="hint">Attached to vendor #{picked.id} ({picked.name})</div>}
      {!picked && <div className="hint warn">Not attached — pick an existing vendor or create a new one</div>}
      {open && (
        <div style={{
          position: 'absolute', zIndex: 20, background: '#fff', border: '1px solid #c6d0da',
          borderRadius: 6, width: '100%', maxHeight: 220, overflow: 'auto', boxShadow: '0 6px 18px rgba(0,0,0,.12)',
        }}>
          {options.map((v) => (
            <div key={v.id} style={{ padding: '7px 10px', cursor: 'pointer' }}
              onMouseDown={() => { setPicked(v); setQuery(v.name); onPick(v); setOpen(false) }}>
              {v.name} <span className="hint">({v.contract_count ?? 0} contracts)</span>
            </div>
          ))}
          {query && (
            <div style={{ padding: '7px 10px', cursor: 'pointer', borderTop: '1px solid #e6ebf0', color: '#1259a7' }}
              onMouseDown={() => { onCreate(query); setPicked({ id: 'new', name: query }); setOpen(false) }}>
              + Create new vendor “{query}”
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default function ContractForm({
  contract, form, setForm, departments, types = [], threshold = 0.8,
  signingEntities = [], currencies = [], businessUnits = [], onSuggestDepartment,
}) {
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
  const setTenure = (num, unit) =>
    setForm({ ...form, contract_tenure: num === '' || num == null ? null : `${num} ${unit}` })

  return (
    <div>
      <Field contract={contract} field="signing_entity" label="Signing Entity *" threshold={threshold}>
        <select value={form.signing_entity || ''} onChange={set('signing_entity')}>
          <option value="">— Select internal entity —</option>
          {signingEntities.map((en) => <option key={en} value={en}>{en}</option>)}
          {form.signing_entity && !signingEntities.includes(form.signing_entity) && (
            <option value={form.signing_entity}>{form.signing_entity} (not predefined — pick a valid entity)</option>
          )}
        </select>
        <span className="hint">Pick a predefined entity. To change an entity’s display name for every contract, rename it in Admin Settings → Internal entities (editing it here just re-points this contract to the chosen entity).</span>
      </Field>

      <Field contract={contract} field="vendor_name_raw" label="Vendor *" threshold={threshold}>
        <VendorPicker
          value={form.vendor_id}
          rawName={contract.vendor_name}
          onPick={(v) => setForm({ ...form, vendor_id: v.id, new_vendor_name: null })}
          onCreate={(name) => setForm({ ...form, vendor_id: null, new_vendor_name: name })}
        />
      </Field>

      <Field contract={contract} field="vendor_address" label="Vendor Address" threshold={threshold}>
        <textarea rows={2} value={form.vendor_address || ''} onChange={set('vendor_address')} />
      </Field>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
        <Field contract={contract} field="start_date" label="Start Date *" threshold={threshold}>
          <input type="date" value={form.start_date || ''} onChange={set('start_date')} />
        </Field>
        <Field contract={contract} field="end_date" label="End Date *" threshold={threshold}>
          <input type="date" value={form.end_date || ''} onChange={set('end_date')} />
        </Field>
        <Field contract={contract} field="contract_tenure" label="Contract Tenure" threshold={threshold}>
          <div className="toolbar" style={{ margin: 0 }}>
            <input type="number" min="0" step="1" style={{ maxWidth: 90 }} value={tenureNum}
              onChange={(e) => setTenure(e.target.value, tenureUnit)} placeholder="e.g. 24" />
            <select value={tenureUnit} onChange={(e) => setTenure(tenureNum || '', e.target.value)}>
              <option>Months</option>
              <option>Years</option>
            </select>
          </div>
        </Field>
      </div>
      <p className="hint">Tenure is recorded in months or years, and is recalculated from the start and end dates when both are set.</p>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <div className={(contract.learned_fields || []).includes('department_id') ? 'field-derived' : ''}>
          <label>Department *
            {(contract.learned_fields || []).includes('department_id') && (
              <span className="hint derived"> · filled from vendor history — please review</span>
            )}
          </label>
          <div className="toolbar" style={{ margin: 0 }}>
            <select style={{ flex: 1 }} value={form.department_id || ''} onChange={(e) => setForm({ ...form, department_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">— select —</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            {onSuggestDepartment && (
              <button type="button" className="secondary" disabled={deptSuggesting}
                title="Suggest a department from validated contracts" onClick={suggestDepartment}>
                {deptSuggesting ? '…' : '✨ Suggest'}
              </button>
            )}
          </div>
          {deptSuggestion === 'none' && <span className="hint">No confident suggestion yet — not enough similar validated contracts.</span>}
          {deptSuggestion && deptSuggestion !== 'none' && (
            <span className="hint derived">
              AI suggested <strong>{deptSuggestion.department_name}</strong> ({Math.round((deptSuggestion.confidence || 0) * 100)}% · {deptSuggestion.basis}) — review
            </span>
          )}
        </div>
        <Field contract={contract} field="po_number" label="PO Number *" threshold={threshold}>
          <input value={form.po_number || ''} onChange={set('po_number')} />
        </Field>
      </div>

      <div className={(contract.learned_fields || []).includes('contract_type') ? 'field-derived' : ''}>
        <label>Contract Type
          {(contract.learned_fields || []).includes('contract_type')
            ? <span className="hint derived"> · filled from vendor history — please review</span>
            : <span className="hint"> (AI-suggested — review)</span>}
        </label>
        <input list="contract-type-options" value={form.contract_type || ''} onChange={set('contract_type')}
          placeholder="e.g. NDA, MSA, SOW…" />
        <datalist id="contract-type-options">
          {types.map((t) => <option key={t} value={t} />)}
        </datalist>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
        <Field contract={contract} field="contract_value" label="Contract Value" threshold={threshold}>
          <input type="number" step="0.01" value={form.contract_value ?? ''} onChange={set('contract_value')} />
        </Field>
        <Field contract={contract} field="currency" label="Currency" threshold={threshold}>
          <select value={form.currency || 'INR'} onChange={set('currency')}>
            {!currencyOptions.includes('INR') && <option value="INR">INR</option>}
            {currencyOptions.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <Field contract={contract} field="iks_signing_authority" label="IKS Signing Authority" threshold={threshold}>
          <input value={form.iks_signing_authority || ''} onChange={set('iks_signing_authority')} />
        </Field>
        <Field contract={contract} field="vendor_signing_authority" label="Vendor Signing Authority" threshold={threshold}>
          <input value={form.vendor_signing_authority || ''} onChange={set('vendor_signing_authority')} />
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
        <Field contract={contract} field="contract_service" label="Contract Service *" threshold={threshold}>
          <input value={form.contract_service || ''} onChange={set('contract_service')} />
        </Field>
        <Field contract={contract} field="location" label="Business Unit (BU)" threshold={threshold}>
          <input list="business-unit-options" value={form.location || ''} onChange={set('location')}
            placeholder="Select or type a business unit…" autoComplete="off" />
          <datalist id="business-unit-options">
            {businessUnits.map((b) => <option key={b} value={b} />)}
          </datalist>
        </Field>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <div>
          <label>Any PHI shared?</label>
          <select value={form.phi_shared === true ? 'yes' : form.phi_shared === false ? 'no' : ''}
            onChange={(e) => setForm({ ...form, phi_shared: e.target.value === '' ? null : e.target.value === 'yes' })}>
            <option value="">— not set —</option>
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </select>
        </div>
      </div>

      <Field contract={contract} field="service_summary" label="Service Summary" threshold={threshold}>
        <textarea rows={3} value={form.service_summary || ''} onChange={set('service_summary')} />
      </Field>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <Field contract={contract} field="payment_term" label="Payment Term" threshold={threshold}>
          <input value={form.payment_term || ''} onChange={set('payment_term')} placeholder="e.g. Net 30" />
        </Field>
        <Field contract={contract} field="notice_period" label="Notice Period" threshold={threshold}>
          <input value={form.notice_period || ''} onChange={set('notice_period')} placeholder="e.g. 30 days" />
        </Field>
      </div>

      <div style={{ marginTop: 12 }}>
        <label>Line items — unit rates</label>
        <table className="grid">
          <thead>
            <tr><th>Item</th><th>Unit</th><th>Qty</th><th>Unit rate</th><th>Amount</th><th /></tr>
          </thead>
          <tbody>
            {lineItems.map((li, idx) => (
              <tr key={idx}>
                <td><input value={li.item || ''} onChange={setLineItem(idx, 'item', false)} /></td>
                <td><input value={li.unit || ''} onChange={setLineItem(idx, 'unit', false)} placeholder="per licence" /></td>
                <td><input type="number" step="any" value={li.quantity ?? ''} onChange={setLineItem(idx, 'quantity', true)} /></td>
                <td><input type="number" step="any" value={li.unit_rate ?? ''} onChange={setLineItem(idx, 'unit_rate', true)} /></td>
                <td><input type="number" step="any" value={li.amount ?? ''} onChange={setLineItem(idx, 'amount', true)} /></td>
                <td><button type="button" className="danger" onClick={() => removeLineItem(idx)}>×</button></td>
              </tr>
            ))}
            {lineItems.length === 0 && (
              <tr><td colSpan={6} className="hint">No line items — add rows to record unit rates.</td></tr>
            )}
          </tbody>
        </table>
        <button type="button" className="secondary" style={{ marginTop: 6 }} onClick={addLineItem}>+ Add line item</button>
      </div>
    </div>
  )
}
