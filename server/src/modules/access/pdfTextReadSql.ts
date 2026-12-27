/**
 * What `user` may read now of the saved PDF a text snapshot (`text`) was taken from — that raw version and its file, by
 * their own access alone: 0 nothing, 1 summary, 2 full. The text was written for no more people than that, but the
 * version may have been narrowed since, so whatever gives the text or anything quoting it judges this too. 2 for any
 * text not taken from a PDF.
 */
export const rawOfTextLevelSql = (text: string, user: string, options?: { includeOversight?: boolean }): string =>
  `(CASE WHEN ${text}.snapshot_type='extracted' THEN access_pdf_text_level(${user},${text}.id,${options?.includeOversight !== false}) ELSE 2 END)`;
