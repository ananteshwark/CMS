import { NavLink } from 'react-router-dom'
import { useAuth } from '../auth'

export default function Layout({ children }) {
  const { user, logout, isAdmin } = useAuth()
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
          {isAdmin && <NavLink to="/settings">Admin Settings</NavLink>}
        </nav>
        <div className="userbox">
          <div>{user.name}</div>
          <div style={{ opacity: 0.7 }}>{user.role}</div>
          <button className="secondary" onClick={logout}>Sign out</button>
        </div>
      </aside>
      <main className="main">{children}</main>
    </div>
  )
}
