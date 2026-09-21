import { useEffect, useState } from 'react'
import { api } from '../api'

/**
 * What the reminder engine would do, before it does it.
 *
 * The thing nobody can undo here is an email. An administrator editing a rule
 * mapped to a department with four hundred contracts had no way to see what
 * that would send until it had sent — and then it is with the counterparty.
 *
 * So: the addresses, not a count. "12 reminders will be sent" is not what
 * anybody is nervous about; "to whom" is. Contracts that would fire but have
 * nobody to send to are shown as well, because a silent row looks like
 * coverage and is not.
 *
 * `rule` is the rule currently on screen, saved or not. Passing it asks the
 * server what would change if it were saved; leaving it out asks what tonight
 * looks like as things stand.
 */
export default function ReminderRehearsal({ rule, onClose }) {
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(true)
  // The request that is in flight, rather than the inputs that describe it.
  // The rule being rehearsed is a fresh object on every keystroke in the
  // editor above, so it cannot be an effect dependency — a snapshot is taken
  // when somebody asks, which is also when they mean it.
  const [asked, setAsked] = useState(() => ({ days: 1, rule: rule || null }))

  useEffect(() => {
    let cancelled = false
    api.post('/rehearsal/reminders', { days: Number(asked.days), rule: asked.rule })
      .then((r) => { if (!cancelled) { setResult(r); setError(null); setBusy(false) } })
      .catch((e) => { if (!cancelled) { setError(e.message); setBusy(false) } })
    // A slow rehearsal that lands after the panel closes, or after a second
    // one was asked for, must not overwrite what is on screen.
    return () => { cancelled = true }
  }, [asked])

  function ask(days) {
    setBusy(true)
    setAsked({ days, rule: rule || null })
  }

  const proposed = result?.proposed

  return (
    <div className="card">
      <div className="toolbar" style={{ margin: 0, alignItems: 'center', flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0 }}>
          {rule ? 'If this rule were saved' : 'What the next run would send'}
        </h3>
        <span className="spacer" />
        <label htmlFor="rehearsal-days" style={{ margin: 0, whiteSpace: 'nowrap' }}>Look ahead</label>
        <select id="rehearsal-days" value={asked.days} onChange={(e) => ask(e.target.value)}>
          <option value="1">tonight</option>
          <option value="7">7 days</option>
          <option value="30">30 days</option>
          <option value="90">90 days</option>
        </select>
        <button className="secondary" disabled={busy} onClick={() => ask(asked.days)}>
          {busy ? 'Working…' : 'Refresh'}
        </button>
        {onClose && <button className="secondary" onClick={onClose}>Close</button>}
      </div>

      <p className="hint" style={{ marginTop: 6 }}>
        Nothing is sent and nothing is saved. This runs the same engine the
        nightly job runs, against the real register.
      </p>

      {error && <div className="error">{error}</div>}
      {!result && !error && <p className="hint">Working…</p>}

      {result && !proposed && (
        <>
          <p>
            <strong>{result.sending_count}</strong>
            {' '}reminder(s) would go out to{' '}
            <strong>{result.recipients.length}</strong> address(es).
            {result.silent_count > 0 && (
              <>
                {' '}<span className="hint warn">
                  {result.silent_count} contract(s) are due a reminder with no recipient
                  configured — those send nothing.
                </span>
              </>
            )}
          </p>
          <Entries rows={result.current} />
        </>
      )}

      {proposed && (
        <>
          <p>
            Today this rule set sends <strong>{result.sending_count}</strong>;
            {' '}with this change it would send <strong>{proposed.sending_count}</strong>.
          </p>
          {proposed.new_recipients.length > 0 && (
            <p className="hint warn">
              New addresses that would start receiving reminders:{' '}
              {proposed.new_recipients.join(', ')}
            </p>
          )}
          {result.departments?.length > 0 && (
            <table className="grid" style={{ marginBottom: 10 }}>
              <thead><tr><th>Department</th><th>Rule today</th><th>Contracts</th></tr></thead>
              <tbody>
                {result.departments.map((d) => (
                  <tr key={d.department_id}>
                    <td>{d.department}</td>
                    <td>
                      {d.current_rule || <span className="hint">none</span>}
                      {d.replaced && <span className="badge warn" style={{ marginLeft: 6 }}>replaced</span>}
                    </td>
                    <td>{d.contracts}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Group title="Would start sending" rows={proposed.added} tone="warn" />
          <Group title="Would stop sending" rows={proposed.removed} tone="" />
          {proposed.added.length === 0 && proposed.removed.length === 0 && (
            <p className="hint">Nothing changes in this window.</p>
          )}
        </>
      )}
    </div>
  )
}

function Group({ title, rows, tone }) {
  if (!rows || rows.length === 0) return null
  return (
    <>
      <h4 style={{ marginBottom: 4 }}>
        {title} <span className={`badge ${tone}`}>{rows.length}</span>
      </h4>
      <Entries rows={rows} />
    </>
  )
}

function Entries({ rows }) {
  if (!rows || rows.length === 0) return <p className="hint">Nothing in this window.</p>
  return (
    <table className="grid">
      <thead>
        <tr>
          <th>Date</th><th>#</th><th>Counterparty</th><th>Department</th>
          <th>Expires</th><th>Rule</th><th>Would reach</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.sr_no}-${r.date}`} style={r.would_send ? undefined : { opacity: 0.65 }}>
            <td>{r.date}</td>
            <td>{r.sr_no}</td>
            <td>{r.counterparty || '—'}</td>
            <td>{r.department || '—'}</td>
            <td>{r.end_date} <span className="hint">({r.days_remaining}d)</span></td>
            <td>
              {r.rule || <span className="hint">—</span>}
              {r.uses_contract_offsets && (
                <span className="badge" style={{ marginLeft: 4 }}
                  title="This contract carries its own offsets, which outrank the rule">
                  own offsets
                </span>
              )}
            </td>
            <td>
              {r.would_send
                ? r.recipients.join(', ')
                : <span className="hint warn">no recipient — sends nothing</span>}
              {r.would_escalate && (
                <div className="hint warn">escalates to {r.escalation_email}</div>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
