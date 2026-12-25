import { useEffect, useId, useState } from 'react'
import { api } from '../api'
import { useT } from '../i18n'

// Renders admin-defined custom fields (G7) for a contract type, bound to a
// values object. Used in the validation/edit form. `contractType` scopes which
// fields apply; `values` is the custom_fields map, `onChange(next)` gets the
// updated map.
//
// The field names are whatever an administrator typed in Admin Settings, so
// they are shown as they were written. Everything around them — the group
// heading, the empty options — is ours and is translated.
export default function CustomFields({ contractType, values, onChange }) {
  const t = useT()
  const prefix = useId()
  const [defs, setDefs] = useState([])
  useEffect(() => {
    const q = contractType ? `?contract_type=${encodeURIComponent(contractType)}` : ''
    api.get(`/custom-fields${q}`).then(setDefs).catch(() => setDefs([]))
  }, [contractType])

  if (defs.length === 0) return null
  const v = values || {}
  const set = (key, val) => onChange({ ...v, [key]: val })

  return (
    <div style={{ marginTop: 8 }}>
      <span className="field-label" id={`${prefix}-label`} style={{ fontWeight: 600 }}>{t('customFields.title')}</span>
      <div role="group" aria-labelledby={`${prefix}-label`} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        {defs.map((f) => {
          // The label was an orphan: no htmlFor, and the text input carried no
          // accessible name at all. Every control here now has one.
          const id = `${prefix}-${f.key}`
          return (
            <div key={f.key}>
              {/* The name an administrator typed, so the furniture check in
                  e2e/i18n.spec.js leaves it alone. */}
              <label htmlFor={id} data-i18n="data">{f.label}{f.required && ' *'}</label>
              {f.field_type === 'select' ? (
                <select id={id} value={v[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value || null)}>
                  <option value="">{t('common.select')}</option>
                  {(f.options || []).map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              ) : f.field_type === 'bool' ? (
                <select id={id} value={v[f.key] === true ? 'yes' : v[f.key] === false ? 'no' : ''}
                  onChange={(e) => set(f.key, e.target.value === '' ? null : e.target.value === 'yes')}>
                  <option value="">{t('customFields.notSet')}</option>
                  <option value="yes">{t('common.yes')}</option>
                  <option value="no">{t('common.no')}</option>
                </select>
              ) : (
                <input id={id} type={f.field_type === 'number' ? 'number' : f.field_type === 'date' ? 'date' : 'text'}
                  value={v[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value === '' ? null : e.target.value)} />
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
