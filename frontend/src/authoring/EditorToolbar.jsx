import { useCallback } from 'react'
import { promptDialog } from '../confirm'
import { useT } from '../i18n'

// The full formatting bar for the contract editor.
//
// It lived inline in the workspace as five buttons — bold, italic, one heading
// level and two list types — which is not enough to write contract paper:
// schedules need centred headings, rate tables need sized text, defined terms
// need emphasis, and an author who cannot do those in the editor does them in
// Word instead and pastes the result back.
//
// Every command here comes from an extension registered on the editor, so a
// button is never shown for something the document cannot represent. Buttons use
// onMouseDown + preventDefault rather than onClick: clicking would move focus
// out of the editor first and collapse the selection being formatted.

// A typeface has a name, not a translation — "Garamond" is Garamond in every
// language, and a reader who saw it rendered otherwise could not match it to
// the font their word processor offers. The three that describe a *kind* of
// typeface rather than name one do have a key.
const FONTS = [
  ['fmt.fontDefault', ''],
  ['fmt.fontSerif', '"Times New Roman", Times, serif'],
  ['fmt.fontSans', 'Arial, Helvetica, sans-serif'],
  [null, 'Garamond, Georgia, serif', 'Garamond'],
  [null, 'Calibri, Candara, sans-serif', 'Calibri'],
  ['fmt.fontMono', '"Courier New", monospace'],
]

const SIZES = ['', '9pt', '10pt', '11pt', '12pt', '14pt', '16pt', '18pt', '24pt']

// 1.15 and 1.5 are the numbers themselves; only the two named spacings move.
const LINE_HEIGHTS = [
  ['fmt.single', ''],
  [null, '1.15', '1.15'],
  [null, '1.5', '1.5'],
  ['fmt.double', '2'],
]

// Enough colours to mark up a draft without turning it into a palette. The
// first is "no colour", which removes the mark rather than painting black over
// it — those are different in the exported .docx.
const COLORS = [
  ['fmt.colourDefault', ''],
  ['fmt.colourRed', '#b3261e'],
  ['fmt.colourAmber', '#8a6100'],
  ['fmt.colourGreen', '#1b6b3a'],
  ['fmt.colourBlue', '#12539d'],
  ['fmt.colourGrey', '#5a6472'],
]

const HIGHLIGHTS = [
  ['fmt.colourYellow', '#fff2a8'],
  ['fmt.colourGreen', '#c8f0d2'],
  ['fmt.colourBlue', '#cfe4ff'],
  ['fmt.colourPink', '#ffd4e5'],
]

function Btn({ active, title, onRun, children, className = 'secondary', disabled }) {
  return (
    <button type="button" className={`${className}${active ? ' active' : ''}`} title={title}
      disabled={disabled}
      onMouseDown={(e) => { e.preventDefault(); onRun() }}>
      {children}
    </button>
  )
}

