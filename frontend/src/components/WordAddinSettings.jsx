import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { useI18n } from '../i18n'

/**
 * Pair Word with this account, and disconnect a machine that should not have
 * it any more.
 *
 * The task pane inside Word cannot use the browser session — a webview does
 * not share cookies — so it needs a credential of its own. Typing a password
 * into a pane inside Word is exactly the habit phishing depends on, so the
 * exchange goes the other way: this page shows a code, and the pane takes it.
 *
 * The code is shown once, here, on a page the person reached by signing in.
 */
export default function WordAddinSettings() {
  const { t, fmt } = useI18n()
  const [devices, setDevices] = useState([])
  const [code, setCode] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  // Counts down so nobody types a code that expired while they walked to the
  // other machine.
  const [secondsLeft, setSecondsLeft] = useState(0)

  const load = useCallback(() => {
    api.get('/addin/devices').then(setDevices).catch((e) => setError(e.message))
  }, [])
  useEffect(() => { load() }, [load])

  useEffect(() => {
    if (secondsLeft <= 0) return undefined
    const timer = setTimeout(() => setSecondsLeft((n) => n - 1), 1000)
    return () => clearTimeout(timer)
  }, [secondsLeft])

  async function pair() {
    setBusy(true)
    setError(null)
    try {
      const r = await api.post('/addin/pair/start', {})
      setCode(r.code)
      setSecondsLeft(r.expires_in_seconds)
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function revoke(id) {
    setError(null)
    try {
      await api.del(`/addin/devices/${id}`)
      load()
    } catch (e) { setError(e.message) }
  }

  const expired = code && secondsLeft <= 0

  return (
    <div className="card">
      <h3>{t('addin.title')}</h3>
      <p className="hint">
        {t('addin.intro')}
      </p>

      <div className="toolbar" style={{ margin: '10px 0 0' }}>
        <button onClick={pair} disabled={busy}>
          {busy ? t('addin.working') : t('addin.pair')}
        </button>
        <a className="btn secondary" href="/api/addin/manifest.xml">
          {t('addin.downloadManifest')}
        </a>
      </div>

      {code && (
        <div className={expired ? 'card' : 'card success'} style={{ marginTop: 10 }}>
          {expired ? (
            <p>{t('addin.expired')}</p>
          ) : (
            <>
              <p style={{ margin: 0 }}>{t('addin.typeInWord')}</p>
              {/* Big, monospaced and spaced out: this gets read off one screen
                  and typed into another, and the whole point is that it is
                  hard to get wrong. */}
              <p style={{
                fontSize: '2rem', fontWeight: 700, letterSpacing: '0.35em',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                margin: '6px 0',
              }}>{code}</p>
              <p className="hint" style={{ margin: 0 }}>
                {t('addin.validFor', {
                  minutes: Math.floor(secondsLeft / 60), seconds: secondsLeft % 60,
                })}
              </p>
            </>
          )}
        </div>
      )}

      {error && <div className="error">{error}</div>}

      <h4 style={{ marginBottom: 4 }}>{t('addin.connected')}</h4>
      {devices.length === 0 && <p className="hint">{t('addin.none')}</p>}
      {devices.length > 0 && (
        <table className="grid">
          <thead>
            <tr><th>{t('addin.colDevice')}</th><th>{t('addin.colConnected')}</th>
              <th>{t('addin.colLastUsed')}</th><th></th></tr>
          </thead>
          <tbody>
            {devices.map((d) => (
              <tr key={d.id}>
                <td>{d.label}</td>
                <td>{fmt.date(d.created_at)}</td>
                {/* "Not since March" is how somebody decides what to remove. */}
                <td>{d.last_used_at
                  ? fmt.dateTime(d.last_used_at)
                  : <span className="hint">{t('addin.never')}</span>}</td>
                <td>
                  <button className="danger" onClick={() => revoke(d.id)}>
                    {t('addin.disconnect')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="hint">{t('addin.disconnectHint')}</p>
    </div>
  )
}
