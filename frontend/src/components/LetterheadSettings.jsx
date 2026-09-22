import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { confirmDialog } from '../confirm'
import { useT } from '../i18n'

// The default letterhead is stored under the empty business unit: it is what a
// draft prints on when its BU is unset, or has no letterhead of its own.
const DEFAULT_BU = ''

function Band({ bu, kind, letterhead, onUpload, onClear, busy }) {
  const t = useT()
  const input = useRef(null)
  const band = kind === 'header' ? letterhead?.header : letterhead?.footer
  // The image endpoint resolves the BU the same way the exports do, so what is
  // previewed here is the artwork a contract will actually come out on. The
  // cache-buster is what makes a replacement show immediately — the URL is
  // otherwise identical.
  const src = band
    ? `/api/settings/letterhead/image?bu=${encodeURIComponent(bu)}&kind=${kind}&v=${encodeURIComponent(letterhead.updated_at || '')}`
    : null

  return (
    <div style={{ flex: 1, minWidth: 0 }}>
      <label>{t(kind === 'header' ? 'lh.headerArtwork' : 'lh.footerArtwork')}</label>
      {src ? (
        <div className="letterhead-preview">
          <img src={src} alt={t('lh.previewAlt', {
            kind: t(kind === 'header' ? 'lh.kindHeader' : 'lh.kindFooter'),
            bu: bu || t('lh.theDefault'),
          })} />
        </div>
      ) : (
        <p className="hint" style={{ margin: '4px 0 8px' }}>
          {t(kind === 'header' ? 'lh.noHeader' : 'lh.noFooter')}
        </p>
      )}
      {band && (
        <p className="hint" style={{ margin: '2px 0 6px' }}>
          {t('lh.bandSize', { width: band.width, height: band.height, inches: band.band_inches })}
        </p>
      )}
      <div className="toolbar" style={{ margin: 0 }}>
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp"
               style={{ display: 'none' }}
               onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onUpload(kind, f) }} />
        <button className="secondary" disabled={busy} onClick={() => input.current?.click()}>
          {t(band ? 'lh.replace' : 'lh.upload')}
        </button>
        {kind === 'footer' && band && (
          <button className="secondary" disabled={busy} onClick={() => onClear('footer')}>{t('action.remove')}</button>
        )}
      </div>
    </div>
  )
}

export default function LetterheadSettings({ businessUnits, onSaved, onError }) {
  const t = useT()
  const [rows, setRows] = useState([])
  const [bu, setBu] = useState(DEFAULT_BU)
  const [busy, setBusy] = useState(false)
  // Bumped to refetch after an upload or a delete. A counter rather than an
  // imperative load() so the fetch lives in the effect, where the stale guard
  // can drop a response that lost a race to a newer one.
  const [reloads, setReloads] = useState(0)
  const reload = useCallback(() => setReloads((n) => n + 1), [])

  useEffect(() => {
    let stale = false
    api.get('/settings/letterheads')
      .then((r) => { if (!stale) setRows(r.letterheads || []) })
      .catch((e) => { if (!stale) onError(e.message) })
    return () => { stale = true }
  }, [reloads, onError])

  const current = rows.find((r) => r.business_unit === bu) || null

  async function upload(kind, file) {
    setBusy(true)
    try {
      const fd = new FormData()
      fd.append('file', file)
      // Raw fetch rather than api.post: this is multipart, and the api layer
      // JSON-encodes bodies. The session rides on the cookie; uploadHeaders()
      // supplies the CSRF token the write needs.
      const url = `/api/settings/letterhead?bu=${encodeURIComponent(bu)}&kind=${kind}`
      const res = await fetch(url, {
        method: 'POST', headers: api.uploadHeaders(), credentials: 'same-origin', body: fd,
      })
      if (!res.ok) {
        let detail = res.statusText
        try { detail = (await res.json()).detail || detail } catch { /* not json */ }
        throw new Error(detail)
      }
      reload()
      onSaved(t('lh.savedFor', { bu: bu || t('lh.allOtherBUs') }))
    } catch (e) { onError(e.message) } finally { setBusy(false) }
  }

  async function clear(kind) {
    const what = kind === 'all'
      ? t('lh.confirmDeleteAll', { bu: bu || t('lh.theDefault') })
      : t('lh.confirmRemoveFooter')
    if (!await confirmDialog(what)) return
    setBusy(true)
    try {
      await api.del(`/settings/letterhead?bu=${encodeURIComponent(bu)}&kind=${kind}`)
      reload()
      onSaved(t('lh.updated'))
    } catch (e) { onError(e.message) } finally { setBusy(false) }
  }

  // Every BU that could have one, plus any letterhead whose BU has since been
  // removed from the master list — those still apply to existing drafts, so
  // hiding them would hide a letterhead that is still in use.
  const orphans = rows
    .map((r) => r.business_unit)
    .filter((name) => name && !businessUnits.includes(name))
  const options = [DEFAULT_BU, ...businessUnits, ...orphans]
  const configured = new Set(rows.map((r) => r.business_unit))

  return (
    <div>
      <p className="hint" style={{ marginTop: 0 }}>{t('lh.intro')}</p>

      <div className="toolbar" style={{ margin: '0 0 10px' }}>
        <label htmlFor="lh-bu" style={{ margin: 0 }}>{t('lh.businessUnit')}</label>
        <select id="lh-bu" value={bu} onChange={(e) => setBu(e.target.value)} style={{ maxWidth: 280 }}>
          {options.map((name) => (
            <option key={name || '__default__'} value={name}>
              {name || t('lh.defaultBU')}
              {configured.has(name) ? ' ✓' : ''}
              {name && orphans.includes(name) ? ` ${t('lh.notInList')}` : ''}
            </option>
          ))}
        </select>
        <span className="spacer" />
        {current && (
          <button className="danger" disabled={busy} onClick={() => clear('all')}>
            {t('lh.deleteLetterhead')}
          </button>
        )}
      </div>

      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <Band bu={bu} kind="header" letterhead={current} onUpload={upload} onClear={clear} busy={busy} />
        <Band bu={bu} kind="footer" letterhead={current} onUpload={upload} onClear={clear} busy={busy} />
      </div>

      {current && (
        <p className="hint" style={{ marginBottom: 0 }}>
          {t('lh.textHeight', { inches: current.text_height_inches })}
        </p>
      )}
      {options.length === 1 && (
        <p className="hint">{t('lh.addBUsFirst')}</p>
      )}
    </div>
  )
}
