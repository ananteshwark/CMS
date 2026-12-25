import { useAuth } from '../auth'
import { useI18n } from '../i18n'
import MfaSettings from '../components/MfaSettings'
import WordAddinSettings from '../components/WordAddinSettings'

/**
 * Your own account — the settings that are yours rather than the system's.
 *
 * Separate from Admin Settings on purpose: everyone reaches this page, while
 * Admin Settings is for administrators and changes what the whole install does.
 */
export default function MyAccount() {
  const { t } = useI18n()
  const { user } = useAuth()
  if (!user) return null
  return (
    <div>
      <h2>{t('account.title')}</h2>
      <div className="card">
        <table className="grid">
          <tbody>
            <tr><th style={{ width: 200 }}>{t('account.name')}</th><td>{user.name}</td></tr>
            <tr><th>{t('account.email')}</th><td>{user.email}</td></tr>
            <tr><th>{t('account.roles')}</th>
              <td>{(user.roles || [user.role]).map((r) => t(`role.${r}`)).join(', ')}</td></tr>
            <tr>
              <th>{t('account.department')}</th>
              <td>
                {user.department_name || <span className="hint">{t('account.noDepartment')}</span>}
                {' '}
                <span className="hint">{t('account.departmentHint')}</span>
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
