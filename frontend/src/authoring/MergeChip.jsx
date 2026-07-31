import { useEffect, useState } from 'react'
import { NodeViewWrapper } from '@tiptap/react'

// Renders one bound register value as an inline chip. Flashes when its value
// changes (two-way binding feedback); clicking focuses the field in the form.
export default function MergeChip({ node, editor }) {
  const { field, value, changed } = node.attrs
  const [hot, setHot] = useState(false)

  useEffect(() => {
    if (!changed) return
    setHot(true)
    const t = setTimeout(() => setHot(false), 1300)
    return () => clearTimeout(t)
  }, [changed])

  const onClick = () => {
    const cb = editor?.storage?.mergeField?.onFieldClick
    if (cb) cb(field)
  }

  const cls = ['merge-chip']
  if (hot) cls.push('hot')
  if (!value) cls.push('empty')

  return (
    <NodeViewWrapper as="span" className={cls.join(' ')} title={`{{${field}}} — click to edit in the form`} onClick={onClick}>
      {value || `[${field}]`}
    </NodeViewWrapper>
  )
}
