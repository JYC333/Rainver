const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, m => `\\${m}`)}%`;

/**
 * What a person typed, as patterns for `ILIKE ANY`: as it was typed, for titles and addresses, which are kept as they
 * came, and with accents and spaces as `matchedTextSql` leaves them in a body.
 */
export const typedWordPatterns = (q: string): string[] => [...new Set([q, q.normalize("NFC").replace(/\s+/g, " ").trim()])].map(likePattern);

/** A text with its accents and spaces as in those patterns. A retained body is stored as it was collected, so each side is normalized where the two meet. */
export const matchedTextSql = (text: string): string => `btrim(regexp_replace(normalize((${text}), NFC), '[[:space:]]+', ' ', 'g'))`;
