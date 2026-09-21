import { useAuth } from '../auth'
import MfaSettings from '../components/MfaSettings'
import WordAddinSettings from '../components/WordAddinSettings'

/**
 * Your own account — the settings that are yours rather than the system's.
 *
 * Separate from Admin Settings on purpose: everyone reaches this page, while
 * Admin Settings is for administrators and changes what the whole install does.
 */
export default function MyAccount() {
  const { user } = useAuth()
  if (!user) return null
  return (
    <div>
      <h2>My account</h2>
      <div className="card">
        <table className="grid">
          <tbody>
            <tr><th style={{ width: 200 }}>Name</th><td>{user.name}</td></tr>
            <tr><th>Email</th><td>{user.email}</td></tr>
            <tr><th>Roles</th><td>{(user.roles || [user.role]).join(', ')}</td></tr>
            <tr>
              <th>Department</th>
              <td>
                {user.department_name || <span className="hint">None set</span>}
                {' '}
                <span className="hint">
                  — decides which confidential contracts you can open.
                  An administrator sets this.
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <MfaSettings />
      <WordAddinSettings />
    </div>
  )
}
