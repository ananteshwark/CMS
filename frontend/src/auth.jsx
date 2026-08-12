import { createContext, useContext, useEffect, useState } from 'react'
import { api } from './api'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => {
    const raw = localStorage.getItem('cms_user')
    return raw ? JSON.parse(raw) : null
  })
  // Effective page→roles access map (role admin). Null until loaded.
  const [pageAccess, setPageAccess] = useState(null)

  function persist(data) {
    localStorage.setItem('cms_token', data.token)
    localStorage.setItem('cms_user', JSON.stringify(data.user))
    setUser(data.user)
    // Let the session-expiry watcher re-read the new token's exp claim.
    try { window.dispatchEvent(new Event('cms:auth')) } catch { /* no window */ }
  }

  async function login(email, password) {
    persist(await api.post('/auth/login', { email, password }))
  }

  async function loginWithGoogle(credential) {
    persist(await api.post('/auth/google', { credential }))
  }

  function logout() {
    localStorage.removeItem('cms_token')
    localStorage.removeItem('cms_user')
    setUser(null)
  }

  // Load the role→page access map once a user is signed in (drives nav filtering).
  useEffect(() => {
    if (!user) { setPageAccess(null); return }
    let cancelled = false
    api.get('/settings/page-access')
      .then((cfg) => { if (!cancelled) setPageAccess(cfg?.access || {}) })
      .catch(() => { if (!cancelled) setPageAccess({}) })
    return () => { cancelled = true }
  }, [user])

  const role = user?.role
  const isSuperAdmin = role === 'SUPER_ADMIN'
  // SUPER_ADMIN supersedes every role gate (mirrors the backend require_roles bypass).
  const isAdmin = role === 'ADMIN' || isSuperAdmin
  const canValidate = ['ADMIN', 'VALIDATOR'].includes(role) || isSuperAdmin
  // Authoring-module permissions (mirror the backend require_* rules)
  const canAuthor = ['ADMIN', 'VALIDATOR', 'AUTHOR', 'LEGAL', 'APPROVER'].includes(role) || isSuperAdmin
  const isLegal = ['ADMIN', 'LEGAL'].includes(role) || isSuperAdmin
  const isApprover = ['ADMIN', 'APPROVER'].includes(role) || isSuperAdmin

  // Page-level gate for the navigation. SUPER_ADMIN sees everything; until the
  // config loads we optimistically allow (the API is still the security boundary).
  function canSeePage(key) {
    if (isSuperAdmin) return true
    if (!pageAccess) return true
    const allowed = pageAccess[key]
    return !allowed || allowed.includes(role)
  }

  return (
    <AuthContext.Provider value={{ user, login, loginWithGoogle, logout, isAdmin, isSuperAdmin, canValidate, canAuthor, isLegal, isApprover, canSeePage }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
