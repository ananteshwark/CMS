import { useEffect, useState } from 'react'
import { api } from '../api'
import { useI18n } from '../i18n'

// How far ahead the rehearsal looks. The number is what goes to the server;
// only the word for it changes with the language.
const HORIZONS = [1, 7, 30, 90]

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
  const { t, fmt } = useI18n()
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
        <h3 style={{ margin: 0 }}>{t(rule ? 'reh.ifSaved' : 'reh.nextRun')}</h3>
        <span className="spacer" />
        <label htmlFor="rehearsal-days" style={{ margin: 0, whiteSpace: 'nowrap' }}>{t('reh.lookAhead')}</label>
        <select id="rehearsal-days" value={asked.days} onChange={(e) => ask(e.target.value)}>
          {HORIZONS.map((days) => (
            <option key={days} value={days}>
              {days === 1 ? t('reh.tonight') : t('reh.days', { count: days })}
            </option>
          ))}
        </select>
        <button className="secondary" disabled={busy} onClick={() => ask(asked.days)}>
          {t(busy ? 'reh.working' : 'reh.refresh')}
        </button>
        {onClose && <button className="secondary" onClick={onClose}>{t('action.close')}</button>}
      </div>

      <p className="hint" style={{ marginTop: 6 }}>{t('reh.nothingSent')}</p>

      {error && <div className="error">{error}</div>}
      {!result && !error && <p className="hint">{t('reh.working')}</p>}

      {result && !proposed && (
        <>
          <p>
            {/* One sentence rather than numbers bolded inside a fragment of
                English: the clause order differs by language, so a sentence
                assembled around <strong> here cannot be translated. */}
            {t('reh.wouldGoOut', {
              count: result.sending_count,
              sending: fmt.number(result.sending_count),
              addresses: t('reh.addresses', { count: result.recipients.length }),
            })}
            {result.silent_count > 0 && (
              <>
                {' '}<span className="hint warn">
                  {t('reh.silent', { count: result.silent_count })}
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
            {t('reh.compare', {
              today: fmt.number(result.sending_count),
              proposed: fmt.number(proposed.sending_count),
            })}
          </p>
          {proposed.new_recipients.length > 0 && (
            <p className="hint warn">
              {t('reh.newRecipients', { list: proposed.new_recipients.join(', ') })}
            </p>
          )}
          {result.departments?.length > 0 && (
            <table className="grid" style={{ marginBottom: 10 }}>
              <thead><tr><th>{t('reh.colDepartment')}</th><th>{t('reh.colRuleToday')}</th>
                <th>{t('reh.colContracts')}</th></tr></thead>
              <tbody>
                {result.departments.map((d) => (
                  <tr key={d.department_id}>
                    <td>{d.department}</td>
                    <td>
                      {d.current_rule || <span className="hint">{t('reh.noRule')}</span>}
                      {d.replaced && <span className="badge warn" style={{ marginLeft: 6 }}>{t('reh.replaced')}</span>}
                    </td>
                    <td>{fmt.number(d.contracts)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Group title={t('reh.wouldStart')} rows={proposed.added} tone="warn" />
          <Group title={t('reh.wouldStop')} rows={proposed.removed} tone="" />
          {proposed.added.length === 0 && proposed.removed.length === 0 && (
            <p className="hint">{t('reh.noChange')}</p>
          )}
        </>
      )}
    </div>
  )
}

function Group({ title, rows, tone }) {
  const { fmt } = useI18n()
  if (!rows || rows.length === 0) return null
  return (
    <>
      <h4 style={{ marginBottom: 4 }}>
        {title} <span className={`badge ${tone}`}>{fmt.number(rows.length)}</span>
      </h4>
      <Entries rows={rows} />
    </>
  )
}

function Entries({ rows }) {
  const { t, fmt } = useI18n()
  if (!rows || rows.length === 0) return <p className="hint">{t('reh.nothingInWindow')}</p>
  return (
    <table className="grid">
      <thead>
        <tr>
          <th>{t('reh.colDate')}</th><th>#</th><th>{t('reh.colCounterparty')}</th>
          <th>{t('reh.colDepartment')}</th><th>{t('reh.colExpires')}</th>
          <th>{t('reh.colRule')}</th><th>{t('reh.colWouldReach')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.sr_no}-${r.date}`} style={r.would_send ? undefined : { opacity: 0.65 }}>
            <td>{fmt.date(r.date)}</td>
            <td>{r.sr_no}</td>
            <td>{r.counterparty || t('common.none')}</td>
            <td>{r.department || t('common.none')}</td>
            <td>{fmt.date(r.end_date)}{' '}
              <span className="hint">{t('reh.daysRemaining', { count: r.days_remaining })}</span></td>
            <td>
              {r.rule || <span className="hint">{t('common.none')}</span>}
              {r.uses_contract_offsets && (
                <span className="badge" style={{ marginLeft: 4 }}
                  title={t('reh.ownOffsetsTitle')}>
                  {t('reh.ownOffsets')}
                </span>
              )}
            </td>
            <td>
              {r.would_send
                ? r.recipients.join(', ')
                : <span className="hint warn">{t('reh.noRecipient')}</span>}
              {r.would_escalate && (
                <div className="hint warn">{t('reh.escalatesTo', { email: r.escalation_email })}</div>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
