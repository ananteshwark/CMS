import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { useI18n } from '../i18n'

/**
 * The organisation's Digital Signature Certificate: upload it, and see whether
 * it is still usable.
 *
 * Expiry is the thing worth surfacing. An expired certificate signs without
 * complaining and produces a signature no verifier accepts, so the failure
 * shows up weeks later on a contract somebody believed was executed.
 */
export default function SigningCertificate() {
  const { t, fmt } = useI18n()
  const [state, setState] = useState(null)
  const [password, setPassword] = useState('')
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    api.get('/settings/dsc/certificate')
      .then((d) => { if (!cancelled) setState(d) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [])

  async function upload(e) {
    e.preventDefault()
    const file = fileRef.current?.files?.[0]
    if (!file) return
    setError(null); setMessage(null); setBusy(true)
    try {
      const form = new FormData()
      form.append('file', file)
      // Raw fetch rather than api.post: this is multipart, and the api layer
      // JSON-encodes bodies. The session rides on the cookie; uploadHeaders()
      // supplies the CSRF token the write needs.
      const url = `/api/settings/dsc/certificate?password=${encodeURIComponent(password)}`
      const posted = await fetch(url, {
        method: 'POST', headers: api.uploadHeaders(), credentials: 'same-origin', body: form,
      })
      if (!posted.ok) {
        let detail = posted.statusText
        try { detail = (await posted.json()).detail || detail } catch { /* not json */ }
        throw new Error(detail)
      }
      const res = await posted.json()
      setMessage(t('dsc.stored', { name: res.common_name }))
      setPassword('')
      if (fileRef.current) fileRef.current.value = ''
      setState(await api.get('/settings/dsc/certificate'))
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  const expiringSoon = state?.usable && !state.expired && state.days_remaining <= 30

  return (
    <div style={{ marginTop: 12 }}>
      <h4 style={{ marginBottom: 4 }}>{t('dsc.title')}</h4>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      {state?.configured === false && (
        <p className="hint">{t('dsc.none')}</p>
      )}

      {state?.configured && state.usable === false && (
        <div className="error">{t('dsc.unusable', { problem: state.problem })}</div>
      )}

      {state?.usable && (
        <table className="grid" style={{ marginBottom: 10 }}>
          <tbody>
            {/* The certificate's own subject and issuer, as the authority
                that issued it wrote them. */}
            <tr><th style={{ width: 160 }}>{t('dsc.signsAs')}</th>
              <td data-i18n="data">{state.common_name}</td></tr>
            <tr><th>{t('dsc.issuedBy')}</th><td data-i18n="data">{state.issuer}</td></tr>
            <tr>
              <th>{t('dsc.validUntil')}</th>
              <td>
                {fmt.date(state.valid_to)}{' '}
                {state.expired ? (
                  <span className="badge REJECTED">{t('dsc.expired')}</span>
                ) : expiringSoon ? (
                  <span className="badge warn">{t('dsc.expiresIn', { count: state.days_remaining })}</span>
                ) : (
                  <span className="hint">{t('dsc.daysRemaining', { count: state.days_remaining })}</span>
                )}
              </td>
            </tr>
          </tbody>
        </table>
      )}

      <form onSubmit={upload} className="toolbar" style={{ alignItems: 'flex-end' }}>
        <div>
          <label htmlFor="dsc-file">{t('dsc.file')}</label>
          <input id="dsc-file" type="file" ref={fileRef} accept=".pfx,.p12" />
        </div>
        <div>
          <label htmlFor="dsc-password">{t('dsc.passphrase')}</label>
          <input id="dsc-password" type="password" value={password}
                 onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
        </div>
        <button disabled={busy}>{t('dsc.upload')}</button>
      </form>
      <p className="hint">{t('dsc.hint')}</p>
    </div>
  )
}
