import { useCallback, useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { EditorContent, useEditor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { confirmDialog } from '../confirm'
import LocaleSwitcher from '../components/LocaleSwitcher'
import { useI18n } from '../i18n'

// The vocabularies the server owns, each with a catalogue on this side. A key
// the server adds later falls back to the key itself rather than to a blank.
const CHANGE_TYPES = new Set(['INSERT', 'DELETE', 'REPLACE', 'COMMENT'])
const DISPOSITIONS = new Set(['PENDING', 'ACCEPTED', 'REJECTED', 'COUNTERED', 'WITHDRAWN'])
const ACCESS_LEVELS = new Set(['VIEW', 'COMMENT', 'SUGGEST'])

// Flatten an authoring document to plain blocks (merge chips → their value text)
// so the vendor can edit it inline without the MergeField extension. The server
// diffs this same flattened form, so unchanged blocks read as equal.
function flattenDoc(doc) {
  if (!doc || !doc.content) return { type: 'doc', content: [{ type: 'paragraph' }] }
  const content = doc.content.map((block) => {
    const inline = (block.content || []).map((n) =>
      n.type === 'mergeField' ? { type: 'text', text: n.attrs?.value || '' } : n
    ).filter((n) => n.type !== 'text' || n.text)
    const out = { ...block, content: inline }
    if (block.type === 'heading') out.attrs = block.attrs || { level: 2 }
    return out
  })
  return { type: 'doc', content }
}

// Public, token-only vendor view. Uses raw fetch (no auth header, no api helper
// which would redirect to /login on 401).
// The fallback is what shows when the server sent no detail at all; the
// detail itself, when there is one, is the server's own English.
async function vget(token, path = '', fallback = '') {
  const res = await fetch(`/api/vendor/${token}${path}`)
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || fallback)
  return res.json()
}
async function vpost(token, path, body, fallback = '') {
  const res = await fetch(`/api/vendor/${token}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  })
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || fallback)
  return res.json()
}

function renderDoc(doc) {
  if (!doc || !doc.content) return null
  return doc.content.map((block, i) => {
    const text = (block.content || []).map((n) => n.type === 'text' ? n.text : (n.attrs?.value || `[${n.attrs?.field || ''}]`)).join('')
    if (block.type === 'heading') return <h3 key={i} style={{ marginBottom: 4 }}>{text}</h3>
    return <p key={i}>{text}</p>
  })
}

export default function VendorPortal() {
  const { t, fmt } = useI18n()
  const { token } = useParams()
  const [state, setState] = useState('loading')  // loading | otp | ready | error
  const [draft, setDraft] = useState(null)
  const [error, setError] = useState(null)
  const [otp, setOtp] = useState('')
  const [changes, setChanges] = useState([])
  const [message, setMessage] = useState(null)
  const [mode, setMode] = useState('view')   // 'view' | 'inline'
  const [comment, setComment] = useState('')

  const inlineEditor = useEditor({ extensions: [StarterKit], content: { type: 'doc', content: [{ type: 'paragraph' }] } })

  const load = useCallback(() => {
    vget(token, '', t('vp.linkError')).then((d) => {
      if (d.otp_required) { setState('otp'); return }
      setDraft(d); setState('ready')
      vget(token, '/changes').then(setChanges).catch(() => {})
    }).catch((e) => { setError(e.message); setState('error') })
  }, [token, t])
  useEffect(load, [load])

  async function verify() {
    try {
      await vpost(token, '/verify-otp', { code: otp }, t('vp.requestFailed'))
      load()
    } catch (e) { setError(e.message) }
  }
  async function submitAll() {
    try {
      const r = await vpost(token, '/submit', null, t('vp.requestFailed'))
      setMessage(r.message)
    } catch (e) { setError(e.message) }
  }
  async function submitComment() {
    if (!comment.trim()) return
    try {
      await vpost(token, '/changes', { change_type: 'COMMENT', rationale: comment.trim() }, t('vp.requestFailed'))
      setComment(''); setMessage(t('vp.commentSubmitted'))
      vget(token, '/changes').then(setChanges).catch(() => {})
    } catch (e) { setError(e.message) }
  }
  async function acceptVersion() {
    if (!await confirmDialog(t('vp.confirmAccept'))) return
    try {
      const r = await vpost(token, '/accept', null, t('vp.requestFailed'))
      setMessage(r.message)
      setDraft((d) => ({ ...d, vendor_accepted: true }))
    } catch (e) { setError(e.message) }
  }
  function startInline() {
    setMode('inline')
    if (inlineEditor && draft) inlineEditor.commands.setContent(flattenDoc(draft.document), false)
  }
  async function submitInline() {
    try {
      const r = await vpost(token, '/suggest-inline', { document: inlineEditor.getJSON() }, t('vp.requestFailed'))
      setMessage(r.created > 0 ? t('vp.captured', { count: r.created }) : t('vp.noChanges'))
      setMode('view')
      vget(token, '/changes').then(setChanges).catch(() => {})
    } catch (e) { setError(e.message) }
  }

  if (state === 'loading') return <div className="login-wrap"><p>{t('common.loading')}</p></div>
  if (state === 'error') {
    return (
      <div className="login-wrap"><div className="login-card">
        <h2>{t('vp.linkUnavailable')}</h2>
        <div className="error">{error}</div>
        <div style={{ marginTop: 18 }}><LocaleSwitcher id="vendor-locale-error" /></div>
      </div></div>
    )
  }
  if (state === 'otp') return (
    <div className="login-wrap"><div className="login-card">
      <h2>{t('vp.verifyTitle')}</h2>
      <p className="hint">{t('vp.verifyHint')}</p>
      <input value={otp} onChange={(e) => setOtp(e.target.value)} placeholder={t('vp.codePlaceholder')} />
      {error && <div className="error">{error}</div>}
      <div style={{ marginTop: 12 }}><button style={{ width: '100%' }} onClick={verify}>{t('vp.continue')}</button></div>
      {/* The switcher belongs on this step too: somebody who cannot read the
          page cannot get past the code box to reach it. */}
      <div style={{ marginTop: 18 }}><LocaleSwitcher id="vendor-locale-otp" /></div>
    </div></div>
  )

  const canReplace = draft.access === 'SUGGEST'
  const canComment = draft.access === 'SUGGEST' || draft.access === 'COMMENT'
  return (
    <div style={{ maxWidth: 1100, margin: '0 auto', padding: '24px 20px' }}>
      <div className="toolbar">
        {/* The draft's own title and the register's own type vocabulary. */}
        <h2 style={{ margin: 0 }} data-i18n="data">{draft.title}</h2>
        <span className="badge" data-i18n="data">{draft.contract_type}</span>
        <span className="hint">
          {t('vp.reviewingAs', {
            who: draft.recipient_name || draft.recipient_email,
            access: ACCESS_LEVELS.has(draft.access) ? t(`shareAccess.${draft.access}`) : draft.access,
          })}
        </span>
        <span className="spacer" />
        {/* A counterparty has no account here and so no sidebar to switch in. */}
        <LocaleSwitcher id="vendor-locale" />
      </div>
      {/* Written by the contract team who sent it. */}
      {draft.cover_message && <div className="card" data-i18n="data" style={{ background: '#f3f8ff' }}>{draft.cover_message}</div>}
      <div className="toolbar">
        {draft.due_at && <span className="hint">{t('vp.dueBy', { date: fmt.date(draft.due_at) })}</span>}
        <span className="spacer" />
        {draft.allow_download && (
          <a className="btn secondary" href={`/api/vendor/${token}/document.pdf`} target="_blank" rel="noreferrer">{t('vp.downloadPdf')}</a>
        )}
        {draft.access !== 'VIEW' && (
          draft.vendor_accepted
            ? <span className="badge VALIDATED">{t('vp.accepted')}</span>
            : <button onClick={acceptVersion} title={t('vp.acceptTitle')}>{t('vp.acceptVersion')}</button>
        )}
      </div>
      {message && <div className="success">{message}</div>}
      {error && <div className="error">{error}</div>}

      <div className="split">
        <div className="pane card" style={{ position: 'relative' }}>
          {draft.watermark && <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', opacity: 0.06, fontSize: '3rem', display: 'grid', placeItems: 'center', transform: 'rotate(-20deg)' }}>{t('vp.watermark')}</div>}
          {canReplace ? (
            <div className="toolbar" style={{ margin: '0 0 8px' }}>
              <span className="hint">{t(mode === 'inline' ? 'vp.editingHint' : 'vp.viewingHint')}</span>
              <span className="spacer" />
              {mode === 'view'
                ? <button className="secondary" onClick={startInline}>{t('vp.editInline')}</button>
                : <>
                    <button onClick={submitInline}>{t('vp.submitInline')}</button>
                    <button className="secondary" onClick={() => setMode('view')}>{t('action.cancel')}</button>
                  </>}
            </div>
          ) : (
            <div className="toolbar" style={{ margin: '0 0 8px' }}>
              <span className="hint">{t(canComment ? 'vp.readOnlyComment' : 'vp.readOnly')}</span>
            </div>
          )}
          {/* The contract's own words, headings and all. */}
          <div data-i18n="data">
            {mode === 'inline' && canReplace
              ? <div className="doc-surface"><EditorContent editor={inlineEditor} /></div>
              : renderDoc(draft.document)}
          </div>
        </div>
        {canComment && (
          <div className="pane" style={{ flex: '0 0 340px' }}>
            <div className="card">
              <h3>{t('vp.addComment')}</h3>
              <p className="hint" style={{ marginTop: 0 }}>
                {t(canReplace ? 'vp.commentHintSuggest' : 'vp.commentHintComment')}
              </p>
              <textarea rows={3} value={comment} onChange={(e) => setComment(e.target.value)}
                placeholder={t('vp.commentPlaceholder')} />
              <div style={{ marginTop: 8 }}>
                <button onClick={submitComment} disabled={!comment.trim()}>{t('vp.submitComment')}</button>
              </div>
            </div>
            <div className="card">
              <h3>{t('vp.yourResponses', { count: fmt.number(changes.length) })}</h3>
              {changes.map((c) => (
                <div key={c.id} className="snippet">
                  <strong>
                    {CHANGE_TYPES.has(c.change_type) ? t(`changeType.${c.change_type}`) : c.change_type}
                  </strong> {c.clause_type ? `· ${c.clause_type}` : ''}
                  <span className={`badge ${c.disposition === 'ACCEPTED' ? 'VALIDATED' : c.disposition === 'REJECTED' ? 'REJECTED' : 'PENDING_VALIDATION'}`} style={{ marginLeft: 6 }}>
                    {DISPOSITIONS.has(c.disposition) ? t(`disposition.${c.disposition}`) : c.disposition}
                  </span>
                  {/* Both of these are somebody's own words — the vendor's
                      rationale, and the contract team's reply to it. */}
                  {c.change_type === 'COMMENT' && c.rationale && <div className="hint" data-i18n="data">“{c.rationale}”</div>}
                  {c.disposition_reason && (
                    <div className="hint">
                      {t('vp.responseLabel', { text: c.disposition_reason })}
                    </div>
                  )}
                </div>
              ))}
              {changes.length === 0 && <p className="hint">{t('vp.nothingYet')}</p>}
              {changes.length > 0 && <div style={{ marginTop: 10 }}><button onClick={submitAll}>{t('vp.returnDraft')}</button></div>}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
