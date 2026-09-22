import { useEffect, useState } from 'react'
import { NavLink, useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { useBrand } from '../branding'
import { useI18n, useT } from '../i18n'
import { usePasswordPolicy } from '../passwordPolicy'
import { cycleTheme, getTheme } from '../theme'
import BrandMark from './BrandMark'
import LocaleSwitcher from './LocaleSwitcher'
import Modal from './Modal'
import PasswordRules from './PasswordRules'
import RouteAnnouncer from './RouteAnnouncer'

// The glyph is a picture and the same in every language; only the word after
// it is translated, so a catalogue never has to carry an emoji.
const THEME_GLYPH = { system: '🖥', light: '☀', dark: '🌙' }

function ThemeToggle() {
  const t = useT()
  const [theme, setTheme] = useState(getTheme())
  return (
    <button className="secondary" style={{ marginTop: 6 }}
      title={t('theme.switchTitle')} onClick={() => setTheme(cycleTheme())}>
      {THEME_GLYPH[theme]} {t(`theme.${theme}`)}
    </button>
  )
}

function GlobalSearch() {
  const t = useT()
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const [results, setResults] = useState({ contracts: [], vendors: [] })
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    const term = q.trim()
    if (term.length < 2) { setResults({ contracts: [], vendors: [] }); setOpen(false); return }
    setLoading(true); setOpen(true)
    const timer = setTimeout(() => {
      Promise.all([
        api.get(`/contracts?q=${encodeURIComponent(term)}&limit=6`).then((r) => r.items || []).catch(() => []),
        api.get(`/vendors?q=${encodeURIComponent(term)}`).then((r) => (Array.isArray(r) ? r : r.items || [])).catch(() => []),
      ]).then(([contracts, vendors]) => {
        setResults({ contracts, vendors: vendors.slice(0, 6) })
        setLoading(false)
      })
    }, 250)
    return () => clearTimeout(timer)
  }, [q])

  function go(path) { setOpen(false); setQ(''); navigate(path) }

  function onKeyDown(e) {
    if (e.key === 'Enter' && q.trim().length >= 2) go(`/contracts?q=${encodeURIComponent(q.trim())}`)
    if (e.key === 'Escape') setOpen(false)
  }

  const empty = !loading && results.contracts.length === 0 && results.vendors.length === 0
  return (
    <div className="global-search" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false) }}>
      <input type="search" placeholder={t('search.placeholder')} value={q}
        onChange={(e) => setQ(e.target.value)} onKeyDown={onKeyDown}
        onFocus={() => { if (q.trim().length >= 2) setOpen(true) }}
        aria-label={t('search.label')} />
      {open && (
        <div className="search-menu" role="listbox">
          {loading && <p className="hint" style={{ margin: 6 }}>{t('search.searching')}</p>}
          {empty && <p className="hint" style={{ margin: 6 }}>{t('search.noMatches')}</p>}
          {results.contracts.length > 0 && (
            <>
              <div className="search-group">{t('search.contracts')}</div>
              {results.contracts.map((c) => (
                <button key={`c${c.sr_no}`} className="search-item" onClick={() => go(`/contracts/${c.sr_no}`)}>
                  <strong>#{c.sr_no}</strong> {c.vendor_name || '—'}
                  <span className="hint"> · {c.contract_service || ''}</span>
                </button>
              ))}
            </>
          )}
          {results.vendors.length > 0 && (
            <>
              <div className="search-group">{t('search.vendors')}</div>
              {results.vendors.map((v) => (
                <button key={`v${v.id}`} className="search-item" onClick={() => go(`/vendors/${v.id}`)}>
                  {v.name} <span className="hint"> · {t('search.vendorContracts', { count: v.contract_count ?? 0 })}</span>
                </button>
              ))}
            </>
          )}
          {(results.contracts.length > 0 || results.vendors.length > 0) && (
            <button className="search-item all" onClick={() => go(`/contracts?q=${encodeURIComponent(q.trim())}`)}>
              {t('search.seeAll', { term: q.trim() })}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function NotificationBell() {
  const { t, fmt } = useI18n()
  const navigate = useNavigate()
  const [unread, setUnread] = useState(0)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState([])

  const refresh = () => api.get('/notifications/unread-count').then((r) => setUnread(r.unread)).catch(() => {})

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, 60000)  // poll each minute
    return () => clearInterval(timer)
  }, [])

  function toggle() {
    const next = !open
    setOpen(next)
    if (next) api.get('/notifications?limit=20').then(setItems).catch(() => {})
  }

  async function openItem(n) {
    try { await api.post(`/notifications/${n.id}/read`) } catch { /* ignore */ }
    setOpen(false); refresh()
    if (n.link) navigate(n.link)
  }

  async function markAll() {
    try { await api.post('/notifications/read-all') } catch { /* ignore */ }
    setItems((xs) => xs.map((x) => ({ ...x, read: true })))
    refresh()
  }

  return (
    <div className="bell">
      <button className="secondary" onClick={toggle} style={{ width: '100%' }}>
        🔔 {unread > 0 ? t('notifications.openWithCount', { count: unread }) : t('notifications.open')}
      </button>
      {open && (
        <div className="bell-menu">
          <div className="toolbar" style={{ margin: '0 0 6px' }}>
            <strong>{t('notifications.title')}</strong>
            <span className="spacer" />
            <button className="secondary" onClick={markAll} style={{ padding: '2px 8px' }}>{t('notifications.markAllRead')}</button>
          </div>
          {items.length === 0 && <p className="hint">{t('notifications.empty')}</p>}
          {items.map((n) => (
            <button key={n.id} type="button"
              className={`as-button bell-item${n.read ? '' : ' unread'}`}
              style={{ display: 'block', width: '100%' }} onClick={() => openItem(n)}>
              <div>{n.message}</div>
              <div className="hint" style={{ fontSize: '0.6875rem' }}>{fmt.dateTime(n.created_at)}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function ChangePasswordModal({ onClose }) {
  const t = useT()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [error, setError] = useState(null)
  const [done, setDone] = useState(false)
  const policy = usePasswordPolicy()

  async function submit() {
    setError(null)
    try {
      await api.post('/auth/change-password', { current_password: current, new_password: next })
      setDone(true)
    } catch (e) { setError(e.message) }
  }

  return (
    <Modal onClose={onClose} label={t('account.changeMyPassword')} style={{ maxWidth: 400 }}>
      <h3>{t('account.changeMyPassword')}</h3>
      {done ? (
        <>
          <div className="success">{t('account.passwordUpdated')}</div>
          <button onClick={onClose}>{t('action.close')}</button>
        </>
      ) : (
        <>
          <label htmlFor="layout-current-password">{t('account.currentPassword')}</label>
          <input id="layout-current-password" type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
          <label htmlFor="layout-new-password-min-8">{t('account.newPassword')}</label>
          <input id="layout-new-password-min-8" type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
          <PasswordRules policy={policy} />
          {error && <div className="error">{error}</div>}
          <div className="toolbar" style={{ marginTop: 12 }}>
            {/* The length the server will actually enforce, not the 8 this
                form used to assume — an administrator can raise it. */}
            <button disabled={!current || next.length < (policy?.min_length || 8)} onClick={submit}>{t('account.updatePassword')}</button>
            <button className="secondary" onClick={onClose}>{t('action.cancel')}</button>
          </div>
        </>
      )}
    </Modal>
  )
}

function AppVersion() {
  const [v, setV] = useState(null)
  useEffect(() => { api.get('/version').then(setV).catch(() => {}) }, [])
  if (!v) return null
  const title = [
    v.commit ? `build ${v.commit}` : null,
    v.build_date ? new Date(v.build_date).toLocaleString() : null,
  ].filter(Boolean).join(' · ')
  return <div className="app-version" title={title}>v{v.version}</div>
}

export default function Layout({ children }) {
  const t = useT()
  // The short name if this deployment set one, else the application's own,
  // which is translated. A brand is shown as it was typed in every language.
  const { shortName: brandShort } = useBrand()
  const { user, logout, isAdmin, canAuthor, canSeePage } = useAuth()
  const [showPw, setShowPw] = useState(false)
  const [navOpen, setNavOpen] = useState(false)  // mobile off-canvas sidebar
  // A link renders only when the user's role satisfies BOTH the module-level
  // permission (unchanged security posture) and the admin-configured page access.
  const show = (key, roleOk = true) => roleOk && canSeePage(key)
  return (
    <div className={`layout${navOpen ? ' nav-open' : ''}`}>
      {/* The first thing Tab reaches, and invisible until then. Without it every
          page begins with the whole navigation — fifteen links to pass before
          the content, on every page, every time. */}
      <RouteAnnouncer />
      <a className="skip-link" href="#main">{t('nav.skipToContent')}</a>
      
      <div className="mobile-topbar">
        <button className="hamburger" aria-label={t('nav.open')} aria-expanded={navOpen}
          onClick={() => setNavOpen(true)}>☰</button>
        <BrandMark size={22} maxWidth={110} title={t('app.shortName')} />
        {/* A configured name is the organisation's own, so it is shown as they
            typed it in every language — see branding.jsx. */}
        <span className="mobile-title" data-i18n={brandShort ? 'data' : undefined}>
          {brandShort || t('app.shortName')}
        </span>
      </div>
      {navOpen && <div className="nav-backdrop" onClick={() => setNavOpen(false)} aria-hidden="true" />}
      <aside className="sidebar">
        <h1 className="brand-heading">
          <BrandMark size={26} maxWidth={140} title={t('app.shortName')} />
          <span data-i18n={brandShort ? 'data' : undefined}>
            {brandShort || t('app.shortName')}
          </span>
        </h1>
        <GlobalSearch />
        {/* Closing the drawer is delegated from the links inside rather than
            bound to each one. This is not an interaction on the <nav>: pressing
            Enter on a link fires a click that bubbles to here, so the keyboard
            path is the same as the mouse path. */}
        {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions */}
        <nav onClick={() => setNavOpen(false)}>
          {show('dashboard') && <NavLink to="/" end>{t('nav.dashboard')}</NavLink>}
          {show('requests') && <NavLink to="/requests">{t('nav.requests')}</NavLink>}
          {show('tasks') && <NavLink to="/tasks">{t('nav.tasks')}</NavLink>}
          {show('ingestion') && <NavLink to="/ingestion">{t('nav.ingestion')}</NavLink>}
          {show('validation') && <NavLink to="/validation">{t('nav.validation')}</NavLink>}
          {show('duplicates') && <NavLink to="/duplicates">{t('nav.duplicates')}</NavLink>}
          {show('contracts') && <NavLink to="/contracts">{t('nav.contracts')}</NavLink>}
          {show('repository_ai') && <NavLink to="/repository-ai">🔎 {t('nav.repositoryAi')}</NavLink>}
          {show('obligations') && <NavLink to="/obligations">{t('nav.obligations')}</NavLink>}
          {show('authoring', canAuthor) && <NavLink to="/authoring/new">✎ {t('nav.authoring')}</NavLink>}
          {show('drafts', canAuthor) && <NavLink to="/authoring/drafts">{t('nav.drafts')}</NavLink>}
          {show('reviews', canAuthor) && <NavLink to="/reviews">{t('nav.reviews')}</NavLink>}
          {show('templates', canAuthor) && <NavLink to="/authoring/templates">{t('nav.templates')}</NavLink>}
          {show('clauses', canAuthor) && <NavLink to="/authoring/clauses">{t('nav.clauses')}</NavLink>}
          {show('redline', canAuthor) && <NavLink to="/authoring/inbox">{t('nav.redline')}</NavLink>}
          {show('signatures', canAuthor) && <NavLink to="/authoring/signatures">{t('nav.signatures')}</NavLink>}
          {show('vendors') && <NavLink to="/vendors">{t('nav.vendors')}</NavLink>}
          {show('rules') && <NavLink to="/rules">{t('nav.rules')}</NavLink>}
          {show('portfolio') && <NavLink to="/portfolio">{t('nav.portfolio')}</NavLink>}
          {show('leakage') && <NavLink to="/leakage">{t('nav.leakage')}</NavLink>}
          {show('reports') && <NavLink to="/reports">{t('nav.reports')}</NavLink>}
          {show('report_builder') && <NavLink to="/report-builder">{t('nav.reportBuilder')}</NavLink>}
          {show('ai_governance', canAuthor) && <NavLink to="/ai-governance">{t('nav.aiGovernance')}</NavLink>}
          {show('audit', isAdmin) && <NavLink to="/audit">{t('nav.audit')}</NavLink>}
          {show('retention', isAdmin) && <NavLink to="/retention">{t('nav.retention')}</NavLink>}
          {show('settings', isAdmin) && <NavLink to="/settings">{t('nav.settings')}</NavLink>}
        </nav>
        <div className="userbox">
          <div>{user.name}</div>
          {/* The server names roles in English. The set is small and closed,
              so it is translated here rather than leaving one English word in
              an otherwise translated sidebar. */}
          <div style={{ opacity: 0.7 }}>{t(`role.${user.role}`)}</div>
          <div style={{ marginTop: 6 }}><NotificationBell /></div>
          <button className="secondary" onClick={() => setShowPw(true)} style={{ marginTop: 6 }}>{t('account.changePassword')}</button>
          <NavLink to="/account" className="btn secondary" style={{ marginTop: 6, display: 'block', textAlign: 'center' }}>{t('account.myAccount')}</NavLink>
          <ThemeToggle />
          <LocaleSwitcher />
          <button className="secondary" onClick={logout} style={{ marginTop: 6 }}>{t('account.signOut')}</button>
        </div>
        <AppVersion />
      </aside>
      {/* tabIndex={-1} so the skip link can move focus here. Without it the
          browser scrolls to the heading and leaves focus where it was, so the
          next Tab returns to the navigation the reader just skipped. */}
      <main className="main" id="main" tabIndex={-1}>{children}</main>
      {showPw && <ChangePasswordModal onClose={() => setShowPw(false)} />}
    </div>
  )
}
