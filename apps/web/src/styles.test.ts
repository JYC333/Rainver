// @vitest-environment node
import { globSync, readFileSync } from 'node:fs'
import { cssLanguage } from '@codemirror/lang-css'
import { transformWithEsbuild } from 'vite'
import { describe, expect, it } from 'vitest'

/**
 * `:has()` that is asked of the whole page, or of any element at all, makes every keystroke anywhere match the
 * page's styles again. The component that owns the state writes it as an attribute instead (ShellFrame,
 * ConversationComposer); `:has()` stays for a named element looking at its own content.
 */
async function pageWideHas(css: string, file: string): Promise<string[]> {
  // Nesting is written out first, so each selector names what `&` stands for.
  const { code } = await transformWithEsbuild(css, file, { loader: 'css', supported: { nesting: false }, logLevel: 'silent' } as never)
  const found: string[] = []
  const text = (node: SyntaxNode) => code.slice(node.from, node.to)
  cssLanguage.parser.parse(code).iterate({ enter: ({ node }) => {
    if (node.name !== 'RuleSet') return
    const selectors = children(node).filter(child => child.name !== 'Block')
    // What the parser cannot read is not taken for harmless.
    if (selectors.some(selector => holds(selector, child => child.type.isError)) && selectors.some(selector => /:has\(/i.test(text(selector)))) {
      found.push(selectors.map(text).join(''))
    } else for (const selector of selectors) subjects(selector, text, compound => { found.push(text(compound)) })
  } })
  return found
}

type SyntaxNode = ReturnType<typeof cssLanguage.parser.parse>['topNode']

/** What one way of matching a compound says of its element. */
interface Subject { root: boolean; named: boolean; has: boolean }
const ANY: Subject = { root: false, named: false, has: false }
const both = (a: Subject, b: Subject): Subject => ({ root: a.root || b.root, named: a.named || b.named, has: a.has || b.has })
const pageWide = ({ root, named, has }: Subject) => has && (root || !named)

/**
 * The ways the element a selector ends in can match. `:is()` and `:where()` are the lists in them, one way each, and
 * say as much as if written out; `:not()` names nothing, but asks its `:has()` of the same element. Reports each
 * compound, here or on the way here, that asks `:has()` page-wide.
 */
function subjects(selector: SyntaxNode, text: (node: SyntaxNode) => string, report: (compound: SyntaxNode) => void, inside = false): Subject[] {
  if (/^(Descendant|Child|Sibling)Selector$/.test(selector.name)) {
    const parts = children(selector).filter(child => isSelector(child))
    return parts.map((part, index) => subjects(part, text, report, inside && index === parts.length - 1)).at(-1) ?? [ANY]
  }
  let ways = [ANY]
  const read = (node: SyntaxNode) => {
    const parts = children(node)
    for (const part of parts) if (part.name !== 'ArgList' && isSelector(part)) read(part)
    const name = (type: string) => text(parts.find(part => part.name === type) ?? node).toLowerCase()
    if (/^(Namespaced)?TagSelector$/.test(node.name)) ways = ways.map(way => both(way, { ...ANY, ...(/^(html|body)$/.test(name('TagName')) ? { root: true } : { named: true }) }))
    else if (/^(Class|Id|Attribute)Selector$/.test(node.name)) ways = ways.map(way => both(way, { ...ANY, named: true }))
    if (node.name !== 'PseudoClassSelector') return
    const pseudo = name('PseudoClassName'), list = parts.find(part => part.name === 'ArgList')
    if (pseudo === 'root') ways = ways.map(way => both(way, { ...ANY, root: true }))
    else if (pseudo === 'has') ways = ways.map(way => ({ ...way, has: true }))
    else if (list && /:has\(/i.test(text(list)) || list && /^(is|where)$/.test(pseudo)) {
      const inner = children(list).filter(isSelector).flatMap(each => subjects(each, text, report, true))
      ways = distinct(ways.flatMap(way => inner.map(each => both(way, pseudo === 'not' ? { ...each, named: false } : each))))
    }
  }
  read(selector)
  // One written inside a list is judged with what stands around it.
  if (!inside && ways.some(pageWide)) report(selector)
  return ways
}

const distinct = (ways: Subject[]) => [...new Map(ways.map(way => [JSON.stringify(way), way])).values()]
const isSelector = (node: SyntaxNode) => node.name.endsWith('Selector')
const holds = (node: SyntaxNode, test: (node: SyntaxNode) => boolean): boolean => test(node) || children(node).some(child => holds(child, test))
function children(node: SyntaxNode) {
  const found: SyntaxNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) found.push(child)
  return found
}

describe('what a keystroke may restyle', () => {
  it('asks :has() of no page root and of no element in general', async () => {
    const files = globSync('src/**/*.css', { cwd: process.cwd() })
    expect(files).toContain('src/index.css')
    const found = await Promise.all(files.map(async file => (await pageWideHas(readFileSync(file, 'utf8'), file)).map(selector => `${file}: ${selector}`)))
    expect(found.flat()).toEqual([])
  })

  it('knows one when it sees it', async () => {
    const found = (css: string) => pageWideHas(css, 'sample.css')
    expect(await found('body:has([data-writing]) { & .a { color: red } }')).toEqual(['body:has([data-writing])'])
    expect(await found(':root:has(.a) { --x: 0 }')).toEqual([':root:has(.a)'])
    expect(await found('html[data-seam] { &:has(.a:focus-within) .b { opacity: 1 } }')).toEqual(['html[data-seam]:has(.a:focus-within)'])
    expect(await found('[data-a] > :not(:has(.b)), [data-a] > :has(.b) > .c { color: red }')).toEqual([':not(:has(.b))', ':has(.b)'])
    expect(await found('[data-a] { & b, & :is(i, :has(.b)) { & u { color: red } } }')).toEqual([':is([data-a] b, [data-a] :is(i, :has(.b)))'])
    expect(await found('.card:has(> svg), label:has(input), [data-a]:not(:has(.b)) { color: red }')).toEqual([])
  })

  it.each([
    ':is(html):has(.b)', ':where(body):has(.b)', ':is(*):has(.b)', ':is(:root):has(.b)', ':is(.x, body):has(.b)',
    ':where(:is(.x, :is(html))):has(.b)', ':is(.x, .y > *):has(.b)', ':is(.x body):has(.b)', '.x:is(body):has(.b)', ':is(html:has(.b))',
    ':is(:not(:has(.b)))', ':not(.x):has(.b)', ':not(body:has(.b))', 'BODY:HAS(.b)', '*:hover:has(.b)::before',
    '*|html:has(.b)', '*|body:has(.b)', '|html:has(.b)', ':is(*|html):has(.b)', ':where(|body):has(.b)', ':is(.x, *|body):has(.b)', ':is(*|html:has(.b))',
  ])('is not deceived by how it is written: %s', async selector => {
    const found = await pageWideHas(`.a, ${selector} .c { color: red } @media (width > 1px) { ${selector} { color: red } }`, 'sample.css')
    expect(found).toHaveLength(2)
  })

  it('refuses one it cannot read', async () => {
    expect(await pageWideHas(':nth-child(1 of :has(.b)) { color: red }', 'sample.css')).toHaveLength(1)
  })

  it.each([
    ':is(.x, #y):has(.b)', ':where(.x:hover):has(.b)', 'body .x:has(.b)', '.x:is(i, :has(.b))', ':is(html, body) > .x:has(body, *)',
    '[data-a="):has("]', '.x:not(html):has(.b)', ':is(.x:has(.b), body)', ':is(html, body):not(.x)', 'svg|a:has(.b)', '*|html .x:has(.b)', ':is(*|a, .y):has(.b)',
  ])('leaves a named element alone: %s', async selector => {
    expect(await pageWideHas(`${selector} { color: red }`, 'sample.css')).toEqual([])
  })
})
