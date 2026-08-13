import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'

// Google-Docs-style review inbox: every request you're tagged in, with the
// highlighted section, tracked reviewer input, and (for the author) accept /
// reject of a suggested revision. No register-field pane here — just reviews.
function StatusBadge({ r }) {
  if (r.resolution === 'accepted') return <span className="badge VALIDATED">accepted</span>
  if (r.resolution === 'rejected') return <span className="badge REJECTED">rejected</span>
  if (r.status === 'reviewed') {
    return r.outcome === 'approved'
      ? <span className="badge VALIDATED">approved</span>
      : <span className="badge warn">changes suggested</span>
  }
  return <span className="badge warn">pending</span>
}

function ReviewerForm({ r, onDone }) {
  const [suggested, setSuggested] = useState(r.excerpt || '')
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)

  async function submit(outcome) {
    setBusy(true); setErr(null)
    try {
      await api.post(`/authoring/review-requests/${r.id}/complete`, {
        outcome,
        comment: comment.trim() || null,
        suggested_text: outcome === 'changes_requested' ? (suggested.trim() || null) : null,
      })
      onDone()
    } catch (e) { setErr(e.message); setBusy(false) }
  }

  return (
    <div className="review-respond">
      <label>Suggest a revision to the highlighted text (optional)</label>
      <textarea rows={3} value={suggested} onChange={(e) => setSuggested(e.target.value)} />
      <label>Comment</label>
      <textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)}
        placeholder="Explain your suggestion or approval…" />
      {err && <div className="error">{err}</div>}
      <div className="toolbar" style={{ marginTop: 8 }}>
        <button disabled={busy} onClick={() => submit('approved')}>Approve as-is</button>
        <button className="danger" disabled={busy} onClick={() => submit('changes_requested')}>Suggest changes</button>
      </div>
    </div>
  )
}

function SuggestionDiff({ r }) {
  if (!r.suggested_text) return null
  return (
    <div className="suggestion-diff">
      <div className="sug-old"><span className="sug-tag">Original</span>{r.excerpt || '—'}</div>
      <div className="sug-new"><span className="sug-tag">Suggested</span>{r.suggested_text}</div>
    </div>
  )
}

function ReviewCard({ r, mine, onChange }) {
  const [busy, setBusy] = useState(false)
  async function act(kind) {
    setBusy(true)
    try { await api.post(`/authoring/review-requests/${r.id}/${kind}`); onChange() }
    catch (e) { alert(e.message); setBusy(false) }
  }
  const authorCanDecide = r.my_role === 'author' && r.status === 'reviewed'
    && r.suggested_text && !r.resolution && !r.draft_finalized

  return (
    <div className="review-card">
      <div className="toolbar" style={{ margin: 0 }}>
        <Link to={`/authoring/drafts/${r.draft_id}`}><strong>{r.draft_title || `Draft #${r.draft_id}`}</strong></Link>
        <StatusBadge r={r} />
        <span className="spacer" />
        <span className="hint">
          {r.my_role === 'reviewer' ? `from ${r.requested_by_name || 'author'}` : `reviewer: ${r.reviewer_name}`}
          {r.requested_at ? ` · ${new Date(r.requested_at).toLocaleDateString()}` : ''}
        </span>
      </div>

      {r.excerpt
        ? <blockquote className="review-excerpt">{r.excerpt}</blockquote>
        : <p className="hint">Whole-draft review (no specific section highlighted).</p>}
      {r.note && <p className="hint">Note: {r.note}</p>}

      {/* Reviewer's tracked input */}
      {r.reviewer_comment && <p><b>{r.reviewer_name}:</b> {r.reviewer_comment}</p>}
      <SuggestionDiff r={r} />

      {/* Reviewer still to respond */}
      {mine && r.status === 'pending' && !r.draft_finalized && (
        <ReviewerForm r={r} onDone={onChange} />
      )}

      {/* Author decision on a suggestion */}
      {authorCanDecide && (
        <div className="toolbar" style={{ marginTop: 8 }}>
          <button disabled={busy} onClick={() => act('accept')}>✓ Accept &amp; apply</button>
          <button className="secondary" disabled={busy} onClick={() => act('reject')}>✗ Reject</button>
          <span className="hint">Accepting replaces the highlighted text in the draft.</span>
        </div>
      )}
      {r.resolution && (
        <p className="hint">{r.resolution === 'accepted' ? 'Suggestion applied to the draft.' : 'Suggestion was not applied.'}</p>
      )}
    </div>
  )
}

export default function Reviews() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const load = useCallback(() => {
    api.get('/authoring/my-reviews').then(setData).catch((e) => setError(e.message))
  }, [])
  useEffect(() => { load() }, [load])

  if (error) return <div className="error">{error}</div>
  if (!data) return <p className="hint">Loading…</p>

  const reviewer = data.as_reviewer || []
  const author = data.as_author || []
  const pending = reviewer.filter((r) => r.status === 'pending').length

  return (
    <div>
      <h2>Reviews</h2>
      <p className="hint">
        Every review you’re tagged in. Reviewers suggest revisions on the highlighted section;
        the author accepts (applies it to the draft) or rejects — like suggesting mode in a doc.
      </p>

      <div className="card">
        <h3>Assigned to me {pending > 0 && <span className="badge warn">{pending} to review</span>}</h3>
        {reviewer.length === 0 && <p className="hint">Nothing assigned to you.</p>}
        {reviewer.map((r) => <ReviewCard key={r.id} r={r} mine onChange={load} />)}
      </div>

      <div className="card">
        <h3>My review requests</h3>
        {author.length === 0 && <p className="hint">You haven’t requested any reviews.</p>}
        {author.map((r) => <ReviewCard key={r.id} r={r} mine={false} onChange={load} />)}
      </div>
    </div>
  )
}
