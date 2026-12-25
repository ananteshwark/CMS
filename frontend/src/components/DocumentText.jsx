import { useEffect, useState } from 'react'
import { api } from '../api'
import { useT } from '../i18n'

// What to show for a contract whose document the browser will not render — a
// Word file, most often: the text, which is what the extraction read, and the
// original as a download.
//
// Never an <iframe>. A Word file in one is an empty box, and because the frame
// is same-origin an unexpected type would execute in this origin.
//
// Shared by the validation screen and the contract page. It was written for
// the first and the second kept the empty box.
//
// `fileFailed` says the file itself could not be served. The text read at
// filing may still be in the register, and is then the only account of the
// contract anybody has. Callers key this by contract number.
export default function DocumentText({ srNo, fileFailed = false }) {
  const t = useT()
  const [doc, setDoc] = useState(null)

  // Fetched only when this is shown, because it runs to 200 KB.
  useEffect(() => {
    let live = true
    api.get(`/contracts/${srNo}/text`)
      .then((r) => { if (live) setDoc(r) })
      .catch(() => { if (live) setDoc({ text: '', readable: false }) })
    return () => { live = false }
  }, [srNo])

  return (
    <>
      <div className="toolbar" style={{ marginTop: 0 }}>
        <strong>{t('validate.textView')}</strong>
        <span className="spacer" />
        {/* Nothing to download when the file could not be served. */}
        {!fileFailed && (
          <button type="button" className="secondary" style={{ padding: '2px 8px' }}
            onClick={() => api.download(`/contracts/${srNo}/file`,
              doc?.filename || t('validate.documentFallbackName'))}>
            {t('validate.downloadOriginal')}
          </button>
        )}
      </div>
      {/* No banner for the missing file here: when text survived it, the line
          below already says so, and when it did not, the empty state does.
          Saying "nothing to show" above text that is being shown is the kind
          of contradiction a reader stops trusting. */}
      {!doc && <p className="hint">{t('validate.loadingText')}</p>}
      {doc && (doc.text || '').trim() ? (
        <>
          <p className="hint" style={{ marginTop: 0 }}>
            {t(fileFailed ? 'validate.textWithoutFile'
              : doc.source === 'live' ? 'validate.textReadNow' : 'validate.textAsFiled')}
          </p>
          {/* Scrollable and focusable: a box a keyboard user can see the top
              of and nothing else is not readable. */}
          <div className="doc-render" tabIndex={0} role="region"
            aria-label={t('validate.textViewLabel')}>{doc.text}</div>
        </>
      ) : doc && (
        <p className="hint">
          {doc.missing_on_disk
            ? t('validate.fileMissingOnDisk')
            : t(doc.readable ? 'validate.noTextYet' : 'validate.formatUnreadable',
                { ext: doc.extension || '' })}
        </p>
      )}
    </>
  )
}
