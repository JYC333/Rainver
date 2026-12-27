/** The reader looks for the words in a PDF; its extracted text has no pages to open at. */
export const withWords = (path: string, q: string) => `${path}${path.includes('?') ? '&' : '?'}${new URLSearchParams({ find: q })}`
