import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { confirmDialog } from '../confirm'

// How a credit stands, in the words that say what to do next rather than the
// enum's. CLAIMABLE is the state that costs money.
const CLAIM_LABELS = {
  NONE: '—',
  CLAIMABLE: 'Claim it',
  CLAIMED: 'Claimed',
  WAIVED: 'Waived',
  EXPIRED: 'Window closed',
}

const CLAIM_TONE = {
  CLAIMABLE: 'PENDING_VALIDATION',
  CLAIMED: 'VALIDATED',
  EXPIRED: 'REJECTED',
}

function money(amount, currency) {
  if (amount == null) return '—'
  return `${currency || ''} ${Number(amount).toLocaleString()}`.trim()
}

function parseTiers(text) {
  // "99.5:5, 99:10, 98:25" — a credit table as people say it out loud. A line
  // that cannot be read is dropped rather than guessed at, because a wrong
  // percentage becomes a claim for the wrong amount.
  return text
    .split(/[,\n]/)
    .map((part) => part.split(':').map((s) => s.trim()))
    .filter((pair) => pair.length === 2 && pair[0] !== '' && pair[1] !== '')
    .map(([threshold, pct]) => ({ threshold: Number(threshold), credit_pct: Number(pct) }))
    .filter((t) => Number.isFinite(t.threshold) && Number.isFinite(t.credit_pct))
}

function tiersToText(tiers) {
  return (tiers || []).map((t) => `${t.threshold}:${t.credit_pct}`).join(', ')
}

/**
 * What this contract promised, what the vendor actually delivered, and what a
 * miss is worth.
 *
 * The credit column is the point. A service level with no reading against it is
 * a sentence from the document; a reading that fell short, priced, with the
 * date the claim has to be in by, is money — and the register knew none of it
 * before because nobody was counting.
 */
