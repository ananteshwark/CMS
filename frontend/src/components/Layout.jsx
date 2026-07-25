import { useState } from 'react'
import { NavLink } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'

function ChangePasswordModal({ onClose }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [error, setError] = useState(null)
  const [done, setDone] = useState(false)

  async function submit() {
    setError(null)
    try {
      await api.post('/auth/change-password', { current_password: current, new_password: next })
      setDone(true)
    } catch (e) { setError(e.message) }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" style={{ maxWidth: 400 }}>
        <h3>Change my password</h3>
        {done ? (
          <>
            <div className="success">Password updated.</div>
            <button onClick={onClose}>Close</button>
          </>
        ) : (
          <>
            <label>Current password</label>
            <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
            <label>New password (min 8 characters)</label>
            <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
            {error && <div className="error">{error}</div>}
            <div className="toolbar" style={{ marginTop: 12 }}>
              <button disabled={!current || next.length < 8} onClick={submit}>Update password</button>
              <button className="secondary" onClick={onClose}>Cancel</button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default function Layout({ children }) {
  const { user, logout, isAdmin } = useAuth()
  const [showPw, setShowPw] = useState(false)
  return (
    <div className="layout">
      <aside className="sidebar">
        <h1>Contract MS</h1>
        <nav>
          <NavLink to="/" end>Dashboard</NavLink>
          <NavLink to="/ingestion">Ingestion Log</NavLink>
          <NavLink to="/validation">Validation Queue</NavLink>
          <NavLink to="/duplicates">Duplicate Review</NavLink>
          <NavLink to="/contracts">Contracts</NavLink>
          <NavLink to="/vendors">Vendors</NavLink>
          <NavLink to="/rules">Reminder Rules</NavLink>
          <NavLink to="/reports">Reports</NavLink>
          {isAdmin && <NavLink to="/audit">Audit Log</NavLink>}
          {isAdmin && <NavLink to="/retention">Data Retention</NavLink>}
          {isAdmin && <NavLink to="/settings">Admin Settings</NavLink>}
        </nav>
        <div className="userbox">
          <div>{user.name}</div>
          <div style={{ opacity: 0.7 }}>{user.role}</div>
          <button className="secondary" onClick={() => setShowPw(true)} style={{ marginTop: 6 }}>Change password</button>
          <button className="secondary" onClick={logout} style={{ marginTop: 6 }}>Sign out</button>
        </div>
      </aside>
      <main className="main">{children}</main>
      {showPw && <ChangePasswordModal onClose={() => setShowPw(false)} />}
    </div>
  )
}
