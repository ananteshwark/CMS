import { useEffect, useRef, useState } from 'react'
import { api } from '../api'

/**
 * The organisation's Digital Signature Certificate: upload it, and see whether
 * it is still usable.
 *
 * Expiry is the thing worth surfacing. An expired certificate signs without
 * complaining and produces a signature no verifier accepts, so the failure
 * shows up weeks later on a contract somebody believed was executed.
 */
export default function SigningCertificate() {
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
      setMessage(`Certificate stored for ${res.common_name}.`)
      setPassword('')
      if (fileRef.current) fileRef.current.value = ''
      setState(await api.get('/settings/dsc/certificate'))
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  const expiringSoon = state?.usable && !state.expired && state.days_remaining <= 30

  return (
    <div style={{ marginTop: 12 }}>
      <h4 style={{ marginBottom: 4 }}>Signing certificate</h4>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      {state?.configured === false && (
        <p className="hint">
          No certificate is configured. Upload the organisation’s <code>.pfx</code> or{' '}
          <code>.p12</code> file below — contracts cannot be signed until you do.
        </p>
      )}

      {state?.configured && state.usable === false && (
        <div className="error">
          The stored certificate cannot be opened: {state.problem} Upload it again.
        </div>
      )}

      {state?.usable && (
        <table className="grid" style={{ marginBottom: 10 }}>
          <tbody>
            <tr><th style={{ width: 160 }}>Signs as</th><td>{state.common_name}</td></tr>
            <tr><th>Issued by</th><td>{state.issuer}</td></tr>
            <tr>
              <th>Valid until</th>
              <td>
                {new Date(state.valid_to).toLocaleDateString()}{' '}
                {state.expired ? (
                  <span className="badge REJECTED">
                    Expired — signatures made with it will not verify
                  </span>
                ) : expiringSoon ? (
                  <span className="badge warn">Expires in {state.days_remaining} days</span>
                ) : (
                  <span className="hint">{state.days_remaining} days remaining</span>
                )}
              </td>
            </tr>
          </tbody>
        </table>
      )}

      <form onSubmit={upload} className="toolbar" style={{ alignItems: 'flex-end' }}>
        <div>
          <label htmlFor="dsc-file">Certificate file</label>
          <input id="dsc-file" type="file" ref={fileRef} accept=".pfx,.p12" />
        </div>
        <div>
          <label htmlFor="dsc-password">Passphrase</label>
          <input id="dsc-password" type="password" value={password}
                 onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
        </div>
        <button disabled={busy}>Upload certificate</button>
      </form>
      <p className="hint">
        Checked with the passphrase before it is stored, so a wrong password is caught
        now rather than when somebody tries to execute a contract. Kept server-side and
        never sent back to the browser.
      </p>
    </div>
  )
}
