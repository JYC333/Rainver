import { registerVersionDependent, type VersionDependent } from "../files/index.js";
import { registerAnnotationPolicyGuard } from "./writeAuthority.js";

/** What the Reader keeps for versions goes with them. A person's notes stay, and the bindings of the Source items to them. */
const versionDependent: VersionDependent = {
  owner: "reader",
  async purge(tx, { spaceId, fileId, versionIds }) {
    const annotations = "SELECT id FROM reader_annotations WHERE space_id = $1 AND file_version_id = ANY($2::varchar[])";
    const threads = `SELECT id FROM reader_comment_threads WHERE space_id = $1 AND annotation_id IN (${annotations})`;
    const values = [spaceId, versionIds];
    await tx.query(`DELETE FROM reader_comments WHERE space_id = $1 AND thread_id IN (${threads})`, values);
    await tx.query(`DELETE FROM reader_comment_threads WHERE space_id = $1 AND annotation_id IN (${annotations})`, values);
    await tx.query(`DELETE FROM content_access_grants WHERE space_id = $1 AND resource_type = 'reader_annotation' AND resource_id IN (${annotations})`, values);
    await tx.query("DELETE FROM reader_annotations WHERE space_id = $1 AND file_version_id = ANY($2::varchar[])", values);
    await tx.query("DELETE FROM reader_positions WHERE space_id = $1 AND document_type = 'file_version' AND document_id = ANY($2::varchar[])", values);
    await tx.query("DELETE FROM reader_document_notes WHERE space_id = $1 AND document_type = 'file' AND document_id = $2", [spaceId, fileId]);
  },
};

/** What the Reader contributes to other modules, in every process that serves requests or runs Jobs. */
export function registerReaderFileContributions(): void {
  registerAnnotationPolicyGuard();
  registerVersionDependent(versionDependent);
}