export default function EditorToolbar({ editor, showTables = true }) {
  const t = useT()
  // `key ? t(key) : literal` throughout: an entry with no key is a proper
  // noun or a bare number, which is the same in every language.
  const name = ([key, , literal]) => (key ? t(key) : literal)
  const setLink = useCallback(async () => {
    const previous = editor.getAttributes('link')?.href || ''
    const href = await promptDialog(t('fmt.linkAddress'), { default: previous })
    if (href === null) return
    const chain = editor.chain().focus().extendMarkRange('link')
    if (!href.trim()) chain.unsetLink().run()
    else chain.setLink({ href: href.trim() }).run()
  }, [editor, t])

  if (!editor) return null
  const run = (fn) => () => fn(editor.chain().focus()).run()
  const heading = [1, 2, 3, 4, 5, 6].find((l) => editor.isActive('heading', { level: l })) || ''
  const currentFont = editor.getAttributes('textStyle')?.fontFamily || ''
  const currentSize = editor.getAttributes('textStyle')?.fontSize || ''
  const currentColor = editor.getAttributes('textStyle')?.color || ''
  const currentLineHeight = editor.getAttributes('textStyle')?.lineHeight || ''

  return (
    <span className="fmt-bar">
      <select aria-label={t('fmt.paragraphStyle')} value={heading} title={t('fmt.paragraphStyle')} style={{ width: 92 }}
        onChange={(e) => {
          const v = e.target.value
          if (!v) editor.chain().focus().setParagraph().run()
          else editor.chain().focus().toggleHeading({ level: Number(v) }).run()
        }}>
        <option value="">{t('fmt.body')}</option>
        {[1, 2, 3, 4, 5, 6].map((l) => (
          <option key={l} value={l}>{t('fmt.heading', { level: l })}</option>
        ))}
      </select>

      <select aria-label={t('fmt.font')} value={currentFont} title={t('fmt.font')} style={{ width: 110 }}
        onChange={(e) => {
          const v = e.target.value
          if (!v) editor.chain().focus().unsetFontFamily().run()
          else editor.chain().focus().setFontFamily(v).run()
        }}>
        {FONTS.map((font) => <option key={font[1]} value={font[1]}>{name(font)}</option>)}
      </select>

      <select aria-label={t('fmt.fontSize')} value={currentSize} title={t('fmt.fontSize')} style={{ width: 72 }}
        onChange={(e) => {
          const v = e.target.value
          if (!v) editor.chain().focus().unsetFontSize().run()
          else editor.chain().focus().setFontSize(v).run()
        }}>
        <option value="">{t('fmt.size')}</option>
        {SIZES.filter(Boolean).map((s) => <option key={s} value={s}>{s}</option>)}
      </select>

      <span className="fmt-sep" />

      <Btn active={editor.isActive('bold')} title={t('fmt.bold')}
        onRun={run((c) => c.toggleBold())}><b>B</b></Btn>
      <Btn active={editor.isActive('italic')} title={t('fmt.italic')}
        onRun={run((c) => c.toggleItalic())}><i>I</i></Btn>
      <Btn active={editor.isActive('underline')} title={t('fmt.underline')}
        onRun={run((c) => c.toggleUnderline())}><u>U</u></Btn>
      <Btn active={editor.isActive('strike')} title={t('fmt.strike')}
        onRun={run((c) => c.toggleStrike())}><s>S</s></Btn>
      <Btn active={editor.isActive('superscript')} title={t('fmt.superscript')}
        onRun={run((c) => c.toggleSuperscript())}>x²</Btn>
      <Btn active={editor.isActive('subscript')} title={t('fmt.subscript')}
        onRun={run((c) => c.toggleSubscript())}>x₂</Btn>
      <Btn active={editor.isActive('code')} title={t('fmt.inlineCode')}
        onRun={run((c) => c.toggleCode())}>{'</>'}</Btn>

      <select aria-label={t('fmt.textColour')} value={currentColor} title={t('fmt.textColour')} style={{ width: 92 }}
        onChange={(e) => {
          const v = e.target.value
          if (!v) editor.chain().focus().unsetColor().run()
          else editor.chain().focus().setColor(v).run()
        }}>
        {COLORS.map((colour) => (
          <option key={colour[1]} value={colour[1]}>{name(colour)}</option>
        ))}
      </select>
      <span className="fmt-swatches" title={t('fmt.highlight')}>
        {HIGHLIGHTS.map((entry) => (
          <button key={entry[1]} type="button" className="fmt-swatch"
            title={t('fmt.highlightWith', { colour: name(entry).toLowerCase() })}
            style={{ background: entry[1] }}
            onMouseDown={(e) => { e.preventDefault(); editor.chain().focus().toggleHighlight({ color: entry[1] }).run() }} />
        ))}
        <Btn title={t('fmt.removeHighlight')} onRun={run((c) => c.unsetHighlight())}>⌫</Btn>
      </span>

      <span className="fmt-sep" />

      <Btn active={editor.isActive({ textAlign: 'left' })} title={t('fmt.alignLeft')}
        onRun={run((c) => c.setTextAlign('left'))}>⯇</Btn>
      <Btn active={editor.isActive({ textAlign: 'center' })} title={t('fmt.alignCentre')}
        onRun={run((c) => c.setTextAlign('center'))}>≡</Btn>
      <Btn active={editor.isActive({ textAlign: 'right' })} title={t('fmt.alignRight')}
        onRun={run((c) => c.setTextAlign('right'))}>⯈</Btn>
      <Btn active={editor.isActive({ textAlign: 'justify' })} title={t('fmt.justify')}
        onRun={run((c) => c.setTextAlign('justify'))}>▤</Btn>
      <select aria-label={t('fmt.lineSpacing')} value={currentLineHeight} title={t('fmt.lineSpacing')} style={{ width: 86 }}
        onChange={(e) => {
          const v = e.target.value
          if (!v) editor.chain().focus().unsetLineHeight().run()
          else editor.chain().focus().setLineHeight(v).run()
        }}>
        {LINE_HEIGHTS.map((entry) => (
          <option key={entry[1]} value={entry[1]}>{name(entry)}</option>
        ))}
      </select>

      <span className="fmt-sep" />

      <Btn active={editor.isActive('bulletList')} title={t('fmt.bulletList')}
        onRun={run((c) => c.toggleBulletList())}>• {t('fmt.list')}</Btn>
      <Btn active={editor.isActive('orderedList')} title={t('fmt.orderedList')}
        onRun={run((c) => c.toggleOrderedList())}>1. {t('fmt.list')}</Btn>
      {/* Indent/outdent on a list item is a lift/sink in ProseMirror terms; the
          buttons are disabled outside a list so they cannot silently do nothing. */}
      <Btn title={t('fmt.indent')} disabled={!editor.can().sinkListItem('listItem')}
        onRun={run((c) => c.sinkListItem('listItem'))}>⇥</Btn>
      <Btn title={t('fmt.outdent')} disabled={!editor.can().liftListItem('listItem')}
        onRun={run((c) => c.liftListItem('listItem'))}>⇤</Btn>
      <Btn active={editor.isActive('blockquote')} title={t('fmt.blockquote')}
        onRun={run((c) => c.toggleBlockquote())}>❝</Btn>
      <Btn active={editor.isActive('codeBlock')} title={t('fmt.codeBlock')}
        onRun={run((c) => c.toggleCodeBlock())}>{'{ }'}</Btn>
      <Btn title={t('fmt.horizontalRule')} onRun={run((c) => c.setHorizontalRule())}>―</Btn>
      <Btn active={editor.isActive('link')} title={t('fmt.link')} onRun={setLink}>🔗</Btn>

      {showTables && (
        <>
          <span className="fmt-sep" />
          <Btn title={t('fmt.insertTable')}
            onRun={run((c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true }))}>▦ {t('fmt.table')}</Btn>
          {editor.isActive('table') && (
            <>
              <Btn title={t('fmt.addColumn')} onRun={run((c) => c.addColumnAfter())}>+{t('fmt.col')}</Btn>
              <Btn title={t('fmt.addRow')} onRun={run((c) => c.addRowAfter())}>+{t('fmt.row')}</Btn>
              <Btn title={t('fmt.deleteColumn')} onRun={run((c) => c.deleteColumn())}>−{t('fmt.col')}</Btn>
              <Btn title={t('fmt.deleteRow')} onRun={run((c) => c.deleteRow())}>−{t('fmt.row')}</Btn>
              <Btn title={t('fmt.mergeCells')} onRun={run((c) => c.mergeCells())}>{t('fmt.merge')}</Btn>
              <Btn title={t('fmt.splitCell')} onRun={run((c) => c.splitCell())}>{t('fmt.split')}</Btn>
              <Btn title={t('fmt.toggleHeaderRow')} onRun={run((c) => c.toggleHeaderRow())}>{t('fmt.header')}</Btn>
              <Btn className="danger" title={t('fmt.deleteTable')} onRun={run((c) => c.deleteTable())}>{t('fmt.deleteTable')}</Btn>
            </>
          )}
        </>
      )}

      <span className="fmt-sep" />

      {/* Undo/redo live in the page toolbar above, labelled — not repeated here. */}
      <Btn title={t('fmt.clearFormatting')} onRun={run((c) => c.unsetAllMarks().clearNodes())}>✕ {t('fmt.format')}</Btn>
    </span>
  )
}
