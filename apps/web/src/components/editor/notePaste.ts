import { cutText } from '@rainver/reader-document'
import MarkdownIt from 'markdown-it'
import { DOMParser, Slice } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { safeHttpUrl } from '../../lib/safeHttpUrl'

const markdown = new MarkdownIt({ html: false })
function renderMarkdown(text: string, explicit: boolean): string | null {
  const env = {}
  const tokens = markdown.parse(text, env)
  const structured = tokens.some(token => token.type === 'inline'
    ? token.children?.some(child => !['text', 'softbreak'].includes(child.type))
    : !['paragraph_open', 'paragraph_close'].includes(token.type))
  return explicit || structured ? markdown.renderer.render(tokens, markdown.options, env) : null
}

function markMarkdownTasks(fragment: DocumentFragment) {
  for (const list of fragment.querySelectorAll('ul')) {
    const items = Array.from(list.children)
    const checkboxes = items.map(item => {
      const start = item.firstElementChild?.tagName === 'P' ? item.firstElementChild.firstChild : item.firstChild
      const match = start?.nodeType === Node.TEXT_NODE ? /^\[([ xX])\]\s+/.exec(start.textContent ?? '') : null
      return match && start ? { start, match } : null
    })
    // A mixed list keeps its original Markdown text, with no conversion of
    // ordinary bullet items into to-dos.
    if (!items.length || checkboxes.some(value => !value)) continue
    list.dataset.type = 'taskList'
    items.forEach((item, i) => {
      const { start, match } = checkboxes[i]!
      start.textContent = (start.textContent ?? '').slice(match[0].length)
      item.setAttribute('data-type', 'taskItem')
      item.setAttribute('data-checked', String(match[1].toLowerCase() === 'x'))
    })
  }
}

// Clipboard HTML is inert while it is normalized for the Notes schema.
function normalizeNoteClipboard(fragment: DocumentFragment, onLongFormula: () => void) {
  for (const link of fragment.querySelectorAll('a')) {
    const href = link.getAttribute('href')?.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim()
    if (href) link.setAttribute('href', href)
    else link.removeAttribute('href')
    for (const [name, limit] of [['class', 256], ['title', 1024], ['target', 64], ['rel', 256]] as const) {
      const value = link.getAttribute(name)
      if (value && value.length > limit) link.setAttribute(name, cutText(value, limit))
    }
  }
  for (const cell of fragment.querySelectorAll('td,th')) {
    for (const attr of ['rowspan', 'colspan']) {
      const raw = Number(cell.getAttribute(attr))
      cell.setAttribute(attr, String(Number.isFinite(raw) ? Math.max(1, Math.min(100, Math.floor(raw))) : 1))
    }
    const widths = cell.getAttribute('colwidth')?.split(',').map(Number)
    if (widths?.length === Number(cell.getAttribute('colspan')) &&
        widths.every(width => Number.isInteger(width) && width > 0 && width <= 16000)) continue
    cell.removeAttribute('colwidth')
  }
  for (const col of fragment.querySelectorAll('col[width]')) {
    const width = Number(col.getAttribute('width'))
    if (!Number.isInteger(width) || width <= 0 || width > 16000) col.removeAttribute('width')
  }
  let longFormula = false
  for (const formula of fragment.querySelectorAll('div[data-type="block-math"], span[data-type="inline-math"]')) {
    const latex = formula.getAttribute('data-latex')
    if (latex !== null && latex.length <= 4000) continue
    const block = formula.tagName === 'DIV'
    const delimiters = block ? '$$' : '$'
    const text = latex === null ? formula.textContent : delimiters + latex + delimiters
    const replacement = document.createElement(block ? 'p' : 'span')
    replacement.textContent = text
    formula.replaceWith(replacement)
    longFormula ||= latex !== null
  }
  if (longFormula) onLongFormula()
}

export function normalizeNoteClipboardHtml(html: string, onLongFormula: () => void): string {
  const template = document.createElement('template')
  template.innerHTML = html
  normalizeNoteClipboard(template.content, onLongFormula)
  return template.innerHTML
}

/** Use the editor schema for both formats. The template keeps clipboard HTML inert. */
export function handleNotePaste(view: EditorView, event: ClipboardEvent, sourceLabel: string, plainSlice: Slice | null, tableOnly: boolean, onLongFormula: () => void): boolean {
  const clipboard = event.clipboardData
  if (!clipboard || view.composing || view.state.selection.$from.parent.type.spec.code) return false
  if (plainSlice) {
    if (!plainSlice.size) return false
    // Keep the native plain-text slice and skip Tiptap's Markdown paste rules.
    view.dispatch(view.state.tr.replaceSelection(plainSlice).scrollIntoView()
      .setMeta('paste', true).setMeta('preventAutolink', true))
    return true
  }
  const html = clipboard.getData('text/html')
  const text = clipboard.getData('text/plain')
  const explicitMarkdown = clipboard.getData('text/markdown')
  const renderedMarkdown = html ? null : renderMarkdown(explicitMarkdown || text, Boolean(explicitMarkdown))
  if (!html && !renderedMarkdown) return false

  // The CF_HTML envelope identifies the copied page. URI lists identify
  // clipboard items, and citations or meta tags can describe somebody else's page.
  const header = html.match(/^Version:[ \t]*\d+\.\d+\r?\n[^<]*/i)?.[0]
  if (html && !header && !tableOnly) return false
  const htmlBody = header ? html.slice(header.length) : html
  const fragment = htmlBody.match(/<!--StartFragment-->([\s\S]*?)<!--EndFragment-->/i)?.[1]

  const template = document.createElement('template')
  template.innerHTML = fragment ?? (htmlBody || renderedMarkdown || '')
  if (tableOnly) {
    const tables = Array.from(template.content.querySelectorAll('table')).filter(table => !table.parentElement?.closest('table'))
    if (!tables.length) return false
    template.content.replaceChildren(...tables)
  }
  if (renderedMarkdown) markMarkdownTasks(template.content)
  const sourceUrl = safeHttpUrl(header?.match(/^SourceURL:[ \t]*([^\r\n]+)/im)?.[1])
  const links = template.content.querySelectorAll('a[href]')
  const excerpt = template.content.textContent.trim()
  const standaloneLink = safeHttpUrl(excerpt) || (links.length === 1 && links[0].textContent.trim() === excerpt)
  const source = !tableOnly && excerpt && !standaloneLink ? sourceUrl : null
  if (source) {
    const footer = document.createElement('p')
    const link = document.createElement('a')
    link.href = source
    link.textContent = source
    footer.append(sourceLabel + ' ', link)
    template.content.append(footer)
  }

  // Clipboard content enters through the existing schema. Unsupported headings
  // and images retain readable text without adding nodes to the Notes format.
  for (const heading of template.content.querySelectorAll('h4,h5,h6')) {
    const replacement = document.createElement('h3')
    replacement.append(...heading.childNodes)
    heading.replaceWith(replacement)
  }
  for (const image of template.content.querySelectorAll('img')) {
    image.replaceWith(document.createTextNode(image.alt))
  }
  normalizeNoteClipboard(template.content, onLongFormula)
  const parser = DOMParser.fromSchema(view.state.schema)
  const content = parser.parse(template.content).content
  if (!content.size) return false
  view.dispatch(view.state.tr.replaceSelection(!source && content.childCount === 1 && content.firstChild?.type.name === 'paragraph'
    ? Slice.maxOpen(content) : new Slice(content, 0, 0)).scrollIntoView()
    .setMeta('paste', true).setMeta('uiEvent', 'paste'))
  return true
}
