import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ChevronRight } from 'lucide-react'
import { InputRule, Node, wrappingInputRule, type Extensions } from '@tiptap/core'
import { Fragment, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import { parseIsoDate } from '../ui/date-picker'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { Details, DetailsContent, DetailsSummary } from '@tiptap/extension-details'
import { InlineMath, BlockMath } from '@tiptap/extension-mathematics'
import { NoteAttachment, NoteImage } from './NoteMedia'
import { formatDate } from '../../i18n/format'
import i18n from '../../i18n'
import { safeHttpUrl } from '../../lib/safeHttpUrl'
import { NoteTaskLink } from './NoteTaskLink'
import 'katex/dist/katex.min.css'

export const calloutTones = ['info', 'success', 'warning', 'danger'] as const
const tone = (value: unknown) => calloutTones.find(option => option === value) ?? 'info'
const symbols = { info: 'ⓘ', success: '✓', warning: '⚠', danger: '!' }

const Callout = Node.create({
  name: 'noteCallout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes() {
    return { tone: { default: 'info', rendered: false, parseHTML: el => tone(el.dataset.noteCallout) } }
  },
  parseHTML() {
    return [{ tag: 'aside[data-note-callout]', contentElement: '.note-callout-content' }]
  },
  renderHTML({ node }) {
    const style = tone(node.attrs.tone)
    return ['aside', { 'data-note-callout': style },
      ['span', { contenteditable: 'false', 'aria-hidden': 'true' }, symbols[style]],
      ['div', { class: 'note-callout-content' }, 0]]
  },
})

const NoteDate = Node.create({
  name: 'noteDate',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes() {
    return { date: { default: '', rendered: false, parseHTML: el => el.getAttribute('datetime') } }
  },
  parseHTML() { return [{ tag: 'time[data-note-date]', getAttrs: el => parseIsoDate(el.getAttribute('datetime') ?? '') ? null : false }] },
  renderHTML({ node }) {
    const value = String(node.attrs.date)
    return ['time', { 'data-note-date': '', datetime: value }, value]
  },
  renderText({ node }) { return String(node.attrs.date) },
  addInputRules() {
    return [new InputRule({
      find: /@(\d{4}-\d{2}-\d{2}) $/,
      handler: ({ state, range, match }) => {
        if (!parseIsoDate(match[1])) return null
        state.tr.replaceWith(range.from, range.to, this.type.create({ date: match[1] }))
      },
    })]
  },
})

const Bookmark = Node.create({
  name: 'noteBookmark',
  group: 'block',
  atom: true,
  addAttributes() {
    return {
      href: { default: '', rendered: false, parseHTML: el => safeHttpUrl(el.getAttribute('href') ?? el.querySelector('a')?.getAttribute('href')) ?? '' },
      title: { default: null, rendered: false, parseHTML: el => el.querySelector('strong')?.textContent ?? null },
      description: { default: null, rendered: false, parseHTML: el => el.querySelector('small')?.textContent ?? null },
    }
  },
  parseHTML() { return [{ tag: 'div[data-note-bookmark]' }, { tag: 'a[data-note-bookmark-link]', priority: 60 }] },
  renderHTML({ node }) {
    const url = safeHttpUrl(node.attrs.href)
    const label = String(node.attrs.title || node.attrs.href)
    const link = url ? { href: url, rel: 'noopener noreferrer', target: '_blank' } : {}
    if (!node.attrs.title && !node.attrs.description) {
      return url ? ['a', { ...link, 'data-note-bookmark-link': '' }, label] : ['span', label]
    }
    return ['div', { 'data-note-bookmark': '' },
      [url ? 'a' : 'span', link, ['strong', label]],
      ...(node.attrs.description ? [['small', String(node.attrs.description)]] : [])]
  },
  renderText({ node }) {
    return [node.attrs.title, node.attrs.description, node.attrs.href].filter(Boolean).join(' — ')
  },
})

