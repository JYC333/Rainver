import type { Pool } from "pg";
import { PgKnowledgeRepository } from "../../src/modules/knowledge/repository.js";
import { saveSourceReadingDocument } from "../../src/modules/sources/materialProcessing/documents.js";
import { seedRelevantCorpusItem } from "./researchSeeds.js";
import { seedSourceConnection } from "./sourceConnectionSeed.js";

export async function seedCapturedReaderNote(pool: Pool, input: { space: string; owner: string; project: string }) {
  const { space, owner, project } = input;
  const connection = await seedSourceConnection(pool, { spaceId: space, ownerUserId: owner });
  const { sourceItemId } = await seedRelevantCorpusItem(pool, input);
  await pool.query("UPDATE source_items SET connection_id=$2 WHERE id=$1", [sourceItemId, connection]);
  const text = "Captured lattice excerpt";
  const { artifactId, snapshotId } = await saveSourceReadingDocument(pool, {
    spaceId: space, itemId: sourceItemId,
    document: {
      schema_version: 1, kind: "reader_document", extraction_method: "plain_text_v1", title: null,
      source_uri: "https://example.test/reader", plain_text: text, image_policy: "none", image_count: 0,
      content_json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
    },
  });
  const note = await new PgKnowledgeRepository(pool).captureReaderExcerpt(
    { spaceId: space, userId: owner }, project, { item_id: sourceItemId, artifact_id: artifactId }, text,
  );
  return { note, artifactId, snapshotId };
}
