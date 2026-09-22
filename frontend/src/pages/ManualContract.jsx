import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useT } from '../i18n'
import ContractForm, { useMandatoryFields } from '../components/ContractForm'

// An empty "contract" so ContractForm's confidence/derived highlighting is inert
const EMPTY_CONTRACT = { confidence: {}, derived_fields: [], vendor_name: null }

export default function ManualContract() {
  const t = useT()
  const navigate = useNavigate()
  const [form, setForm] = useState({ currency: 'INR' })
  const [departments, setDepartments] = useState([])
  const [signingEntities, setSigningEntities] = useState([])
  const [currencies, setCurrencies] = useState([])
  const [businessUnits, setBusinessUnits] = useState([])
  const [file, setFile] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const mandatory = useMandatoryFields()

  useEffect(() => {
    api.get('/departments').then(setDepartments).catch(() => {})
    api.get('/internal-entities').then((r) => setSigningEntities((r || []).map((e) => e.name))).catch(() => {})
    api.get('/settings/master-lists').then((r) => {
      setCurrencies(r.currencies || [])
      setBusinessUnits(r.business_units || [])
    }).catch(() => {})
  }, [])

  async function save(goValidate) {
    setBusy(true)
    setError(null)
    try {
      const created = await api.post('/contracts', form)
      if (file) {
        const fd = new FormData()
        fd.append('file', file)
        await fetch(`/api/contracts/${created.sr_no}/upload`, {
          method: 'POST', headers: api.uploadHeaders(), credentials: 'same-origin', body: fd,
        }).then((r) => { if (!r.ok) throw new Error(t('manual.uploadFailed')) })
      }
      navigate(goValidate ? `/validation/${created.sr_no}` : `/contracts/${created.sr_no}`)
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }

  return (
    <div>
      <h2>{t('manual.title')}</h2>
      <p className="hint">{t('manual.intro')}</p>
      {error && <div className="error">{error}</div>}
      <div className="card" style={{ maxWidth: 820 }}>
        <ContractForm mandatory={mandatory} contract={EMPTY_CONTRACT} form={form} setForm={setForm} departments={departments}
          signingEntities={signingEntities} currencies={currencies} businessUnits={businessUnits} />
        <label style={{ marginTop: 12 }} htmlFor="manualcontract-attach-document-optional">{t('manual.attach')}</label>
        <input id="manualcontract-attach-document-optional" type="file" accept=".pdf,.docx,.jpg,.jpeg,.png" onChange={(e) => setFile(e.target.files[0] || null)} />
        <div className="toolbar" style={{ marginTop: 16 }}>
          <button disabled={busy} onClick={() => save(true)}>{t('manual.saveAndValidate')}</button>
          <button disabled={busy} className="secondary" onClick={() => save(false)}>{t('validate.saveDraft')}</button>
          <button className="secondary" onClick={() => navigate('/contracts')}>{t('action.cancel')}</button>
        </div>
      </div>
    </div>
  )
}
