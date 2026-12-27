/*
 * SQL for the gates of other modules, which may not read more of the file
 * tables than this. It imports nothing, so that any gate can use it.
 */

const COLUMN = { source_item: "source_item_id", project_document: "artifact_id" } as const;

/** Whether the object `endpoint` shows the file version `version` now: through an active use, and from its first version on. */
export const versionShownSql = (kind: keyof typeof COLUMN, endpoint: string, version: string): string => `EXISTS (
  SELECT 1 FROM file_uses shown_use JOIN file_versions shown_version ON shown_version.file_id=shown_use.file_id AND shown_version.ordinal>=shown_use.first_ordinal
   WHERE shown_use.${COLUMN[kind]}=${endpoint} AND shown_use.removed_at IS NULL AND shown_version.id=${version})`;

/** Whether the object `endpoint` shows a file, or showed one that went to the recycle bin together with it. */
export const holdsFileSql = (kind: keyof typeof COLUMN, endpoint: string): string => `EXISTS (
  SELECT 1 FROM file_uses held_use JOIN files held_file ON held_file.id=held_use.file_id
   WHERE held_use.${COLUMN[kind]}=${endpoint} AND held_use.removed_at IS NOT DISTINCT FROM held_file.trashed_at)`;

/** How a cover is made. Another number draws all of them anew; until then a version has none. */
export const COVER_SPEC = 1;

/** Whether the row `cover` of `file_derivatives` is a cover to show: what lists announce and what the route serves. */
export const shownCoverSql = (cover: string): string =>
  `${cover}.kind='pdf_cover' AND ${cover}.spec=${COVER_SPEC} AND ${cover}.state='ready' AND ${cover}.object_key IS NOT NULL`;

/** Whether the file version `version` has a cover to show. */
export const versionCoveredSql = (version: string): string => `EXISTS (
  SELECT 1 FROM file_derivatives cover WHERE cover.version_id=${version} AND ${shownCoverSql("cover")})`;
