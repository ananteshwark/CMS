import { useEffect, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import LocaleSwitcher from '../components/LocaleSwitcher'
import { useT } from '../i18n'

// H4: the page an approver lands on from the notification email. Sealed and
// standalone — no sidebar, no sign-in, and the token exposes exactly one draft
// and one approval stage.
export default function ApprovalAction() {
  const t = useT()
  const { token } = useParams()
  const [params] = useSearchParams()
  const [info, setInfo] = useState(null)
  const [note, setNote] = useState('')
  const [done, setDone] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    api.get(`/approval-action/${token}`).then(setInfo).catch((e) => setError(e.message))
  }, [token])

  async function decide(kind) {
    setBusy(true); setError(null)
    try {
      const r = await api.post(`/approval-action/${token}/${kind}`, { note: note.trim() || null })
      setDone(r.decision)
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  // ?d=approve / ?d=reject only preselects the intent — the person still confirms.
  const intent = params.get('d')

  return (
    <div className="login-wrap">
      <div className="login-card" style={{ maxWidth: 520 }}>
        <h2>{t('appr.title')}</h2>

        {error && <div className="error">{error}</div>}

        {done && (
          <div className="success">
            {t(done === 'APPROVED' ? 'appr.recordedApproved' : 'appr.recordedRejected')}
          </div>
        )}

        {!done && info && (
          <>
            <table className="grid" style={{ marginBottom: 12 }}>
              <tbody>
                <tr><td>{t('appr.rowDraft')}</td>
                  <td data-i18n="data"><strong>#{info.draft_id}</strong> {info.draft_title}</td></tr>
                <tr><td>{t('appr.rowType')}</td><td>{info.contract_type || t('common.none')}</td></tr>
                {/* The server names the stage; this page has no catalogue to
                    match it against, because an approval policy's stages are
                    written by the administrator who set the policy up. */}
                <tr><th scope="row">{t('appr.rowStage')}</th><td data-i18n="data">{info.stage}</td></tr>
                <tr><th scope="row">{t('appr.rowApprover')}</th><td>{info.approver_email}</td></tr>
              </tbody>
            </table>

            <label htmlFor="approvalaction-note-optional">{t('appr.note')}</label>
            <textarea id="approvalaction-note-optional" rows={3} value={note} onChange={(e) => setNote(e.target.value)}
              placeholder={t('appr.notePlaceholder')} />

            <div className="toolbar" style={{ marginTop: 14 }}>
              <button disabled={busy} onClick={() => decide('approve')}
                style={intent === 'approve' ? undefined : { }}>
                ✓ {t('appr.approve')}
              </button>
              <button className="danger" disabled={busy} onClick={() => decide('reject')}>
                ✗ {t('appr.reject')}
              </button>
            </div>
            <p className="hint" style={{ marginTop: 12 }}>{t('appr.onceOnly')}</p>
          </>
        )}

        {!done && !info && !error && <p className="hint">{t('common.loading')}</p>}

        {/* Nobody reaching this page has signed in, so there is no switcher in
            a sidebar to fall back on. Without one, the only say an approver
            has over the language is whatever their browser asks for. */}
        <div style={{ marginTop: 18 }}><LocaleSwitcher id="approval-locale" /></div>
      </div>
    </div>
  )
}
