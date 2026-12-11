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

/** Use the editor schema for both formats. The template keeps clipboard HTML inert. */
export function handleNotePaste(view: EditorView, event: ClipboardEvent, sourceLabel: string, plainSlice: Slice | null): boolean {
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
  if (html && !header) return false
  const htmlBody = header ? html.slice(header.length) : html
  const fragment = htmlBody.match(/<!--StartFragment-->([\s\S]*?)<!--EndFragment-->/i)?.[1]

  const template = document.createElement('template')
  template.innerHTML = fragment ?? (htmlBody || renderedMarkdown || '')
  const sourceUrl = safeHttpUrl(header?.match(/^SourceURL:[ \t]*([^\r\n]+)/im)?.[1])
  const links = template.content.querySelectorAll('a[href]')
  const excerpt = template.content.textContent.trim()
  const standaloneLink = safeHttpUrl(excerpt) || (links.length === 1 && links[0].textContent.trim() === excerpt)
  const source = excerpt && !standaloneLink ? sourceUrl : null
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
  const parser = DOMParser.fromSchema(view.state.schema)
  const content = parser.parse(template.content).content
  if (!content.size) return false
  view.dispatch(view.state.tr.replaceSelection(!source && content.childCount === 1 && content.firstChild?.type.name === 'paragraph'
    ? Slice.maxOpen(content) : new Slice(content, 0, 0)).scrollIntoView()
    .setMeta('paste', true).setMeta('uiEvent', 'paste'))
  return true
}
