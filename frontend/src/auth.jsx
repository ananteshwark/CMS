import { createContext, useContext, useState } from 'react'
import { api } from './api'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => {
    const raw = localStorage.getItem('cms_user')
    return raw ? JSON.parse(raw) : null
  })

  function persist(data) {
    localStorage.setItem('cms_token', data.token)
    localStorage.setItem('cms_user', JSON.stringify(data.user))
    setUser(data.user)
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

  const role = user?.role
  const isAdmin = role === 'ADMIN'
  const canValidate = role === 'ADMIN' || role === 'VALIDATOR'
  // Authoring-module permissions (mirror the backend require_* rules)
  const canAuthor = ['ADMIN', 'VALIDATOR', 'AUTHOR', 'LEGAL', 'APPROVER'].includes(role)
  const isLegal = role === 'ADMIN' || role === 'LEGAL'
  const isApprover = role === 'ADMIN' || role === 'APPROVER'

  return (
    <AuthContext.Provider value={{ user, login, loginWithGoogle, logout, isAdmin, canValidate, canAuthor, isLegal, isApprover }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
