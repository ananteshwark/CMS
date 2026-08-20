import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as pdfjs from 'pdfjs-dist'
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker'

// The worker is bundled and served from our own origin — nothing is fetched
// from a CDN, so this renders on an air-gapped server.
//
// `?worker` rather than `?url` on purpose. Loading it by URL made the worker
// the only `.mjs` file in the build, and nginx's stock mime.types has no entry
// for that extension: it went out as application/octet-stream, and because we
// send X-Content-Type-Options: nosniff the browser refused the module import —
// "Failed to fetch dynamically imported module". Every other asset was fine,
// being `.js`. Vite bundles this form as an ordinary worker script instead, so
// the deployment no longer depends on the server knowing a MIME type it may
// not have been told about.
//
// Constructed on first use rather than at import: a throw at module scope would
// reject this lazily-imported chunk and take the whole contract page with it,
// which is a poor trade for an optional overlay. Failing here just means the
// caller shows the browser's own viewer.
let workerPort = null

function ensureWorker() {
  if (workerPort === null) {
    workerPort = new PdfWorker()
    pdfjs.GlobalWorkerOptions.workerPort = workerPort
  }
  return workerPort
}

// Risk spans arrive as offsets into the *extracted* text, which is not the text
// PDF.js reads off the page: the extractor and the renderer disagree about line
// breaks, ligatures and column order. So the offsets cannot be carried over —
// the quote has to be found again in each page's own text.
//
// This mirrors the server's anchoring (services/text_anchor.py): try the
// whitespace-normalized quote, then its longest distinctive fragment. Anything
// that still cannot be placed is reported rather than silently dropped, exactly
// as the extracted-text view does.
// The two extractors disagree in small, predictable ways. Measured on a plain
// generated contract, pypdf produced "vendor's" where PDF.js produced
// "vendor’s" — one curly apostrophe, and an exact match over a whole clause is
// lost. Real documents add ligatures, non-breaking spaces and dash variants.
// Folding these to their plain equivalents removes most of the disagreement
// before matching.
//
// Every fold must keep the character map aligned, so a substitution that
// lengthens the text (the ﬁ ligature becoming two characters) records one map
// entry per output character. See pageIndex.
const FOLD = {
  '\u2018': "'", '\u2019': "'", '\u201A': "'", '\u201B': "'", '\u02BC': "'",
  '\u201C': '"', '\u201D': '"', '\u201E': '"', '\u2033': '"',
  '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2013': '-', '\u2014': '-',
  '\u2015': '-', '\u2212': '-',
  '\u00A0': ' ', '\u2007': ' ', '\u202F': ' ', '\u200B': '',
  '\uFB00': 'ff', '\uFB01': 'fi', '\uFB02': 'fl', '\uFB03': 'ffi', '\uFB04': 'ffl',
  '\u2026': '...',
}

export function fold(ch) {
  const mapped = FOLD[ch]
  return mapped === undefined ? ch.toLowerCase() : mapped
}

export function normalize(s) {
  let out = ''
  for (const ch of (s || '')) out += /\s/.test(ch) ? ' ' : fold(ch)
  return out.replace(/\s+/g, ' ').trim()
}

// Concatenate a page's text items into one normalized string, remembering which
// item (and which offset inside it) each character came from.
export function pageIndex(items) {
  let text = ''
  const map = []                       // map[i] = { itemIndex, offset } for text[i]
  let lastWasSpace = true
  items.forEach((item, itemIndex) => {
    const raw = item.str || ''
    for (let k = 0; k < raw.length; k++) {
      const ch = raw[k]
      if (/\s/.test(ch)) {
        if (lastWasSpace) continue
        text += ' '; map.push({ itemIndex, offset: k }); lastWasSpace = true
      } else {
        const folded = fold(ch)
        // One map entry per emitted character keeps map.length === text.length
        // even when a ligature expands.
        for (const _ of folded) map.push({ itemIndex, offset: k })
        text += folded
        if (folded) lastWasSpace = false
      }
    }
    // PDF.js marks a line break with hasEOL rather than a newline character.
    if (item.hasEOL && !lastWasSpace) {
      text += ' '; map.push({ itemIndex, offset: raw.length }); lastWasSpace = true
    }
  })
  return { text, map }
}

// Words per anchor when the whole quote cannot be found in one piece. Short
// enough to survive a stray character, long enough not to match by accident.
const ANCHOR_WORDS = 6
const MIN_ANCHOR_CHARS = 18
// Anchors closer than this are one highlight; the gap is the text between them
// that failed to match, and shading it keeps the clause visually whole.
const MERGE_GAP = 80

function mergeRanges(ranges) {
  if (!ranges.length) return []
  const sorted = [...ranges].sort((a, b) => a.start - b.start)
  const out = [sorted[0]]
  for (const r of sorted.slice(1)) {
    const last = out[out.length - 1]
    if (r.start - last.end <= MERGE_GAP) last.end = Math.max(last.end, r.end)
    else out.push({ ...r })
  }
  return out
}

