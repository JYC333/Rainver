import type { ContextItem, RetrievalObjectType } from "@rainver/protocol";
import { assertProjectHeld } from "../projects/access.js";
import { citedSourceLineages, lineageArtifacts, lineageSourceRows, lineageSpaceObjects, objectSourceLineage, retrievalLineageRef, sourcedObjectKey, summaryVersionTable, type ObjectSourceLineage, type ResolvedObjectSourceLineage } from "../retrieval/objectSourceConnections.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { canonical } from "../systemActions/operations/repository.js";
import { assertIsolatedRetrievalProjects, discoverArtifactOwnership, holdArtifactOwnership, lockRetrievalReleaseBatch, projectSummaryPublication, retrievalReleaseAuthority, type ReleaseGroup, type ReleaseLineagePins } from "../retrieval/releaseClosure.js";
import { sourceRetrievalReleaseProjects } from "../sources/retrievalReleaseLocks.js";
import { lockSourceLineageRows } from "../retrieval/sourcePolicy.js";
import type { HeldRooms } from "../contentAccess/demotionReleaseClosure.js";

type Publication = { project_id: string; id: string; source_draft_version: number; source_refs_json: unknown };
type Binding = { projectId: string; publicationId: string | null; version: number; connections: string[]; notes: string[] };
const unverifiable = () => new HttpError(409, "Invocation Delivery Project summary context is no longer verifiable");
const changed = () => new HttpError(409, "Invocation Delivery Project summary changed after planning");
const noteChanged = () => new HttpError(409, "Invocation Delivery Note source lineage changed; read again");
const rankedChanged = () => new HttpError(409, "Invocation Delivery ranked source lineage changed; read again");
/** Ranked candidate types whose per-item gate (`authorizeRetrievalSource`) reads a walked lineage.
 * A ranked Note is one of them: its lineage comes from this same walk. */
const RANKED_LINEAGE_TYPES = new Set<string>([
  "knowledge_item", "note", "source", "claim", "inquiry_thread", "memory_entry", "source_item", "extracted_evidence",
]);

/** The Source rows, connections, Knowledge Source records, Claim anchors and
 * Artifacts (whose metadata named connections or further nodes) that summary
 * citation lineages and object (Brief, ranked candidate) lineages walked. */
function sourceDependencies(
  bound: readonly string[], summaries: readonly (ObjectSourceLineage | null)[], objects: readonly (ResolvedObjectSourceLineage | null)[],
) {
  const all = [...summaries, ...objects];
  const connections = [...new Set([...bound, ...all.flatMap(lineage => lineage?.connections ?? [])])];
  const sourceRows = [
    ...summaries.map(lineage => lineage?.sourceRows),
    lineageSourceRows(objects.flatMap(lineage => lineage?.refs ?? [])),
  ].filter(rows => rows !== undefined);
  const sourceRecords = [...new Set(all.flatMap(lineage => lineage?.sourceRecords ?? []))].sort();
  const claims = [...new Set(all.flatMap(lineage => lineage?.claims ?? []))].sort();
  const artifacts = [...new Set([
    ...summaries.flatMap(lineage => lineage?.artifacts ?? []),
    ...lineageArtifacts(objects.flatMap(lineage => lineage?.refs ?? [])),
  ])].sort();
  const additional = [
    ...connections.map(object_id => ({ object_type: "source_connection" as const, object_id })),
    ...sourceRows.flatMap(rows => [
      ...rows.items.map(object_id => ({ object_type: "source_item" as const, object_id })),
      ...rows.snapshots.map(object_id => ({ object_type: "source_snapshot" as const, object_id })),
      ...rows.evidence.map(object_id => ({ object_type: "extracted_evidence" as const, object_id })),
    ]),
  ];
  const roots = [...sourceRecords, ...claims].map(object_id => ({ object_type: "space_object" as const, object_id }));
  return { connections, sourceRows, sourceRecords, claims, artifacts, additional, roots };
}

export function rankedSummaryPublication(item: ContextItem) {
  return projectSummaryPublication({ ...item.revalidation, object_id: item.source_ref.id });
}

function parseBindings(raw: unknown): Binding[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw unverifiable();
  const ids = (value: unknown): string[] | null =>
    Array.isArray(value) && value.every(id => typeof id === "string" && !!id) ? value : null;
  return raw.map(entry => {
    const binding = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    const connections = ids(binding?.source_connection_ids);
    const notes = binding?.source_note_ids === undefined ? [] : ids(binding.source_note_ids);
    if (!binding || typeof binding.project_id !== "string" || !binding.project_id || !connections || !notes) throw unverifiable();
    const publicationId = binding.publication_id;
    const version = binding.source_draft_version;
    if (publicationId !== null && (typeof publicationId !== "string" || !publicationId
      || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)) throw unverifiable();
    return { projectId: binding.project_id, publicationId, version: typeof version === "number" ? version : 0, connections, notes };
  });
}

