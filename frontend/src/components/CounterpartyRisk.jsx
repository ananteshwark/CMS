import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'

const BAND_TONE = { high: 'REJECTED', medium: 'warn', low: 'VALIDATED' }

/**
 * What the register knows about our dealings with this counterparty.
 *
 * The bar is the least important thing here and it is drawn smallest for that
 * reason. What makes this usable is the row underneath each factor: the
 * sentence that earned the points and the contracts it came from, so somebody
 * who disagrees can go and look rather than argue with a number.
 */
export default function CounterpartyRisk({ vendorId }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    let cancelled = false
    api.get(`/vendors/${vendorId}/risk`)
      .then((d) => { if (!cancelled) setData(d) })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [vendorId])

  if (error) return <div className="card"><div className="error">{error}</div></div>
  if (!data) return null

  return (
    <div className="card">
      <div className="toolbar" style={{ margin: 0, alignItems: 'baseline' }}>
        <h3 style={{ margin: 0 }}>Counterparty risk</h3>
        <span className={`badge ${BAND_TONE[data.band] || ''}`}>{data.band}</span>
        <span className="hint">{data.score} of {data.max_score} · {data.contract_count} live contract(s)</span>
      </div>

      {data.disagrees && (
        <p className="hint" style={{ marginTop: 6 }}>
          Someone recorded this counterparty as <strong>{data.stated_rating}</strong>,
          which is not what the contracts below add up to. Both are kept — their
          judgement may rest on something this system does not hold.
          {data.risk_notes && <> Their note: “{data.risk_notes}”</>}
        </p>
      )}

      <table className="grid" style={{ marginTop: 10 }}>
        <thead>
          <tr>
            <th style={{ width: 180 }}>Factor</th>
            <th style={{ width: 70 }}>Points</th>
            <th>What the register shows</th>
          </tr>
        </thead>
        <tbody>
          {data.factors.map((f) => (
            <tr key={f.factor}>
              <td>{f.label}</td>
              <td className={f.points > 0 ? '' : 'hint'}>{f.points} / {f.weight}</td>
              <td>
                {f.detail}
                {f.contracts.length > 0 && (
                  <div className="hint" style={{ marginTop: 2 }}>
                    {f.contracts.slice(0, 12).map((sr, i) => (
                      <span key={sr}>
                        {i > 0 && ', '}
                        <Link to={`/contracts/${sr}`}>#{sr}</Link>
                      </span>
                    ))}
                    {f.contracts.length > 12 && ` and ${f.contracts.length - 12} more`}
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <p className="hint" style={{ marginTop: 8 }}>{data.covers}</p>
    </div>
  )
}