export default function ServiceLevels({ srNo, canEdit }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({
    name: '', metric: 'uptime_pct', unit: '%', target: '', period: 'monthly',
    tiers: '', period_fee: '', claim_window_days: '',
  })
  const [reading, setReading] = useState({})   // level id → {period_start, value}

  const load = useCallback(async () => {
    try { setData(await api.get(`/contracts/${srNo}/service-levels`)) }
    catch (e) { setError(e.message) }
  }, [srNo])

  useEffect(() => {
    let cancelled = false
    api.get(`/contracts/${srNo}/service-levels`)
      .then((d) => { if (!cancelled) setData(d) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [srNo])

  function pickMetric(metric) {
    const known = (data?.metrics || []).find((m) => m.metric === metric)
    setForm((f) => ({ ...f, metric, unit: known ? known.unit : f.unit }))
  }

  async function addLevel(e) {
    e.preventDefault()
    setError(null); setBusy(true)
    try {
      await api.post(`/contracts/${srNo}/service-levels`, {
        name: form.name.trim(),
        metric: form.metric,
        unit: form.unit,
        target: Number(form.target),
        period: form.period,
        credit_tiers: parseTiers(form.tiers),
        period_fee: form.period_fee === '' ? null : Number(form.period_fee),
        claim_window_days: form.claim_window_days === '' ? null : Number(form.claim_window_days),
      })
      setForm({ ...form, name: '', target: '', tiers: '', period_fee: '', claim_window_days: '' })
      setAdding(false)
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function removeLevel(level) {
    const ok = await confirmDialog({
      title: `Remove "${level.name}"?`,
      message: 'Readings recorded against it are removed from the leakage report too.',
      confirmText: 'Remove',
    })
    if (!ok) return
    setError(null)
    try { await api.del(`/service-levels/${level.id}`); await load() }
    catch (e) { setError(e.message) }
  }

  async function addReading(level) {
    const entry = reading[level.id] || {}
    if (!entry.period_start || entry.value === '' || entry.value == null) return
    setError(null); setBusy(true)
    try {
      await api.post(`/service-levels/${level.id}/readings`, {
        period_start: entry.period_start, value: Number(entry.value), note: entry.note || null,
      })
      setReading({ ...reading, [level.id]: {} })
      await load()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  async function settle(row, status) {
    setError(null)
    let reason = null
    let reference = null
    if (status === 'WAIVED') {
      // Waiving is giving money away; the record should say why.
      reason = window.prompt('Why is this credit being waived?')
      if (!reason) return
    } else {
      reference = window.prompt('Credit note or claim reference (optional)') || null
    }
    try {
      await api.patch(`/readings/${row.id}/claim`, { status, reference, reason })
      await load()
    } catch (e) { setError(e.message) }
  }

  if (!data) return null

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h3 style={{ marginTop: 0 }}>Service levels</h3>
      {error && <div className="error">{error}</div>}

      {data.levels.length === 0 && (
        <p className="hint">
          Nothing recorded yet. Writing this contract&rsquo;s commitments down here is
          what lets the register say whether they were met — and what a miss is
          worth when they were not.
        </p>
      )}

      {data.levels.map((level) => (
        <div key={level.id} style={{ marginBottom: 18 }}>
          <div className="toolbar" style={{ margin: 0, alignItems: 'baseline' }}>
            <strong>{level.name}</strong>
            <span className="hint">
              {level.direction === 'at_most' ? 'at most' : 'at least'} {level.target}{level.unit},
              measured {level.period}
              {level.credit_tiers.length > 0 && `, credit ${tiersToText(level.credit_tiers)}`}
              {level.period_fee != null && ` of ${money(level.period_fee, level.currency)}`}
              {level.claim_window_days && `, claim within ${level.claim_window_days} days`}
            </span>
            <span className="spacer" />
            {canEdit && <button className="danger" onClick={() => removeLevel(level)}>×</button>}
          </div>

          {level.readings.length > 0 && (
            <table className="grid" style={{ marginTop: 6 }}>
              <thead>
                <tr>
                  <th>Period</th><th>Measured</th><th>Met</th><th>Credit</th>
                  <th>Claim by</th><th>Status</th><th></th>
                </tr>
              </thead>
              <tbody>
                {level.readings.map((row) => (
                  <tr key={row.id}>
                    <td>{row.period_start}</td>
                    <td>{row.value}{level.unit}</td>
                    <td>{row.met ? 'Yes' : <span className="badge REJECTED">No</span>}</td>
                    <td>
                      {row.credit_amount != null
                        ? money(row.credit_amount, row.currency)
                        : (row.credit_pct ? `${row.credit_pct}% (no fee recorded)` : '—')}
                    </td>
                    <td className="hint">{row.claim_by || '—'}</td>
                    <td>
                      {row.claim_status === 'NONE' ? '—' : (
                        <span className={`badge ${CLAIM_TONE[row.claim_status] || ''}`}>
                          {CLAIM_LABELS[row.claim_status]}
                        </span>
                      )}
                      {row.waived_reason && <div className="hint">{row.waived_reason}</div>}
                      {row.claim_reference && <div className="hint">{row.claim_reference}</div>}
                    </td>
                    <td>
                      {canEdit && ['CLAIMABLE', 'EXPIRED'].includes(row.claim_status) && (
                        <div className="toolbar" style={{ margin: 0 }}>
                          <button className="secondary" onClick={() => settle(row, 'CLAIMED')}>
                            Claimed
                          </button>
                          <button className="secondary" onClick={() => settle(row, 'WAIVED')}>
                            Waive
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {canEdit && (
            <div className="toolbar" style={{ marginTop: 6, alignItems: 'flex-end' }}>
              <div>
                <label htmlFor={`period-${level.id}`}>Period</label>
                <input id={`period-${level.id}`} type="date"
                       value={(reading[level.id] || {}).period_start || ''}
                       onChange={(e) => setReading({
                         ...reading,
                         [level.id]: { ...(reading[level.id] || {}), period_start: e.target.value },
                       })} />
              </div>
              <div>
                <label htmlFor={`value-${level.id}`}>Measured ({level.unit})</label>
                <input id={`value-${level.id}`} type="number" step="any" style={{ maxWidth: 120 }}
                       value={(reading[level.id] || {}).value ?? ''}
                       onChange={(e) => setReading({
                         ...reading,
                         [level.id]: { ...(reading[level.id] || {}), value: e.target.value },
                       })} />
              </div>
              <button disabled={busy} onClick={() => addReading(level)}>Record period</button>
            </div>
          )}
        </div>
      ))}

      {canEdit && (adding ? (
        <form onSubmit={addLevel} style={{ borderTop: '1px solid var(--line, #ddd)', paddingTop: 10 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label htmlFor="sl-name">What is promised</label>
              <input id="sl-name" value={form.name} required
                     placeholder="Platform availability"
                     onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div>
              <label htmlFor="sl-metric">Measured as</label>
              <select id="sl-metric" value={form.metric} onChange={(e) => pickMetric(e.target.value)}>
                {(data.metrics || []).map((m) => (
                  <option key={m.metric} value={m.metric}>{m.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="sl-target">Target ({form.unit})</label>
              <input id="sl-target" type="number" step="any" required value={form.target}
                     onChange={(e) => setForm({ ...form, target: e.target.value })} />
            </div>
            <div>
              <label htmlFor="sl-period">Measured every</label>
              <select id="sl-period" value={form.period}
                      onChange={(e) => setForm({ ...form, period: e.target.value })}>
                <option value="monthly">Month</option>
                <option value="quarterly">Quarter</option>
                <option value="annual">Year</option>
              </select>
            </div>
            <div>
              <label htmlFor="sl-tiers">Credit table</label>
              <input id="sl-tiers" value={form.tiers} placeholder="99.5:5, 99:10, 98:25"
                     onChange={(e) => setForm({ ...form, tiers: e.target.value })} />
              <span className="hint">
                threshold:percent, worst match wins — &ldquo;below 99%, credit 10%&rdquo;.
              </span>
            </div>
            <div>
              <label htmlFor="sl-fee">Fee for one period</label>
              <input id="sl-fee" type="number" step="any" value={form.period_fee}
                     onChange={(e) => setForm({ ...form, period_fee: e.target.value })} />
              <span className="hint">Without it the credit stays a percentage, not money.</span>
            </div>
            <div>
              <label htmlFor="sl-window">Claim within (days)</label>
              <input id="sl-window" type="number" min="1" value={form.claim_window_days}
                     onChange={(e) => setForm({ ...form, claim_window_days: e.target.value })} />
              <span className="hint">After this the credit is lost, so it becomes a deadline.</span>
            </div>
          </div>
          <div className="toolbar" style={{ marginTop: 10 }}>
            <button disabled={busy || !form.name.trim()}>Add service level</button>
            <button type="button" className="secondary" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <button className="secondary" onClick={() => setAdding(true)}>Add a service level</button>
      ))}
    </div>
  )
}