// Every part of the quote that can be located on this page.
//
// This used to return a single range and give up entirely if the clause could
// not be matched in one piece — so one mismatched character anywhere in a
// clause meant no highlight at all for it. Matching a sequence of short runs
// instead degrades gracefully: the parts that are found still get shaded.
export function findRanges(haystack, quote) {
  const needle = normalize(quote)
  if (needle.length < 8) return []
  const whole = haystack.indexOf(needle)
  if (whole >= 0) return [{ start: whole, end: whole + needle.length }]

  const words = needle.split(' ').filter(Boolean)
  const hits = []
  let from = 0
  for (let i = 0; i < words.length; i += ANCHOR_WORDS) {
    const run = words.slice(i, i + ANCHOR_WORDS).join(' ')
    if (run.length < MIN_ANCHOR_CHARS) continue
    // Anchors are searched in order, so a repeated phrase cannot drag the
    // highlight backwards into an earlier part of the page.
    const at = haystack.indexOf(run, from)
    if (at < 0) continue
    hits.push({ start: at, end: at + run.length })
    from = at + run.length
  }
  return mergeRanges(hits)
}

// Turn a character range into one rectangle per text item it covers. Splitting
// per item is what keeps a highlight that wraps across lines or columns from
// being drawn as one box swallowing everything between them.
export function rangeToRects(range, index, items, viewport) {
  const touched = new Map()
  for (let i = range.start; i < range.end && i < index.map.length; i++) {
    const { itemIndex } = index.map[i]
    const span = touched.get(itemIndex) || { first: i, last: i }
    span.last = i
    touched.set(itemIndex, span)
  }
  const rects = []
  for (const [itemIndex, span] of touched) {
    const item = items[itemIndex]
    if (!item || !item.width) continue
    const [, , , , x, y] = pdfjs.Util.transform(viewport.transform, item.transform)
    const w = item.width * viewport.scale
    const h = (item.height || 10) * viewport.scale
    // Trim the box to the covered slice of the item, so a highlight starting
    // mid-sentence does not shade the words before it.
    const len = (item.str || '').length || 1
    const from = index.map[span.first].offset / len
    const to = Math.min((index.map[span.last].offset + 1) / len, 1)
    rects.push({ left: x + w * from, top: y - h, width: Math.max(w * (to - from), 2), height: h * 1.15 })
  }
  return rects
}

function Page({ pdf, pageNumber, quotes, width, onHover, activeId, onPageMatched }) {
  const canvasRef = useRef(null)
  const [boxes, setBoxes] = useState([])
  const [size, setSize] = useState({ width: 0, height: 0 })

  useEffect(() => {
    let cancelled = false
    let task = null
    ;(async () => {
      const page = await pdf.getPage(pageNumber)
      if (cancelled) return
      const base = page.getViewport({ scale: 1 })
      const scale = width / base.width
      const viewport = page.getViewport({ scale })
      const canvas = canvasRef.current
      if (!canvas) return
      // Render at device resolution, lay out at CSS resolution, so the page is
      // sharp on a retina screen without the overlay coordinates shifting.
      const ratio = window.devicePixelRatio || 1
      canvas.width = Math.floor(viewport.width * ratio)
      canvas.height = Math.floor(viewport.height * ratio)
      setSize({ width: viewport.width, height: viewport.height })
      task = page.render({
        canvasContext: canvas.getContext('2d'),
        viewport,
        transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
      })
      try { await task.promise } catch { return }
      if (cancelled) return

      const content = await page.getTextContent()
      if (cancelled) return
      const index = pageIndex(content.items)
      const found = []
      const placed = new Set()
      for (const q of quotes) {
        for (const range of findRanges(index.text, q.quote)) {
          placed.add(q.id)
          for (const r of rangeToRects(range, index, content.items, viewport)) {
            found.push({ ...r, risk: q })
          }
        }
      }
      setBoxes(found)
      // Reported upward so the page can say how many risks it could place, and
      // whether the PDF carries a text layer at all — a scan carries none, and
      // no amount of matching will shade it.
      onPageMatched?.({ page: pageNumber, placed, hasText: index.text.length > 0 })
    })()
    return () => { cancelled = true; if (task) task.cancel() }
  }, [pdf, pageNumber, quotes, width, onPageMatched])

  return (
    <div className="pdf-page" style={{ width: size.width || width, height: size.height || undefined }}>
      <canvas ref={canvasRef} style={{ width: size.width || width, height: size.height || 'auto' }} />
      {boxes.map((b, i) => (
        <div key={i}
          className={`pdf-risk-box${activeId === b.risk.id ? ' active' : ''}`}
          style={{ left: b.left, top: b.top, width: b.width, height: b.height }}
          onMouseEnter={(e) => onHover({ risk: b.risk, x: e.clientX, y: e.clientY })}
          onMouseMove={(e) => onHover({ risk: b.risk, x: e.clientX, y: e.clientY })}
          onMouseLeave={() => onHover(null)} />
      ))}
    </div>
  )
}

