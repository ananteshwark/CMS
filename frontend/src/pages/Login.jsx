import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { useAuth } from '../auth'
import { useBrand } from '../branding'
import BrandMark from '../components/BrandMark'
import { useT } from '../i18n'
import LocaleSwitcher from '../components/LocaleSwitcher'

const GSI_SRC = 'https://accounts.google.com/gsi/client'

function loadGsi() {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) return resolve()
    const existing = document.querySelector(`script[src="${GSI_SRC}"]`)
    if (existing) {
      existing.addEventListener('load', () => resolve())
      existing.addEventListener('error', reject)
      return
    }
    const s = document.createElement('script')
    s.src = GSI_SRC
    s.async = true
    s.defer = true
    s.onload = () => resolve()
    s.onerror = reject
    document.head.appendChild(s)
  })
}

export default function Login() {
  const t = useT()
  const { name: brandName } = useBrand()
  const { login, completeMfa, loginWithGoogle, adoptServerSession } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [googleClientId, setGoogleClientId] = useState('')
  const [oidc, setOidc] = useState({ enabled: false, label: 'Sign in with SSO' })
  const [version, setVersion] = useState(null)
  // Set once the password is accepted and a second factor is owed. Holding the
  // challenge here rather than in a route keeps it out of history and the URL.
  const [challenge, setChallenge] = useState(null)
  const [code, setCode] = useState('')
  const btnRef = useRef(null)

  useEffect(() => {
    api.get('/auth/config').then((cfg) => {
      if (cfg.google_enabled && cfg.google_client_id) setGoogleClientId(cfg.google_client_id)
    }).catch(() => {})
    api.get('/auth/oidc/config').then((cfg) => {
      if (cfg.oidc_enabled) setOidc({ enabled: true, label: cfg.button_label || 'Sign in with SSO' })
    }).catch(() => {})
    api.get('/version').then((v) => setVersion(v.version)).catch(() => {})
  }, [])

  // The OIDC redirect now lands with the session cookie already set, so there
  // is nothing to read out of the URL — a token in a query string ends up in
  // history, referrers and access logs, and it only lived there because the
  // client used to have to store it. `?sso=1` just says "a sign-in happened",
  // so this page can hydrate the user instead of showing a login form.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (!params.has('sso')) return
    adoptServerSession().catch((e) => setError(e.message)).finally(() => {
      window.history.replaceState({}, '', window.location.pathname)
    })
  }, [adoptServerSession])

  async function startOidc() {
    setError(null)
    try {
      const { authorization_url } = await api.get('/auth/oidc/login')
      window.location.href = authorization_url
    } catch (e) { setError(e.message) }
  }

  useEffect(() => {
    if (!googleClientId || !btnRef.current) return
    let cancelled = false
    loadGsi().then(() => {
      if (cancelled) return
      window.google.accounts.id.initialize({
        client_id: googleClientId,
        callback: async ({ credential }) => {
          setError(null)
          try {
            await loginWithGoogle(credential)
          } catch (err) {
            setError(err.message)
          }
        },
      })
      window.google.accounts.id.renderButton(btnRef.current, {
        theme: 'outline', size: 'large', width: 304, text: 'signin_with',
      })
    }).catch(() => setError('Could not load Google Sign-In'))
    return () => { cancelled = true }
  }, [googleClientId, loginWithGoogle])

  async function submit(e) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const res = await login(email, password)
      if (res?.mfaRequired) setChallenge(res.challenge)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  async function submitCode(e) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await completeMfa(challenge, code)
    } catch (err) {
      setError(err.message)
      setCode('')
    } finally {
      setBusy(false)
    }
  }

  // The password was right; only the code is outstanding. A separate form, so
  // the browser's password manager does not try to save the code as a password.
  if (challenge) {
    return (
      <div className="login-wrap">
        <form className="login-card" onSubmit={submitCode}>
          <h2>{t('login.mfaTitle')}</h2>
          <p className="hint">{t('login.mfaHint')}</p>
          <label htmlFor="mfa-code">{t('login.code')}</label>
          <input
            id="mfa-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            inputMode="text"
            autoComplete="one-time-code"
            // The second-factor step has one field and exists only to take it.
            // WCAG 3.2.1 is about focus *changing context*, not about where
            // focus starts; landing here saves a keystroke, and saves a screen
            // reader user hunting for the only control on the page.
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            required
          />
          {error && <div className="error">{error}</div>}
          <div style={{ marginTop: 16 }}>
            <button disabled={busy || !code.trim()} style={{ width: '100%' }}>{t('login.signIn')}</button>
          </div>
          <div style={{ marginTop: 12, textAlign: 'center' }}>
            <button type="button" className="secondary"
              onClick={() => { setChallenge(null); setCode(''); setError(null) }}>
              {t('login.back')}
            </button>
          </div>
        </form>
      </div>
    )
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <div className="login-brand">
          <BrandMark size={52} maxWidth={220} title={t('app.name')} />
        </div>
        {/* The organisation's own name, shown as they typed it, in every
            language — a brand is a name and not a translation. */}
        <h2 data-i18n={brandName ? 'data' : undefined}>{brandName || t('app.name')}</h2>
        <label htmlFor="login-email">{t('login.email')}</label>
        <input id="login-email" value={email} onChange={(e) => setEmail(e.target.value)} type="email" required />
        <label htmlFor="login-password">{t('login.password')}</label>
        <input id="login-password" value={password} onChange={(e) => setPassword(e.target.value)} type="password" required />
        {error && <div className="error">{error}</div>}
        <div style={{ marginTop: 16 }}>
          <button disabled={busy} style={{ width: '100%' }}>{t('login.signIn')}</button>
        </div>
        {(googleClientId || oidc.enabled) && (
          <div style={{ textAlign: 'center', color: 'var(--muted)', margin: '16px 0 12px', fontSize: '0.75rem' }}>
            {t('login.or')}
          </div>
        )}
        {oidc.enabled && (
          <button type="button" className="secondary" style={{ width: '100%', marginBottom: googleClientId ? 12 : 0 }} onClick={startOidc}>
            🔐 {oidc.label}
          </button>
        )}
        {googleClientId && (
          <div ref={btnRef} style={{ display: 'flex', justifyContent: 'center' }} />
        )}
        <div style={{ marginTop: 18 }}><LocaleSwitcher id="login-locale" /></div>
        {version && (
          <div style={{ textAlign: 'center', color: 'var(--muted)', marginTop: 18, fontSize: '0.75rem' }}>
            v{version}
          </div>
        )}
      </form>
    </div>
  )
}
