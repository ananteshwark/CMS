import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useI18n } from '../i18n'

async function upload(file, dryRun) {
  const fd = new FormData()
  fd.append('file', file)
  const res = await fetch(`/api/contracts/import?dry_run=${dryRun}`, {
    method: 'POST', headers: api.uploadHeaders(), credentials: 'same-origin', body: fd,
  })
  if (!res.ok) {
    let detail = res.statusText
    try { detail = (await res.json()).detail } catch { /* */ }
    throw new Error(detail)
  }
  return res.json()
}

export default function Import() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [file, setFile] = useState(null)
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState(null)

  async function run(dryRun) {
    if (!file) return
    setBusy(true); setError(null); setMessage(null)
    try {
      const res = await upload(file, dryRun)
      if (dryRun) {
        setPreview(res)
      } else {
        setMessage(t('import.done', {
          created: res.created, validated: res.validated, pending: res.pending,
        }))
        setPreview(null)
        setTimeout(() => navigate('/contracts'), 1200)
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <h2>{t('import.title')}</h2>
      <p className="hint">{t('import.intro')}</p>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="card" style={{ maxWidth: 720 }}>
        <label htmlFor="import-register-file-xlsx-or">{t('import.fileLabel')}</label>
        <input id="import-register-file-xlsx-or" type="file" accept=".xlsx,.csv" onChange={(e) => { setFile(e.target.files[0] || null); setPreview(null) }} />
        <div className="toolbar" style={{ marginTop: 12 }}>
          <button disabled={!file || busy} onClick={() => run(true)}>{t('import.dryRun')}</button>
          <button disabled={!preview || busy} onClick={() => run(false)}>{t('import.confirm')}</button>
        </div>
      </div>

      {preview && (
        <div className="card" style={{ maxWidth: 720 }}>
          <h3>{t('import.previewTitle')}</h3>
          <div className="statgrid">
            <div className="stat"><div className="num">{preview.total_rows}</div><div className="label">{t('import.rowsRead')}</div></div>
            <div className="stat"><div className="num">{preview.created}</div><div className="label">{t('import.willBeCreated')}</div></div>
            <div className="stat"><div className="num">{preview.validated}</div><div className="label">{t('import.toValidated')}</div></div>
            <div className="stat"><div className="num">{preview.pending}</div><div className="label">{t('import.toPending')}</div></div>
            <div className="stat"><div className="num">{preview.row_errors.length}</div><div className="label">{t('import.rowsWithErrors')}</div></div>
          </div>
          {preview.created_vendors.length > 0 && (
            <p className="hint">{t('import.newVendors', { names: preview.created_vendors.join(', ') })}</p>
          )}
          {preview.created_departments.length > 0 && (
            <p className="hint">{t('import.newDepartments', { names: preview.created_departments.join(', ') })}</p>
          )}
          {preview.row_errors.length > 0 && (
            <table className="grid">
              <thead><tr><th>{t('import.colRow')}</th><th>{t('import.colErrors')}</th></tr></thead>
              <tbody>
                {preview.row_errors.map((e) => (
                  <tr key={e.row}><td>{e.row}</td><td>{e.errors.join('; ')}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="hint">{t('import.skipHint')}</p>
        </div>
      )}
    </div>
  )
}