// The original PDF, rendered by us so the risk findings can be drawn onto it.
//
// The extracted-text view already highlights every located risk, but that is a
// transcription — people want to see the flag on the page they will actually be
// signing. `quotes` are {id, quote, clause_type, reasons}.
//
// `onUnavailable` fires when this renderer cannot run at all. Shading is the
// enhancement; seeing the contract is the point, so the caller falls back to
// the browser's own viewer rather than leaving the reader with an error and no
// document.
export default function PdfRiskOverlay({ url, quotes, activeId, onUnavailable }) {
  const [pdf, setPdf] = useState(null)
  const [error, setError] = useState(null)
  const [width, setWidth] = useState(760)
  const [tip, setTip] = useState(null)
  // Which risks were actually placed, and whether any page had a text layer.
  // Silence about this was the whole problem: a scanned contract renders
  // perfectly and shades nothing, and there was no way to tell that from the
  // feature being broken.
  const [coverage, setCoverage] = useState({ placed: new Set(), textPages: 0, pages: 0 })
  const wrapRef = useRef(null)

  const onPageMatched = useCallback(({ placed, hasText }) => {
    setCoverage((prev) => {
      const merged = new Set(prev.placed)
      placed.forEach((id) => merged.add(id))
      return {
        placed: merged,
        textPages: prev.textPages + (hasText ? 1 : 0),
        pages: prev.pages + 1,
      }
    })
  }, [])

  useEffect(() => { setCoverage({ placed: new Set(), textPages: 0, pages: 0 }) }, [url, quotes])

  useEffect(() => {
    let cancelled = false
    let doc = null
    setError(null); setPdf(null)
    const fail = (e) => {
      if (cancelled) return
      const message = e?.message || String(e) || 'Could not read this PDF'
      setError(message)
      onUnavailable?.(message)
    }
    let task
    try {
      ensureWorker()
      task = pdfjs.getDocument({ url })
    } catch (e) {
      // Worker construction and document setup both throw synchronously when
      // the worker script cannot be loaded at all.
      fail(e)
      return undefined
    }
    task.promise.then((d) => {
      doc = d
      if (cancelled) d.destroy()
      else setPdf(d)
    }).catch(fail)
    return () => { cancelled = true; if (doc) doc.destroy(); task.destroy?.() }
  }, [url, onUnavailable])

  // Fit the page to the pane, and keep fitting it as the pane changes size.
  useEffect(() => {
    const el = wrapRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([entry]) => {
      const w = Math.floor(entry.contentRect.width)
      if (w > 200) setWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const pages = useMemo(() => (pdf ? Array.from({ length: pdf.numPages }, (_, i) => i + 1) : []), [pdf])

  // Only meaningful once every page has reported.
  const scanned = coverage.pages > 0 && coverage.pages === pages.length && coverage.textPages === 0
  const unplaced = coverage.pages === pages.length && pages.length > 0
    ? quotes.filter((q) => !coverage.placed.has(q.id))
    : []

  return (
    <div ref={wrapRef} className="pdf-risk-wrap">
      {error && <p className="hint">Falling back to the browser viewer — {error}</p>}
      {!pdf && !error && <p className="hint">Rendering document…</p>}
      {scanned && quotes.length > 0 && (
        <p className="hint" style={{ margin: 0 }}>
          This PDF has no text layer — it is a scan, so there is nothing on the page to shade.
          The flags are listed below and shown in place under “Extracted text”, which uses the
          text read by OCR.
        </p>
      )}
      {!scanned && unplaced.length > 0 && (
        <p className="hint" style={{ margin: 0 }}>
          {unplaced.length} of {quotes.length} flagged clause{quotes.length > 1 ? 's' : ''} could not
          be located on the page ({unplaced.map((q) => q.clause_type).join(', ')}) — the wording in
          the file differs too much from the extracted text. They are listed below.
        </p>
      )}
      {pages.map((n) => (
        <Page key={n} pdf={pdf} pageNumber={n} quotes={quotes} width={width}
          activeId={activeId} onHover={setTip} onPageMatched={onPageMatched} />
      ))}
      {tip && (
        <div className="risk-tip" style={{ left: Math.min(tip.x + 14, window.innerWidth - 320), top: tip.y + 16 }}>
          <strong>⚠ Not in the company's favour</strong>
          <div className="hint" style={{ color: '#ffd7cf', marginTop: 2 }}>{tip.risk.clause_type}</div>
          <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>
            {(tip.risk.reasons || []).map((r, i) => <li key={i}>{r}</li>)}
          </ul>
        </div>
      )}
    </div>
  )
}