const Task = TaskItem.extend({
  addInputRules() {
    const typed = /^\s*(?:- )?\[([ xX]?)\] $/
    const task = wrappingInputRule({ find: typed, type: this.type, getAttributes: match => ({ checked: match[1].toLowerCase() === 'x' }) })
    return [new InputRule({
      find: typed,
      handler: props => {
        const { state, range, match } = props
        const at = state.doc.resolve(range.from)
        if (at.depth < 3 || at.node(-1).type.name !== 'listItem' || at.node(-2).type.name !== 'bulletList') {
          return task.handler(props)
        }
        const list = at.node(-2)
        const index = at.index(-2)
        const item = at.node(-1)
        const before = Fragment.fromArray(list.children.slice(0, index))
        const after = Fragment.fromArray(list.children.slice(index + 1))
        const todo = this.type.create({ checked: match[1].toLowerCase() === 'x', blockId: item.attrs.blockId },
          Fragment.fromArray([state.schema.nodes.paragraph.create(), ...item.children.slice(1)]))
        const middle = state.schema.nodes.taskList.create(null, todo)
        const replacement = Fragment.fromArray([
          ...(before.size ? [list.copy(before)] : []), middle, ...(after.size ? [list.type.create(null, after)] : []),
        ])
        if (!at.node(-3).canReplace(at.index(-3), at.indexAfter(-3), replacement)) return null
        const start = at.before(-2)
        const tr = state.tr.replaceWith(start, at.after(-2), replacement)
        tr.setSelection(TextSelection.create(tr.doc, start + (before.size ? before.size + 2 : 0) + 3))
      },
    })]
  },
  addAttributes() {
    return {
      ...this.parent?.(),
      dueOn: {
        default: null,
        parseHTML: el => el.dataset.dueOn ?? null,
        renderHTML: attrs => attrs.dueOn ? { 'data-due-on': attrs.dueOn, 'data-due-label': formatDate(attrs.dueOn, { timeZone: 'UTC' }) } : {},
      },
    }
  },
}).configure({
  nested: true, HTMLAttributes: { 'data-type': 'taskItem' },
  a11y: { checkboxLabel: node => node.firstChild?.textContent || i18n.t('knowledge_ui.note_input.todo') },
})

const disclosureIcon = renderToStaticMarkup(createElement(ChevronRight, { 'aria-hidden': true, size: 16 }))

// The upstream Details view replaces all attributes on toggle. Keep the
// Note address and any future attributes by changing only the open flag.
const NoteDetails = Details.extend({
  addNodeView() {
    return ({ editor, node, getPos }) => {
      const dom = document.createElement('div')
      dom.dataset.type = 'details'
      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.contentEditable = 'false'
      toggle.innerHTML = disclosureIcon
      const contentDOM = document.createElement('div')
      dom.append(toggle, contentDOM)
      const updateOpen = (current: ProseMirrorNode, open: boolean) => {
        dom.classList.toggle('is-open', open)
        toggle.setAttribute('aria-expanded', String(open))
        this.options.renderToggleButton({ element: toggle, isOpen: open, node: current })
      }
      toggle.onclick = () => {
        const pos = getPos()
        const current = typeof pos === 'number' ? editor.state.doc.nodeAt(pos) : undefined
        if (editor.isEditable && typeof pos === 'number' && current?.type === this.type) {
          editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, 'open', !current.attrs.open))
        } else updateOpen(node, !dom.classList.contains('is-open'))
      }
      updateOpen(node, Boolean(node.attrs.open))
      return {
        dom, contentDOM,
        stopEvent: event => toggle.contains(event.target as globalThis.Node),
        ignoreMutation: mutation => mutation.type !== 'selection' && !contentDOM.contains(mutation.target),
        update(current) {
          if (current.type !== node.type) return false
          updateOpen(current, Boolean(current.attrs.open))
          return true
        },
      }
    }
  },
}).configure({ persist: true })

const NoteDetailsContent = DetailsContent.extend({
  addNodeView() {
    return () => {
      const dom = document.createElement('div')
      dom.dataset.type = 'detailsContent'
      return { dom, contentDOM: dom }
    }
  },
})

export function noteContentExtensions(options: { reader?: boolean; onFormulaClick?: (node: ProseMirrorNode, pos: number) => void } = {}): Extensions {
  const math = { onClick: options.onFormulaClick, katexOptions: { throwOnError: false, trust: false, maxExpand: 100, maxSize: 30 } }
  return [
    TaskList, Task, NoteTaskLink,
    ...(options.reader ? [] : [
      TableKit.configure({ table: { resizable: true, renderWrapper: true, cellMinWidth: 72 } }),
      NoteImage,
    ]),
    NoteDetails, NoteDetailsContent, DetailsSummary,
    BlockMath.extend({
      renderText: ({ node }) => '$$' + node.attrs.latex + '$$',
      addInputRules() {
        return [new InputRule({
          find: /^\$\$([^$\n]{1,4000})\$\$$/,
          handler: ({ state, range, match }) => {
            const at = state.doc.resolve(range.from)
            if (!at.depth || range.from !== at.start() || range.to !== at.end() ||
                !at.node(-1).canReplaceWith(at.index(-1), at.indexAfter(-1), this.type)) return null
            state.tr.replaceWith(at.before(), at.after(), this.type.create({ latex: match[1] }))
          },
        })]
      },
    }).configure(math),
    InlineMath.extend({
      renderText: ({ node }) => '$' + node.attrs.latex + '$',
      addInputRules() {
        return [new InputRule({
          find: /(?<![\\$])\$([^$\n]{1,4000})\$$/,
          handler: ({ state, range, match }) => {
            state.tr.replaceWith(range.from, range.to, this.type.create({ latex: match[1] }))
          },
        })]
      },
    }).configure(math),
    Callout, NoteDate, Bookmark, NoteAttachment,
  ]
}
