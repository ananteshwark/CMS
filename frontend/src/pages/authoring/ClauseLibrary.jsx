import { useEffect, useState } from 'react'
import { api } from '../../api'
import { useAuth } from '../../auth'
import { confirmDialog } from '../../confirm'
import Modal from '../../components/Modal'
import { useT } from '../../i18n'
import { clauseTypeLabel } from '../../authoring/clauseTypes'

const RISK = ['', 'VENDOR_FAVOURABLE', 'BALANCED', 'COMPANY_FAVOURABLE']
const STATUS = ['', 'DRAFT', 'APPROVED', 'DEPRECATED']
const TIERS = ['standard', 'fallback', 'walkaway']
const TIER_BADGE = { standard: 'VALIDATED', fallback: 'warn', walkaway: 'REJECTED' }

function TierBadge({ tier }) {
  const t = useT()
  if (!tier) return null
  const label = t(`tier.${tier}`)
  return (
    <span className={`badge ${TIER_BADGE[tier] || ''}`} style={{ marginLeft: 4 }}
          title={t('clauses.tierTitle', { tier: label })}>{label}</span>
  )
}

export default function ClauseLibrary() {
  const t = useT()
  const { isAdmin, isLegal, canAuthor } = useAuth()
  const [ai, setAi] = useState(null)
  const [taxonomy, setTaxonomy] = useState([])
  const [stats, setStats] = useState([])
  const [rows, setRows] = useState([])
  const [type, setType] = useState('')
  const [risk, setRisk] = useState('')
  const [status, setStatus] = useState('')
  const [q, setQ] = useState('')
  const [mostUsed, setMostUsed] = useState(false)
  const [curatedMode, setCuratedMode] = useState(false)
  const [playbook, setPlaybook] = useState(null)
  const [selected, setSelected] = useState(null)
  const [polishDraft, setPolishDraft] = useState('')
  const [clusters, setClusters] = useState(null)
  const [challenged, setChallenged] = useState([])
  const [error, setError] = useState(null)
  const [message, setMessage] = useState(null)

  const loadStats = () => api.get('/clauses/stats').then(setStats).catch(() => {})
  useEffect(() => {
    api.get('/clauses/taxonomy').then((r) => setTaxonomy(r.types)).catch(() => {})
    api.get('/clauses/ai-status').then(setAi).catch(() => {})
    api.get('/authoring/insights/most-challenged').then((r) => setChallenged(r.slice(0, 8))).catch(() => {})
    loadStats()
  }, [])

  useEffect(() => {
    if (curatedMode) {
      const p = new URLSearchParams()
      if (type) p.set('clause_type', type)
      api.get(`/clauses/curated?${p}`).then(setRows).catch((e) => setError(e.message))
      return
    }
    const p = new URLSearchParams()
    if (type) p.set('clause_type', type)
    if (risk) p.set('risk_posture', risk)
    if (status) p.set('status', status)
    if (q) p.set('q', q)
    if (mostUsed) p.set('most_used', 'true')
    const timer = setTimeout(() => api.get(`/clauses?${p}`).then(setRows).catch((e) => setError(e.message)), 200)
    return () => clearTimeout(timer)
  }, [type, risk, status, q, mostUsed, curatedMode])

  function reload() {
    const p = new URLSearchParams()
    if (type) p.set('clause_type', type)
    if (curatedMode) { api.get(`/clauses/curated?${p}`).then(setRows).catch(() => {}); return }
    if (risk) p.set('risk_posture', risk)
    if (status) p.set('status', status)
    if (q) p.set('q', q)
    if (mostUsed) p.set('most_used', 'true')
    api.get(`/clauses?${p}`).then(setRows).catch(() => {})
  }

  async function open(v) {
    const d = await api.get(`/clauses/${v.id}`).catch(() => null)
    setSelected(d); setPolishDraft(d?.polished_text || '')
  }

  async function act(fn) {
    try { await fn(); setMessage(t('clauses.updated')); loadStats(); reload(); if (selected) open(selected) }
    catch (e) { setError(e.message) }
  }

  async function loadPlaybook() {
    setError(null)
    try {
      const p = new URLSearchParams()
      if (type) p.set('clause_type', type)
      setPlaybook(await api.get(`/clauses/playbook?${p}`))
    } catch (e) { setError(e.message); setPlaybook(null) }
  }
  async function setTier(id, tier) {
    try { await api.post(`/clauses/versions/${id}/playbook-tier`, { tier }); setMessage(t('clauses.playbookUpdated')); loadStats(); reload(); if (selected && selected.id === id) open(selected) }
    catch (e) { setError(e.message) }
  }

  async function findDuplicates() {
    setError(null); setClusters([])
    try {
      const p = new URLSearchParams()
      if (type) p.set('clause_type', type)
      setClusters(await api.get(`/clauses/clusters?${p}`))
    } catch (e) { setError(e.message); setClusters(null) }
  }
  async function mergeInto(keepId, mergeId) {
    try { await api.post('/clauses/versions/merge', { keep_id: keepId, merge_id: mergeId }); setMessage(t('clauses.merged')); loadStats(); reload(); findDuplicates() }
    catch (e) { setError(e.message) }
  }

  async function curate() {
    setError(null)
    setMessage(type ? t('clauses.curatingType', { type }) : t('clauses.curatingAll'))
    try {
      const r = await api.post('/clauses/curate', { clause_type: type || null })
      setMessage(t('clauses.curated', {
        curated: r.curated, polished: r.polished, retired: r.retired || 0,
      }))
      loadStats(); reload()
    } catch (e) { setError(e.message) }
  }

  async function runLearn(reset) {
    setError(null)
    setMessage(ai && ai.enabled ? t('clauses.learningWith', { model: ai.model }) : t('clauses.learning'))
    try {
      const r = await api.post(`/clauses/learn${reset ? '?reset=true' : ''}`)
      setMessage(t('clauses.learned', {
        clauses: r.clauses,
        processed: r.processed,
        note: r.ai
          ? t('clauses.aiSegmented', { used: r.ai_used, processed: r.processed })
          : t('clauses.ruleBased'),
      }))
      loadStats()
    } catch (e) { setError(e.message) }
  }

  return (
    <div>
      <h2>{t('clauses.title')}</h2>
      {error && <div className="error">{error}</div>}
      {message && <div className="success">{message}</div>}

      <div className="card">
        <div className="toolbar" style={{ margin: 0 }}>
          <strong>{t('clauses.learnedFrom')}</strong>
          <span className="hint">{t('clauses.stats', {
            versions: stats.reduce((a, s) => a + s.versions, 0), types: stats.length,
          })}</span>
          {ai && (
            <span className={`badge ${ai.enabled ? 'VALIDATED' : 'ARCHIVED'}`}
                  title={t('clauses.aiProvider', { provider: ai.provider, model: ai.model || '—' })}>
              {ai.enabled ? t('clauses.aiOn', { model: ai.model }) : t('clauses.aiOff')}
            </span>
          )}
          {isLegal && <button className="secondary" onClick={() => setStatus(status === 'DRAFT' ? '' : 'DRAFT')} title={t('clauses.needsReviewTitle')}>
            {status === 'DRAFT' ? t('clauses.showAll') : t('clauses.needsReview')}
          </button>}
          <button className={`secondary${curatedMode ? ' active' : ''}`} onClick={() => setCuratedMode((c) => !c)}
                  title={t('clauses.curatedTitle')}>
            {curatedMode ? t('clauses.showAllVersions') : t('clauses.curatedTop5')}
          </button>
          <button className="secondary" onClick={loadPlaybook} title={t('clauses.playbookTitle')}>
            {t('clauses.playbook')}{type ? ` · ${type}` : ''}
          </button>
          <span className="spacer" />
          {canAuthor && <button className="secondary" onClick={async () => { if (await confirmDialog(t('clauses.compactConfirm'))) curate() }}
                                title={t('clauses.compactTitle')}>
            {type ? t('clauses.compactType', { type }) : t('clauses.compactAll')}
          </button>}
          {canAuthor && <button className="secondary" onClick={findDuplicates}
                                title={t('clauses.nearDupTitle')}>
            {t('clauses.nearDup')}
          </button>}
          {isAdmin && <button className="secondary" onClick={() => runLearn(false)}>{t('clauses.learnNew')}</button>}
          {isAdmin && <button className="secondary" onClick={() => runLearn(true)}>{t('clauses.relearnAll')}</button>}
        </div>
      </div>

      {challenged.length > 0 && (
        <div className="card">
          <h3>{t('clauses.mostChallenged')} <span className="hint">{t('clauses.mostChallengedHint')}</span></h3>
          <table className="grid">
            <thead><tr><th>{t('clauses.colClauseType')}</th><th>{t('clauses.colChallenged')}</th>
              <th>{t('clauses.colAccepted')}</th><th>{t('clauses.colRejected')}</th></tr></thead>
            <tbody>
              {challenged.map((c) => (
                <tr key={c.clause_type}>
                  <td><button type="button" className="as-button" style={{ color: '#14508a' }}
              onClick={() => setType(c.clause_type)}>{clauseTypeLabel(c.clause_type, t)}</button></td>
                  <td>{c.challenged}</td><td>{c.accepted}</td><td>{c.rejected}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="split">
        <div className="pane" style={{ flex: '0 0 260px' }}>
          <div className="card">
            <h3>{t('clauses.clauseTypes')}</h3>
            <div style={{ maxHeight: '60vh', overflow: 'auto' }}>
              <button type="button" className={`as-button clause-type${type === '' ? ' active' : ''}`}
                  aria-pressed={type === ''} onClick={() => setType('')}>{t('clauses.allTypes')}</button>
              {/* The value filtered on is the taxonomy's own name, which is
                  what setType sends and what the server matches; only the
                  word on the button moves. A type an administrator added
                  themselves shows as they typed it. */}
              {taxonomy.map((kind) => {
                const s = stats.find((x) => x.clause_type === kind)
                return (
                  <button key={kind} type="button" className={`as-button clause-type${type === kind ? ' active' : ''}`}
                  aria-pressed={type === kind} onClick={() => setType(kind)}>
                    {clauseTypeLabel(kind, t)} <span className="hint">{s ? `${s.versions}·${s.usage}` : '0'}</span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        <div className="pane">
          <div className="toolbar">
            <input placeholder={t('clauses.searchPlaceholder')} aria-label={t('clauses.searchPlaceholder')}
                   value={q} onChange={(e) => setQ(e.target.value)} />
            {/* Both filters send the server's own enum and show a translated word. */}
            <select aria-label={t('clauses.riskFilter')} value={risk} onChange={(e) => setRisk(e.target.value)}>
              {RISK.map((r) => <option key={r} value={r}>{r ? t(`riskPosture.${r}`) : t('riskPosture.any')}</option>)}
            </select>
            <select aria-label={t('clauses.statusFilter')} value={status} onChange={(e) => setStatus(e.target.value)}>
              {STATUS.map((s) => <option key={s} value={s}>{s ? t(`clauseStatus.${s}`) : t('clauseStatus.any')}</option>)}
            </select>
            <label style={{ margin: 0, display: 'inline-flex', gap: 4, alignItems: 'center', fontWeight: 400 }}>
              <input type="checkbox" style={{ width: 'auto' }} checked={mostUsed} onChange={(e) => setMostUsed(e.target.checked)} /> {t('clauses.mostUsed')}
            </label>
          </div>
          {curatedMode && <p className="hint">{t('clauses.curatedNote')}</p>}
          <table className="grid clause-list">
            <thead><tr>
              {curatedMode && <th style={{ width: 32 }}>#</th>}
              <th>{t('clauses.colType')}</th><th>{t('clauses.colVersion')}</th><th>{t('clauses.colRisk')}</th>
              <th>{t('clauses.colStatus')}</th><th>{t('clauses.colUsed')}</th><th /></tr></thead>
            <tbody>
              {rows.map((v) => (
                <tr key={v.id}>
                  {curatedMode && <td><span className="badge">{v.curated_rank}</span></td>}
                  <td>
                    {clauseTypeLabel(v.clause_type, t)}
                    {v.is_curated && !curatedMode && <span className="badge VALIDATED" style={{ marginLeft: 4 }}
                      title={t('clauses.curatedRank', { rank: v.curated_rank })}>{t('clauses.curatedBadge')}</span>}
                    <TierBadge tier={v.playbook_tier} />
                    <div className="hint clause-preview" title={v.text}>
                      {(curatedMode && v.polished_text ? v.polished_text : v.text || '').slice(0, 200)}
                      {((curatedMode && v.polished_text ? v.polished_text : v.text || '').length > 200) ? '…' : ''}
                    </div>
                  </td>
                  <td>{v.label}</td>
                  <td><span className={`riskbadge ${v.risk_posture}`}>{t(`riskPosture.${v.risk_posture}`)}</span></td>
                  <td><span className={`badge ${v.status === 'APPROVED' ? 'VALIDATED' : v.status === 'DEPRECATED' ? 'REJECTED' : 'PENDING_VALIDATION'}`}>{t(`clauseStatus.${v.status}`)}</span></td>
                  <td>{v.usage_count}</td>
                  <td><button className="secondary" onClick={() => open(v)}>{t('clauses.view')}</button></td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={curatedMode ? 7 : 6} className="hint">
                {curatedMode ? t('clauses.noCurated') : t('clauses.noClauses')}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {clusters !== null && (
        <Modal onClose={() => setClusters(null)}>
            <h3>{t('clauses.nearDupTitleModal')} <span className="hint">{t('clauses.nearDupHint')}</span></h3>
            {clusters.length === 0 && (
              <p className="hint">{type ? t('clauses.noNearDupType', { type }) : t('clauses.noNearDup')}</p>
            )}
            {clusters.map((c, i) => (
              <div key={i} className="card" style={{ background: '#f7fafc' }}>
                <strong>{clauseTypeLabel(c.clause_type, t)}</strong> <span className="hint">{t('clauses.keepMostUsed')}</span>
                <table className="grid" style={{ marginTop: 6 }}>
                  <tbody>
                    {c.members.map((m) => (
                      <tr key={m.id}>
                        <td>{m.id === c.representative_id ? <span className="badge VALIDATED">{t('clauses.keep')}</span> : ''}</td>
                        <td>{m.label} <span className="hint">{t('clauses.usedTimes', { count: m.usage_count })}</span><div className="hint">{m.text}</div></td>
                        <td>{m.id !== c.representative_id && canAuthor &&
                          <button className="secondary" onClick={() => mergeInto(c.representative_id, m.id)}>{t('clauses.mergeIntoKeep')}</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
            <div className="toolbar" style={{ marginTop: 10 }}><button className="secondary" onClick={() => setClusters(null)}>{t('action.close')}</button></div>
        </Modal>
      )}

      {playbook !== null && (
        <Modal onClose={() => setPlaybook(null)} style={{ maxWidth: 860 }}>
            <h3>{type ? t('clauses.playbookModalType', { type }) : t('clauses.playbookModal')}</h3>
            <p className="hint">{t('clauses.playbookIntro')}</p>
            {playbook.length === 0 && (
              <p className="hint">{type ? t('clauses.noTiersType', { type }) : t('clauses.noTiers')}</p>
            )}
            {playbook.map((g) => (
              <div key={g.clause_type} className="card" style={{ background: 'var(--surface-2, #f7fafc)' }}>
                <strong>{clauseTypeLabel(g.clause_type, t)}</strong>
                {TIERS.map((tier) => (
                  g.tiers[tier].length > 0 && (
                    <div key={tier} style={{ marginTop: 6 }}>
                      <TierBadge tier={tier} />
                      {g.tiers[tier].map((v) => (
                        <div key={v.id} className="snippet" style={{ whiteSpace: 'pre-wrap', margin: '4px 0', fontSize: '0.8125rem' }}>
                          <div className="toolbar" style={{ margin: 0 }}>
                            <span className="hint">{t('clauses.usedTimesX', { label: v.label, count: v.usage_count })}</span>
                            <span className="spacer" />
                            <button className="linklike" onClick={() => { setPlaybook(null); open(v) }}>{t('clauses.open')}</button>
                          </div>
                          {(v.polished_text || v.text || '').slice(0, 400)}
                        </div>
                      ))}
                    </div>
                  )
                ))}
              </div>
            ))}
            <div className="toolbar" style={{ marginTop: 10 }}><button className="secondary" onClick={() => setPlaybook(null)}>{t('action.close')}</button></div>
        </Modal>
      )}

      {selected && (
        <Modal onClose={() => setSelected(null)}>
            <h3>{clauseTypeLabel(selected.clause_type, t)} · <span data-i18n="data">{selected.label}</span></h3>
            <div className="toolbar" style={{ margin: '0 0 8px' }}>
              <span className={`riskbadge ${selected.risk_posture}`}>{t(`riskPosture.${selected.risk_posture}`)}</span>
              <span className={`badge ${selected.status === 'APPROVED' ? 'VALIDATED' : 'PENDING_VALIDATION'}`}>{t(`clauseStatus.${selected.status}`)}</span>
              <span className="hint">{t('clauses.usedSummary', {
                count: selected.usage_count, vendors: selected.used_by_vendors,
                departments: selected.used_by_departments,
              })}</span>
              <span className="spacer" />
              <select aria-label={t('clauses.riskFilter')} defaultValue={selected.risk_posture} onChange={(e) => act(() => api.put(`/clauses/versions/${selected.id}`, { risk_posture: e.target.value }))}>
                {RISK.slice(1).map((r) => <option key={r} value={r}>{t(`riskPosture.${r}`)}</option>)}
              </select>
              <button className="secondary" onClick={() => act(() => api.post(`/clauses/versions/${selected.id}/summarize`))}>{t('clauses.summarize')}</button>
              {isLegal && <button className="secondary" onClick={() => act(() => api.post(`/clauses/versions/${selected.id}/approve`))}>{t('clauses.approve')}</button>}
              {isLegal && <button className="secondary" onClick={() => act(() => api.post(`/clauses/versions/${selected.id}/deprecate`))}>{t('clauses.deprecate')}</button>}
            </div>
            <div className="toolbar" style={{ margin: '0 0 8px', alignItems: 'center' }}>
              <span className="hint">{t('clauses.playbookTier')}</span>
              <TierBadge tier={selected.playbook_tier} />
              {isLegal ? (
                <select aria-label={t('clauses.playbookTier')} value={selected.playbook_tier || ''} onChange={(e) => setTier(selected.id, e.target.value || null)}
                        title={t('clauses.setTierTitle')}>
                  <option value="">{t('clauses.notInPlaybook')}</option>
                  {TIERS.map((tier) => <option key={tier} value={tier}>{t(`tier.${tier}`)}</option>)}
                </select>
              ) : (!selected.playbook_tier && <span className="hint">{t('clauses.notSet')}</span>)}
              <span className="hint">{t('clauses.tierLegend')}</span>
            </div>
            {selected.summary && <p className="hint">{t('clauses.differenceSummary', { summary: selected.summary })}</p>}
            <h4 style={{ marginBottom: 4 }}>{t('clauses.clauseText')} <span className="hint">{t('clauses.clauseTextHint')}</span></h4>
            <div className="snippet" style={{ whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto' }}>{selected.text}</div>
            {selected.original_text && (
              <details style={{ marginTop: 6 }}>
                <summary className="hint" style={{ cursor: 'pointer' }}>
                  {t('clauses.beforePolish')}
                </summary>
                <div className="snippet" style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto', marginTop: 4 }}>
                  {selected.original_text}
                </div>
                {canAuthor && (
                  <button className="secondary" style={{ marginTop: 6 }}
                    onClick={() => act(() => api.post(`/clauses/versions/${selected.id}/revert-polish`))}>
                    {t('clauses.restoreWording')}
                  </button>
                )}
              </details>
            )}
            <div className="toolbar" style={{ margin: '10px 0 4px' }}>
              <h4 style={{ margin: 0 }}>{t('clauses.polishedText')} <span className="hint">{t('clauses.polishedHint')}</span></h4>
              <span className="spacer" />
              {canAuthor && <button className="secondary" onClick={async () => {
                try { const d = await api.post(`/clauses/versions/${selected.id}/polish`); setSelected(d); setPolishDraft(d.polished_text || ''); setMessage(t('clauses.polished')) }
                catch (e) { setError(e.message) }
              }}>{t('clauses.polish')}</button>}
              {canAuthor && <button onClick={() => act(() => api.put(`/clauses/versions/${selected.id}`, { polished_text: polishDraft }))} disabled={polishDraft === (selected.polished_text || '')}>{t('clauses.savePolished')}</button>}
            </div>
            <p className="hint" style={{ margin: '0 0 4px' }}>
              {t('clauses.polishNote')}
            </p>
            <textarea rows={6} value={polishDraft} onChange={(e) => setPolishDraft(e.target.value)}
                      aria-label={t('clauses.polishedText')}
                      placeholder={t('clauses.polishPlaceholder')} disabled={!canAuthor}
                      style={{ fontFamily: 'inherit', width: '100%' }} />
            {selected.siblings && selected.siblings.length > 0 && (
              <>
                <h4>{t('clauses.otherVersions')}</h4>
                <table className="grid">
                  <thead><tr><th>{t('clauses.colLabel')}</th><th>{t('clauses.colRisk')}</th>
                    <th>{t('clauses.colStatus')}</th><th>{t('clauses.colUsed')}</th><th /></tr></thead>
                  <tbody>
                    {selected.siblings.map((s) => (
                      <tr key={s.id}>
                        <td>{s.label}</td><td>{t(`riskPosture.${s.risk_posture}`)}</td>
                        <td>{t(`clauseStatus.${s.status}`)}</td><td>{s.usage_count}</td>
                        <td><button className="secondary" onClick={() => act(() => api.post('/clauses/versions/merge', { keep_id: selected.id, merge_id: s.id }))}>{t('clauses.mergeIntoThis')}</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            <div className="toolbar" style={{ marginTop: 10 }}><button className="secondary" onClick={() => setSelected(null)}>{t('action.close')}</button></div>
        </Modal>
      )}
    </div>
  )
}
