import { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { api } from '../api'
import { useI18n } from '../i18n'

/**
 * Set up, replace or turn off the second factor on your own account.
 *
 * The QR is rendered here rather than fetched: the secret must not travel
 * anywhere it does not have to, and an air-gapped install has no image service
 * to ask. The library is bundled at build time, so the server never reaches the
 * network for it either.
 */
export default function MfaSettings() {
  const { t, fmt } = useI18n()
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
      .catch(() => setError(t('mfa.qrFailed')))
  }, [setup, t])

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
      setMessage(t('mfa.newCodesIssued'))
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function turnOff(e) {
    e.preventDefault()
    setError(null); setBusy(true)
    try {
      await api.post('/auth/mfa/disable', { password, code: code.trim() })
      setPassword(''); setCode(''); setDisabling(false)
      setMessage(t('mfa.turnedOff'))
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  if (!state) return null

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3 style={{ marginTop: 0 }}>{t('mfa.title')}</h3>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      {state.enrolment_pending && (
        <div className="error" style={{ background: 'var(--warn-bg, #fff6e5)', color: 'inherit' }}>
          {t('mfa.enrolmentPending')}
        </div>
      )}

      {/* Shown once, and never retrievable: they are stored hashed. */}
      {codes && (
        <div className="card" style={{ background: 'var(--surface-2, #f5f7f8)' }}>
          <h4 style={{ marginTop: 0 }}>{t('mfa.saveCodes')}</h4>
          <p className="hint">
            {t('mfa.saveCodesHint')}
          </p>
          <ul style={{ fontFamily: 'monospace', columns: 2, listStyle: 'none', padding: 0 }}>
            {codes.map((c) => <li key={c}>{c}</li>)}
          </ul>
          <button className="secondary" onClick={() => setCodes(null)}>{t('mfa.savedThem')}</button>
        </div>
      )}

      {!state.enabled && !setup && (
        <>
          <p className="hint">
            {t('mfa.intro')}
          </p>
          <button disabled={busy} onClick={begin}>{t('mfa.setUp')}</button>
        </>
      )}

      {setup && (
        <form onSubmit={confirm}>
          <p>{t('mfa.scanPrompt')}</p>
          <canvas ref={qrRef} style={{ background: '#fff', padding: 8, borderRadius: 4 }} />
          <p className="hint" style={{ marginTop: 8 }}>
            {t('mfa.cannotScan')}{' '}
            <code style={{ userSelect: 'all' }}>{setup.manual_entry}</code>
          </p>
          <label htmlFor="mfa-confirm-code">{t('mfa.codeFromApp')}</label>
          <input id="mfa-confirm-code" value={code} onChange={(e) => setCode(e.target.value)}
                 inputMode="numeric" autoComplete="one-time-code" style={{ maxWidth: 160 }} />
          <div className="toolbar" style={{ marginTop: 10 }}>
            <button disabled={busy || !code.trim()}>{t('mfa.turnOn')}</button>
            <button type="button" className="secondary" onClick={() => { setSetup(null); setCode('') }}>
              {t('action.cancel')}
            </button>
          </div>
        </form>
      )}

      {state.enabled && !setup && (
        <>
          <p>
            <span className="badge VALIDATED">{t('mfa.on')}</span>{' '}
            <span className="hint">
              {t('mfa.since', {
                date: state.confirmed_at ? fmt.date(state.confirmed_at) : t('mfa.sinceRecently'),
                count: state.recovery_codes_remaining,
              })}
            </span>
          </p>
          {state.recovery_codes_remaining <= 2 && (
            <p className="hint" style={{ color: 'var(--warn, #b26a12)' }}>
              {t('mfa.nearlyOut')}
            </p>
          )}

          {!disabling ? (
            <form onSubmit={regenerate}>
              <label htmlFor="mfa-code">{t('mfa.codeFromAuthenticator')}</label>
              <input id="mfa-code" value={code} onChange={(e) => setCode(e.target.value)}
                     inputMode="text" autoComplete="one-time-code" style={{ maxWidth: 160 }} />
              <div className="toolbar" style={{ marginTop: 10 }}>
                <button className="secondary" disabled={busy || !code.trim()}>
                  {t('mfa.issueNewCodes')}
                </button>
                {!state.required && (
                  <button type="button" className="secondary" onClick={() => { setDisabling(true); setError(null) }}>
                    {t('mfa.turnOff')}
                  </button>
                )}
              </div>
              {state.required && (
                <p className="hint">
                  {t('mfa.requiredByRole')}
                </p>
              )}
            </form>
          ) : (
            <form onSubmit={turnOff}>
              <p className="hint">{t('mfa.confirmToTurnOff')}</p>
              <label htmlFor="mfa-off-password">{t('mfa.password')}</label>
              <input id="mfa-off-password" type="password" value={password}
                     onChange={(e) => setPassword(e.target.value)} style={{ maxWidth: 260 }} />
              <label htmlFor="mfa-off-code">{t('mfa.code')}</label>
              <input id="mfa-off-code" value={code} onChange={(e) => setCode(e.target.value)}
                     inputMode="text" autoComplete="one-time-code" style={{ maxWidth: 160 }} />
              <div className="toolbar" style={{ marginTop: 10 }}>
                <button className="danger" disabled={busy || !password || !code.trim()}>
                  {t('mfa.turnOffFull')}
                </button>
                <button type="button" className="secondary"
                        onClick={() => { setDisabling(false); setPassword(''); setCode('') }}>
                  {t('action.cancel')}
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  )
}
