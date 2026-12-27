/** How an answer names a page: `[[p:N]]`, N counted from 1 in the file. */
const CITED = /( ?)\[\[p:(\d{1,6})\]\]/g
/** The beginning of one at the end of text that is still arriving. In a finished answer a bracket at the end is the model's own. */
const ARRIVING = /\[(\[(p(:\d{0,6}\]?)?)?)?$/

/** The answer with `named` in the place of each page it cites. Pages that were not sent are left out: nothing says that the model read them. */
export const withCitations = (text: string, sent: readonly number[], named: (pageIndex: number) => string, live = false): string =>
  (live ? text.replace(ARRIVING, '') : text).replace(CITED, (_, space: string, number: string) => sent.includes(Number(number) - 1) ? space + named(Number(number) - 1) : '')

/** Counted from 0, each once, in the order of the text. */
export const citedPages = (text: string, sent: readonly number[]): number[] =>
  [...new Set([...text.matchAll(CITED)].map(match => Number(match[2]) - 1))].filter(page => sent.includes(page))
