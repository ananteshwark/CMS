import { createContext, useContext, useState } from 'react'
import { api } from './api'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => {
    const raw = localStorage.getItem('cms_user')
    return raw ? JSON.parse(raw) : null
  })

  async function login(email, password) {
    const data = await api.post('/auth/login', { email, password })
    localStorage.setItem('cms_token', data.token)
    localStorage.setItem('cms_user', JSON.stringify(data.user))
    setUser(data.user)
  }

  function logout() {
    localStorage.removeItem('cms_token')
    localStorage.removeItem('cms_user')
    setUser(null)
  }

  const isAdmin = user?.role === 'ADMIN'
  const canValidate = user?.role === 'ADMIN' || user?.role === 'VALIDATOR'

  return (
    <AuthContext.Provider value={{ user, login, logout, isAdmin, canValidate }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
