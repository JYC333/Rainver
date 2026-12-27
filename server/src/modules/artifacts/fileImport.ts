import { extname } from "node:path";
import { prepareArtifactReleaseClosure } from "../contentAccess/demotionReleaseClosure.js";
import { sharedForGood } from "../contentAccess/sharedForGood.js";
import type { ImportPlace, ImportSources } from "../files/index.js";
import { isProjectOwnerLevel, projectReaderIds } from "../projects/access.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { openArtifactPath } from "../sources/pdfOriginals.js";
import { artifactReadLevel } from "./repository.js";

/*
 * Lets a person import the stored file of an Artifact, such as a Task's
 * output, into Reading or a Project. A file that already is one of the shared
 * files is added through `file.add`, which keeps its history.
 */

interface ImportRow {
  title: string;
  storage_path: string | null;
  run_id: string | null;
  owner_user_id: string | null;
  project_id: string | null;
  exportable: boolean;
  shared_file: boolean;
}

const alone = { includeOversight: false };

/** The row, only for a person who reads the Artifact in full by themselves. */
async function readableRow(db: Queryable, actor: { spaceId: string; userId: string }, id: string): Promise<ImportRow> {
  if (await artifactReadLevel(db, actor, id, alone) !== "full") throw new HttpError(404, "Artifact not found");
  return (await db.query<ImportRow>(
    `SELECT title, storage_path, run_id, owner_user_id, project_id, exportable,
            file_version_id IS NOT NULL OR artifact_type = 'source_raw_snapshot'
            OR EXISTS (SELECT 1 FROM source_snapshots s WHERE s.space_id = a.space_id AND s.artifact_id = a.id AND s.snapshot_type = 'raw') AS shared_file
       FROM artifacts a WHERE id = $1 AND space_id = $2`, [id, actor.spaceId])).rows[0]!;
}

const sharesWithProject = ({ target }: ImportPlace): boolean => target.kind === "reading" && target.project_id !== null && target.visibility === "space_shared";

/** Who will read the bytes at that place besides the person: the readers of the file they become a version of, or of the Project they are shared with. */
const audience = async (db: Queryable, spaceId: string, place: ImportPlace): Promise<readonly string[]> =>
  place.versionReaders ?? (sharesWithProject(place) ? projectReaderIds(db, spaceId, place.target.project_id!) : []);

async function allRead(db: Queryable, spaceId: string, id: string, people: readonly string[]): Promise<boolean> {
  for (const userId of people) if (await artifactReadLevel(db, { spaceId, userId }, id, alone) !== "full") return false;
  return true;
}

/** Whether the Artifact is shared with its Project already. */
const isShared = async (db: Queryable, spaceId: string, id: string, row: ImportRow): Promise<boolean> =>
  !!row.project_id && (await sharedForGood(db, spaceId, row.project_id, "artifact", [id])).has(id);

export const importableArtifacts: ImportSources["artifacts"] = {
  /**
   * The rule of `file.add`, for every way the bytes can go: a place where all who will read them already read the Artifact
   * in full, each by themselves, needs only the person's own read. Telling anybody more, or taking it out into one's own
   * Reading, needs whoever manages it. An Agent asks only for Artifacts of its conversation's Project, or of none in the
   * person's own Assistant, and shares only one that is shared already: anything else the person who manages it decides
   * themselves. Where others read the conversation, an Artifact that is not shared is not there, whatever its state.
   */
  async authorize(db, actor, id, place) {
    const row = await readableRow(db, actor, id);
    const { agent } = place;
    if (agent && agent.project_id !== row.project_id) throw new HttpError(404, "Artifact not found");
    // Asked of every reader of the Project, so only where the answer decides something.
    const shared = !!agent && (!agent.alone || sharesWithProject(place)) && await isShared(db, actor.spaceId, id, row);
    if (agent && !agent.alone && !shared) throw new HttpError(404, "Artifact not found");
    if (row.shared_file) throw new HttpError(422, "This is a file already; add the file itself", { code: "artifact_is_file" });
    if (!row.exportable) throw new HttpError(403, "This Artifact is not offered for download", { code: "artifact_not_exportable" });
    if (!row.storage_path) throw new HttpError(422, "This Artifact has no stored file", { code: "artifact_without_file" });
    const manages = row.owner_user_id === actor.userId || (!!row.project_id && await isProjectOwnerLevel(db, actor.spaceId, row.project_id, actor.userId));
    if (manages && (!agent || place.target.project_id === null)) return;
    if (place.target.project_id !== null) {
      if ((!agent || shared || !sharesWithProject(place)) && await allRead(db, actor.spaceId, id, await audience(db, actor.spaceId, place))) return;
      if (manages) {
        throw new HttpError(409, "People who read the Project, now or later, would see this for the first time, which only the person decides. Nothing was changed.",
          { code: "file_share_needs_confirmation" });
      }
    }
    throw new HttpError(403, "Only someone who manages this Artifact can add it there", { code: "file_share_not_yours" });
  },
  async describe(config, db, actor, id) {
    const row = await readableRow(db, actor, id), handle = await openArtifactPath(config, row.storage_path);
    if (!handle) throw new HttpError(409, "The Artifact's file is no longer in storage", { code: "file_missing" });
    const { size } = await handle.stat().finally(() => handle.close());
    if (!size) throw new HttpError(422, "The Artifact's file is empty", { code: "file_empty" });
    const title = row.title.replace(/[\p{Cc}/\\]+/gu, " ").trim().slice(0, 480) || "Artifact", extension = extname(row.storage_path!).slice(0, 16);
    return { fileName: extension && extname(title).toLowerCase() !== extension.toLowerCase() ? title + extension : title, byteSize: size, runId: row.run_id };
  },
  async read(config, db, actor, id) {
    const handle = await openArtifactPath(config, (await readableRow(db, actor, id)).storage_path);
    return handle && handle.createReadStream() as AsyncIterable<Buffer>;
  },
  /** The closure of the detail gate that `readableRow` asks. What it waited for may have changed: then the write is tried again. */
  async closure(tx, actor, id) {
    const { afterContent, ...plan } = await prepareArtifactReleaseClosure(tx, actor, [id]);
    return {
      ...plan,
      afterContent: () => afterContent().catch((error: unknown) => {
        throw error instanceof HttpError && error.statusCode === 409
          ? new HttpError(409, "Access to the Artifact changed meanwhile; try again", { code: "operation_conflict" }) : error;
      }),
    };
  },
};