/** Discover lock dependencies independently of the Projects whose content the Room may receive. */
export async function prepareProjectSourceDelivery(
  db: Queryable, spaceId: string, runId: string, items: readonly ContextItem[], carriesInstruction: boolean,
  heldBriefIds: readonly string[], deliveryViewerUserId?: string,
) {
  const ranked = items.filter(item => item.acquisition === "retrieval" && item.source_ref.type === "project_public_summary");
  const rankedNotes = [...new Set(items
    .filter(item => item.acquisition === "retrieval" && item.source_ref.type === "note")
    .map(item => item.source_ref.id))].sort();
  const noteRefs = rankedNotes.map(id => ({ resource_type: "space_object", id }));
  const briefIds = [...new Set([...heldBriefIds, ...items
    .filter(item => (item.acquisition === "explicit" || item.acquisition === "direct") && item.source_ref.type === "project_brief_version")
    .map(item => item.source_ref.id)])].sort();
  const briefRefs = briefIds.map(id => ({ resource_type: "project_brief_version", id }));
  // Every other ranked candidate: its per-item gate locks its own root and
  // reads its whole walked lineage (a ranked Claim A citing Claim B reads B's
  // edges), so that lineage joins this plan before the first content lock.
  const rankedObjectRefs = [...new Map(items
    .filter(item => item.acquisition === "retrieval" && RANKED_LINEAGE_TYPES.has(item.source_ref.type))
    .map(item => retrievalLineageRef({ object_type: item.source_ref.type as RetrievalObjectType, object_id: item.source_ref.id }))
    .map(ref => [sourcedObjectKey(ref), ref])).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, ref]) => ref);
  if (!ranked.length && !carriesInstruction && !briefRefs.length && !rankedNotes.length && !rankedObjectRefs.length) return null;
  const discover = async (lockBinding = false) => {
    const post = carriesInstruction ? (await db.query<{ id: string; has_bindings: boolean; bindings: unknown }>(
      `SELECT id, retrieval_context_json ? 'project_summary_bindings' AS has_bindings,
              retrieval_context_json->'project_summary_bindings' AS bindings
         FROM source_post_processing_runs WHERE space_id=$1 AND agent_run_id=$2${lockBinding ? " FOR SHARE" : ""}`,
      [spaceId, runId],
    )).rows[0] : undefined;
    const bindings = parseBindings(post?.has_bindings ? post.bindings : undefined);
    const ids = [...new Set([...ranked.map(item => item.source_ref.id), ...bindings.flatMap(b => b.publicationId === null ? [] : [b.projectId])])].sort();
    const { rows } = ids.length ? await db.query<Publication>(
      `SELECT pub.project_id, pub.id, pub.source_draft_version, pub.source_refs_json
         FROM project_public_summary_publications pub JOIN projects p ON p.space_id=pub.space_id AND p.id=pub.project_id
        WHERE pub.space_id=$1 AND pub.project_id=ANY($2::varchar[]) AND p.status='active' AND p.deleted_at IS NULL
        ORDER BY pub.project_id`, [spaceId, ids],
    ) : { rows: [] };
    const lineages = await citedSourceLineages(db, spaceId, rows.map(row => row.source_refs_json));
    const brief = await objectSourceLineage(db, spaceId, briefRefs);
    const briefs = briefRefs.map(ref => brief.get(sourcedObjectKey(ref)) ?? null);
    const rankedLineage = await objectSourceLineage(db, spaceId, rankedObjectRefs);
    const rankedObjects = rankedObjectRefs.map(ref => rankedLineage.get(sourcedObjectKey(ref)) ?? null);
    // One walk: a ranked Note's Claims and Knowledge Sources are among the
    // ranked roots `pin` takes first, never only in a preview's later
    // `releasePins` (a Note-only Claim A sorting before a summary's Claim B
    // would otherwise be taken after B, the reverse of the formal writer).
    const notes = noteRefs.map(ref => rankedLineage.get(sourcedObjectKey(ref)) ?? null);
    return { postId: post?.id ?? null, bindings, ids, rows, lineages, briefs, notes, rankedObjects };
  };
  const before = await discover();
  const lineages = [...before.lineages, ...before.briefs, ...before.notes];
  const versions = lineages.flatMap(lineage => lineage?.summaryVersions ?? []);
  // Connections, Source rows, Knowledge Source records (whose `sources` rows
  // named connections) and Claim anchors (whose `claim_sources` edges the
  // formal Claim writer replaces under the root) of ranked and
  // instruction-bound summaries, ordinary and resumed Briefs and every ranked
  // candidate's walked lineage (a ranked Note's included): one ordered plan,
  // connections → items → snapshots → evidence → roots → `artifacts` →
  // `claims` → `sources` → `claim_sources`. A ranked Source item, or one a ranked Note or Evidence
  // reaches, is held before any `sources` row: the formal document merge
  // takes the item `FOR UPDATE`, then updates the Source record, so a reader
  // holding S's row while its later per-item gate or preview release closure
  // waits for the item would close a cycle. A stored preview's release
  // closure (`releasePins`) only holds its ranked Notes' rows again.
  const planned = sourceDependencies(before.bindings.flatMap(binding => binding.connections), before.lineages,
    [...before.briefs, ...before.rankedObjects]);
  const { connections, sourceRows, additional, sourceRecords, claims } = planned;
  // Every Artifact those lineages read metadata from (a cited Research
  // Evidence Matrix names its corpus connections in its own row, which the
  // formal matrix writer rewrites in place): its owning Project is taken with
  // the other lock-only Projects before the Run, its `artifacts` row after the
  // roots, and its owner compared once held with this one pre-Run snapshot (a
  // Note group's release closure takes the snapshot itself and never re-reads
  // owners after the Run as its baseline). A stored preview's plan holds them
  // for its ranked Notes too, until its release decision commits.
  const owned = await discoverArtifactOwnership(db, spaceId, planned.artifacts);
  const projects = [...new Set([...before.ids, ...versions.map(v => v.projectId), ...owned.projects])];
  // Every Space object a ranked candidate's walk reached (its own Knowledge
  // root, a Claim it cites and that Claim's evidence objects) shares the one
  // sorted root order with the Claim and Knowledge Source anchors: a reader
  // never holds one root while waiting for another that the formal Claim
  // applier (roots `FOR UPDATE` sorted by id) takes first.
  const rankedRoots = lineageSpaceObjects(before.rankedObjects);
  const objectRoots = rankedRoots.map(object_id => ({ object_type: "space_object" as const, object_id }));
  const noteIds = deliveryViewerUserId ? [...new Set([
    ...rankedNotes,
    ...before.bindings.flatMap(binding => binding.notes),
    ...lineages.flatMap(lineage => lineage?.notes ?? []),
  ])].sort() : [];
  const noteGroups: ReleaseGroup[] = noteIds.length ? [{
    registry: (await import("../knowledge/retrievalAdapter.js")).knowledgeRetrievalRegistry,
    refs: noteIds.map(object_id => ({ object_type: "note", object_id })),
  }] : [];
  // Source roots' Projects are found here with the other lock-only Projects:
  // taken before the Run, never content Projects of an isolated Room.
  const authority = noteGroups.length ? await retrievalReleaseAuthority(db, spaceId, noteGroups, [
    ...additional, ...[...sourceRecords, ...claims].map(object_id => ({ object_type: "space_object" as const, object_id })), ...objectRoots,
  ]) : null;
  const previewNotes = !deliveryViewerUserId && rankedNotes.length
    ? sourceDependencies([], [], before.notes) : null;
  const releasePins: ReleaseLineagePins | undefined = previewNotes ? {
    additional: previewNotes.additional,
    sourceRecords: previewNotes.sourceRecords,
    claims: previewNotes.claims,
    // Once the closure holds these rows, the walked Note lineage must be the
    // one they were discovered from; drift is a 409 and the preview is withheld.
    async recheck() {
      const current = await objectSourceLineage(db, spaceId, noteRefs);
      if (canonical(noteRefs.map(ref => current.get(sourcedObjectKey(ref)) ?? null)) !== canonical(before.notes)) throw noteChanged();
    },
  } : undefined;
  const pinProjects = previewNotes ? await sourceRetrievalReleaseProjects(db, spaceId, [...previewNotes.additional, ...previewNotes.roots]) : [];
  return {
    projects: [...projects, ...pinProjects, ...(authority ? [...authority.projects, ...authority.additionalProjects, ...authority.readerAuthority.projects] : [])],
    rooms: authority?.readerAuthority.rooms ?? [],
    releasePins,
    async pin(heldRooms: HeldRooms, isolatedProjectId?: string) {
      for (const id of projects) assertProjectHeld(db, id);
      if (deliveryViewerUserId && noteGroups.length) {
        // The Note's reader, provenance and summary Source rows share the
        // ordered content lock plan. Reader Rooms were taken ahead of the Run.
        await lockRetrievalReleaseBatch(db, [{ space: spaceId, user: deliveryViewerUserId, groups: noteGroups, additional: [...additional, ...objectRoots], sourceRecords, claims, artifacts: owned, heldRooms }]);
      } else {
        // Summaries, Briefs and ranked lineages. A preview pins its ranked
        // Notes' walked lineage again, with their captured Reader dependencies,
        // in its retrieval release gate.
        if (connections.length) {
          await db.query("SELECT id FROM source_connections WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE",
            [spaceId, connections]);
        }
        await lockSourceLineageRows(db, spaceId, {
          items: sourceRows.flatMap(rows => rows.items),
          snapshots: sourceRows.flatMap(rows => rows.snapshots),
          evidence: sourceRows.flatMap(rows => rows.evidence),
        });
        // The closure's order: Source and Claim roots after Source rows, then
        // the sorted extension rows (`artifacts`, `claims`, `sources`), then
        // `claim_sources` edges, as the Source update and formal Claim writers
        // take them.
        const roots = [...new Set([...sourceRecords, ...claims, ...rankedRoots])].sort();
        if (roots.length) {
          await db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE",
            [spaceId, roots]);
        }
        await holdArtifactOwnership(db, spaceId, owned);
        if (claims.length) {
          await db.query("SELECT object_id FROM claims WHERE space_id=$1 AND object_id=ANY($2::varchar[]) ORDER BY object_id FOR SHARE",
            [spaceId, claims]);
        }
        if (sourceRecords.length) {
          await db.query("SELECT object_id FROM sources WHERE space_id=$1 AND object_id=ANY($2::varchar[]) ORDER BY object_id FOR SHARE",
            [spaceId, sourceRecords]);
        }
        if (claims.length) {
          await db.query("SELECT id FROM claim_sources WHERE space_id=$1 AND claim_id=ANY($2::varchar[]) ORDER BY claim_id, id FOR SHARE",
            [spaceId, claims]);
        }
      }
      const locks = new Map<string, { table: string; projectId: string }>();
      for (const { projectId, storage } of [...before.ids.map(projectId => ({ projectId, storage: "publication" as const })), ...versions]) {
        const table = summaryVersionTable(storage);
        locks.set(`${table}:${projectId}`, { table, projectId });
      }
      for (const key of [...locks.keys()].sort()) {
        const { table, projectId } = locks.get(key)!;
        await db.query(`SELECT project_id FROM ${table} WHERE space_id=$1 AND project_id=$2 FOR SHARE`, [spaceId, projectId]);
      }
      const current = await discover(true);
      const { briefs: beforeBriefs, notes: beforeNotes, rankedObjects: beforeRanked, ...beforeSummaries } = before;
      const { briefs: currentBriefs, notes: currentNotes, rankedObjects: currentRanked, ...currentSummaries } = current;
      if (canonical(beforeBriefs) !== canonical(currentBriefs)) {
        throw new HttpError(409, "Invocation Delivery Project Brief source lineage changed; read again");
      }
      return {
        briefLineages: new Map(briefIds.map((id, index) => [id, currentBriefs[index]!])),
        async validateSummaries() {
          if (canonical(beforeNotes) !== canonical(currentNotes)) {
            throw noteChanged();
          }
          // Held, the ranked lineages must be the ones their pins were
          // discovered from; a walk that now reaches another Claim is drift.
          if (canonical(beforeRanked) !== canonical(currentRanked)) throw rankedChanged();
          if (canonical(beforeSummaries) !== canonical(currentSummaries)) throw changed();
          if (current.rows.length !== current.ids.length) throw changed();
          if (current.lineages.some(lineage => !lineage)) throw unverifiable();
          const byProject = new Map(current.rows.map((row, index) => [row.project_id, { row, lineage: current.lineages[index]! }]));
          for (const item of ranked) {
            const publication = rankedSummaryPublication(item);
            const live = byProject.get(item.source_ref.id);
            if (!publication || !live || live.row.id !== publication.publication_id
              || Number(live.row.source_draft_version) !== publication.source_draft_version) throw changed();
          }
          if (isolatedProjectId && noteGroups.length) {
            const rankedContentNotes = new Set([
              ...rankedNotes,
              ...ranked.flatMap(item => byProject.get(item.source_ref.id)?.lineage.notes ?? []),
            ]);
            await assertIsolatedRetrievalProjects(db, spaceId, noteGroups.map(group => ({
              ...group, refs: group.refs.filter(ref => rankedContentNotes.has(ref.object_id)),
            })), isolatedProjectId);
          }
          return current.bindings.flatMap(binding => {
            const recorded = { connections: binding.connections, notes: binding.notes };
            if (binding.publicationId === null) return [recorded];
            const live = byProject.get(binding.projectId);
            if (!live || live.row.id !== binding.publicationId || Number(live.row.source_draft_version) !== binding.version) throw changed();
            return [recorded, live.lineage];
          });
        },
      };
    },
  };
}
