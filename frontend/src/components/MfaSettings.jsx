import { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { api } from '../api'

/**
 * Set up, replace or turn off the second factor on your own account.
 *
 * The QR is rendered here rather than fetched: the secret must not travel
 * anywhere it does not have to, and an air-gapped install has no image service
 * to ask. The library is bundled at build time, so the server never reaches the
 * network for it either.
 */
export default function MfaSettings() {
  const [state, setState] = useState(null)
  const [setup, setSetup] = useState(null)        // { secret, uri, manual_entry }
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [codes, setCodes] = useState(null)        // shown once, after enrolling
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)
  const [busy, setBusy] = useState(false)
  const [disabling, setDisabling] = useState(false)
  const qrRef = useRef(null)

  const load = useCallback(async () => {
    try { setState(await api.get('/auth/mfa')) } catch (e) { setError(e.message) }
  }, [])

  // Cancel-guarded rather than calling `load` in the effect body: the page can
  // be left while the request is in flight, and setting state afterwards is
  // both a lint warning and a real leak.
  useEffect(() => {
    let cancelled = false
    api.get('/auth/mfa')
      .then((d) => { if (!cancelled) setState(d) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [])

  // Draw the QR whenever a new enrolment starts.
  useEffect(() => {
    if (!setup?.uri || !qrRef.current) return
    QRCode.toCanvas(qrRef.current, setup.uri, { width: 200, margin: 1 })
      .catch(() => setError('Could not draw the QR code — use the setup key below instead.'))
  }, [setup])

  async function begin() {
    setError(null); setMessage(null); setCodes(null); setBusy(true)
    try { setSetup(await api.post('/auth/mfa/setup', {})) }
    catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function confirm(e) {
    e.preventDefault()
    setError(null); setBusy(true)
    try {
      const res = await api.post('/auth/mfa/confirm', { code: code.trim() })
      setCodes(res.recovery_codes)
      setSetup(null); setCode('')
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function regenerate(e) {
    e.preventDefault()
    setError(null); setBusy(true)
    try {
      const res = await api.post('/auth/mfa/recovery-codes', { code: code.trim() })
      setCodes(res.recovery_codes)
      setCode('')
      setMessage('New recovery codes issued. The old ones no longer work.')
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function turnOff(e) {
    e.preventDefault()
    setError(null); setBusy(true)
    try {
      await api.post('/auth/mfa/disable', { password, code: code.trim() })
      setPassword(''); setCode(''); setDisabling(false)
      setMessage('Two-factor authentication is off.')
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  if (!state) return null

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3 style={{ marginTop: 0 }}>Two-factor authentication</h3>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      {state.enrolment_pending && (
        <div className="error" style={{ background: 'var(--warn-bg, #fff6e5)', color: 'inherit' }}>
          Your role requires two-factor authentication. Set it up now — you can still
          sign in until you do, but an administrator may change that.
        </div>
      )}

      {/* Shown once, and never retrievable: they are stored hashed. */}
      {codes && (
        <div className="card" style={{ background: 'var(--surface-2, #f5f7f8)' }}>
          <h4 style={{ marginTop: 0 }}>Save your recovery codes now</h4>
          <p className="hint">
            Each one signs you in once if you lose your phone. This is the only time
            they are shown — they are stored hashed, so nobody can look them up later.
          </p>
          <ul style={{ fontFamily: 'monospace', columns: 2, listStyle: 'none', padding: 0 }}>
            {codes.map((c) => <li key={c}>{c}</li>)}
          </ul>
          <button className="secondary" onClick={() => setCodes(null)}>I have saved them</button>
        </div>
      )}

      {!state.enabled && !setup && (
        <>
          <p className="hint">
            Adds a 6-digit code from your phone to your password. Works with any
            authenticator app — Google Authenticator, Microsoft Authenticator, 1Password
            and others — and needs no network connection.
          </p>
          <button disabled={busy} onClick={begin}>Set up two-factor authentication</button>
        </>
      )}

      {setup && (
        <form onSubmit={confirm}>
          <p>Scan this with your authenticator app, then enter the code it shows.</p>
          <canvas ref={qrRef} style={{ background: '#fff', padding: 8, borderRadius: 4 }} />
          <p className="hint" style={{ marginTop: 8 }}>
            Can’t scan? Enter this key by hand:{' '}
            <code style={{ userSelect: 'all' }}>{setup.manual_entry}</code>
          </p>
          <label htmlFor="mfa-confirm-code">Code from the app</label>
          <input id="mfa-confirm-code" value={code} onChange={(e) => setCode(e.target.value)}
                 inputMode="numeric" autoComplete="one-time-code" style={{ maxWidth: 160 }} />
          <div className="toolbar" style={{ marginTop: 10 }}>
            <button disabled={busy || !code.trim()}>Turn it on</button>
            <button type="button" className="secondary" onClick={() => { setSetup(null); setCode('') }}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {state.enabled && !setup && (
        <>
          <p>
            <span className="badge VALIDATED">On</span>{' '}
            <span className="hint">
              since {state.confirmed_at ? new Date(state.confirmed_at).toLocaleDateString() : 'recently'}
              {' · '}{state.recovery_codes_remaining} recovery code(s) left
            </span>
          </p>
          {state.recovery_codes_remaining <= 2 && (
            <p className="hint" style={{ color: 'var(--warn, #b26a12)' }}>
              You are nearly out of recovery codes. Issue a new set below.
            </p>
          )}

          {!disabling ? (
            <form onSubmit={regenerate}>
              <label htmlFor="mfa-code">Code from your authenticator app</label>
              <input id="mfa-code" value={code} onChange={(e) => setCode(e.target.value)}
                     inputMode="text" autoComplete="one-time-code" style={{ maxWidth: 160 }} />
              <div className="toolbar" style={{ marginTop: 10 }}>
                <button className="secondary" disabled={busy || !code.trim()}>
                  Issue new recovery codes
                </button>
                {!state.required && (
                  <button type="button" className="secondary" onClick={() => { setDisabling(true); setError(null) }}>
                    Turn off
                  </button>
                )}
              </div>
              {state.required && (
                <p className="hint">
                  Your role requires two-factor authentication, so it cannot be turned off.
                </p>
              )}
            </form>
          ) : (
            <form onSubmit={turnOff}>
              <p className="hint">Confirm with your password and a code.</p>
              <label htmlFor="mfa-off-password">Password</label>
              <input id="mfa-off-password" type="password" value={password}
                     onChange={(e) => setPassword(e.target.value)} style={{ maxWidth: 260 }} />
              <label htmlFor="mfa-off-code">Code</label>
              <input id="mfa-off-code" value={code} onChange={(e) => setCode(e.target.value)}
                     inputMode="text" autoComplete="one-time-code" style={{ maxWidth: 160 }} />
              <div className="toolbar" style={{ marginTop: 10 }}>
                <button className="danger" disabled={busy || !password || !code.trim()}>
                  Turn off two-factor authentication
                </button>
                <button type="button" className="secondary"
                        onClick={() => { setDisabling(false); setPassword(''); setCode('') }}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  )
}
