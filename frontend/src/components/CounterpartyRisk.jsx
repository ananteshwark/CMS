import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useT } from '../i18n'

const BAND_TONE = { high: 'REJECTED', medium: 'warn', low: 'VALIDATED' }

// The factors the scorer knows about, mirroring FACTORS in
// backend/app/services/counterparty_risk.py. The response carries an English
// label beside each key; the key is what gets translated.
const FACTOR_KEYS = new Set([
  'concentration', 'legal_terms', 'delivery', 'compliance', 'obligations', 'continuity',
])

/**
 * What the register knows about our dealings with this counterparty.
 *
 * The bar is the least important thing here and it is drawn smallest for that
 * reason. What makes this usable is the row underneath each factor: the
 * sentence that earned the points and the contracts it came from, so somebody
 * who disagrees can go and look rather than argue with a number.
 *
 * That sentence is composed on the server and arrives in English — the limit
 * described in docs/LOCALISATION.md.
 */
export default function CounterpartyRisk({ vendorId }) {
  const t = useT()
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

  const factorLabel = (f) => (FACTOR_KEYS.has(f.factor) ? t(`factor.${f.factor}`) : f.label)

  return (
    <div className="card">
      <div className="toolbar" style={{ margin: 0, alignItems: 'baseline' }}>
        <h3 style={{ margin: 0 }}>{t('counterpartyRisk.title')}</h3>
        <span className={`badge ${BAND_TONE[data.band] || ''}`}>{t(`risk.${data.band}`)}</span>
        <span className="hint">{t('counterpartyRisk.summary', {
          score: data.score, max: data.max_score, count: data.contract_count,
        })}</span>
      </div>

      {data.disagrees && (
        <p className="hint" style={{ marginTop: 6 }}>
          {t('counterpartyRisk.disagrees', { rating: t(`risk.${data.stated_rating}`) })}
          {data.risk_notes && <> {t('counterpartyRisk.theirNote', { note: data.risk_notes })}</>}
        </p>
      )}

      <table className="grid" style={{ marginTop: 10 }}>
        <thead>
          <tr>
            <th style={{ width: 180 }}>{t('counterpartyRisk.colFactor')}</th>
            <th style={{ width: 70 }}>{t('counterpartyRisk.colPoints')}</th>
            <th>{t('counterpartyRisk.colEvidence')}</th>
          </tr>
        </thead>
        <tbody>
          {data.factors.map((f) => (
            <tr key={f.factor}>
              <td>{factorLabel(f)}</td>
              <td className={f.points > 0 ? '' : 'hint'}>
                {t('counterpartyRisk.points', { points: f.points, weight: f.weight })}
              </td>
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
                    {f.contracts.length > 12
                      && ` ${t('counterpartyRisk.andMore', { count: f.contracts.length - 12 })}`}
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
