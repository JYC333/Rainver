/** The elements of a page's text layer that hold its runs, in the order of the text. */
export const runElements = (layer: Element): HTMLElement[] =>
  [...layer.querySelectorAll<HTMLElement>(':scope > span, .markedContent > span')].filter(element => !element.classList.contains('markedContent') && element.getAttribute('role') !== 'img')

const letters = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
/** Where a selection may begin or end in a text: before, between and after what a reader takes for one letter. */
export function letterStops(text: string): number[] {
  const starts = !/[^\x20-\x7e]/.test(text) ? Array.from(text, (_, index) => index)
    : letters ? Array.from(letters.segment(text), ({ index }) => index)
      : [...text].reduce<number[]>((found, letter) => [...found, found.at(-1)! + letter.length], [0]).slice(0, -1)
  return [...starts, text.length]
}

/** A place in an element as its text counts, wherever built-in find has split it. */
export function lettersBefore(element: Element, node: Node, offset: number): number {
  const range = document.createRange()
  range.setStart(element, 0); range.setEnd(node, offset)
  return range.toString().length
}

/** The text node and the offset in it of a place in an element. */
export function pointIn(element: Element, letters: number): [Node, number] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let last: Text | null = null
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (letters <= node.length) return [node, letters]
    letters -= node.length; last = node
  }
  return last ? [last, last.length] : [element, 0]
}

/** Where a part of an element is shown. */
export function shownAt(element: Element, from: number, to: number): DOMRect {
  const range = document.createRange()
  range.setStart(...pointIn(element, from)); range.setEnd(...pointIn(element, to))
  return range.getBoundingClientRect()
}
