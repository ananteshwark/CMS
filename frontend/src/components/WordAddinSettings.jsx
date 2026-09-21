import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'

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
      <h3>Word add-in</h3>
      <p className="hint">
        Draft against the clause library without leaving Word. Ask an
        administrator to install the add-in first — it is not in the Office
        Store, because this system is not on the internet.
      </p>

      <div className="toolbar" style={{ margin: '10px 0 0' }}>
        <button onClick={pair} disabled={busy}>
          {busy ? 'Working…' : 'Pair Word'}
        </button>
        <a className="btn secondary" href="/api/addin/manifest.xml">
          Download the manifest
        </a>
      </div>

      {code && (
        <div className={expired ? 'card' : 'card success'} style={{ marginTop: 10 }}>
          {expired ? (
            <p>That code has expired. Choose <strong>Pair Word</strong> for another.</p>
          ) : (
            <>
              <p style={{ margin: 0 }}>
                In Word, open the CMS pane and type:
              </p>
              {/* Big, monospaced and spaced out: this gets read off one screen
                  and typed into another, and the whole point is that it is
                  hard to get wrong. */}
              <p style={{
                fontSize: '2rem', fontWeight: 700, letterSpacing: '0.35em',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                margin: '6px 0',
              }}>{code}</p>
              <p className="hint" style={{ margin: 0 }}>
                Valid for {Math.floor(secondsLeft / 60)}m {secondsLeft % 60}s, and
                can be used once.
              </p>
            </>
          )}
        </div>
      )}

      {error && <div className="error">{error}</div>}

      <h4 style={{ marginBottom: 4 }}>Connected copies of Word</h4>
      {devices.length === 0 && <p className="hint">None.</p>}
      {devices.length > 0 && (
        <table className="grid">
          <thead>
            <tr><th>Device</th><th>Connected</th><th>Last used</th><th></th></tr>
          </thead>
          <tbody>
            {devices.map((d) => (
              <tr key={d.id}>
                <td>{d.label}</td>
                <td>{d.created_at ? new Date(d.created_at).toLocaleDateString() : '—'}</td>
                {/* "Not since March" is how somebody decides what to remove. */}
                <td>{d.last_used_at
                  ? new Date(d.last_used_at).toLocaleString()
                  : <span className="hint">never</span>}</td>
                <td>
                  <button className="danger" onClick={() => revoke(d.id)}>
                    Disconnect
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="hint">
        Disconnecting takes effect immediately — the pane on that machine stops
        working on its next action, and asks to be paired again.
      </p>
    </div>
  )
}
