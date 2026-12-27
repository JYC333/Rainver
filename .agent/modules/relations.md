# Module: Relations

## Status
**IMPLEMENTED** - core people, organizations, identities, affiliations, notes,
source links, and academic paper object extensions are implemented as
server-owned modules.

## Purpose
Relations is the reusable relationship data foundation for Rainver. It owns
people and organization records, identity handles, affiliation edges, and
provenance links that can be used by normal life, team, and research workflows.

Academic research is a set of Sources and an extraction profile layered on these core modules. It is not a
separate plugin, not a second Project hierarchy, and not a top-level product
route. Academic-specific paper metadata lives in the `academic` module and
connects to the same `space_objects` / `object_relations` graph used by the rest
of the system.

## Backend Ownership

The registered backend modules are:

| Module | Routes | Ownership |
|---|---|---|
| `relations` | `/api/v1/relations*` | People, organizations, identities, affiliations, relation notes, and relation source links. |
| `academic` | `/api/v1/academic*` | Academic paper metadata, paper authorship edges, and paper citation edges. |

Relations writes object-backed records through the shared object model:

- Direct person, organization, and academic-paper creation uses the shared
  access creation resolver. Context-free records land private in Personal
  Space; a Project creation is shared, Project-scoped, and written only after
  Project writer authorization.

- `relation_people` extends `space_objects` rows whose `object_type` is
  `person`.
- `relation_organizations` extends `space_objects` rows whose `object_type` is
  `organization`.
- `academic_papers` extends `sources` for papers. A paper is a `sources` row.
  Do not add a `space_objects.object_type` for it.
- Affiliations, authorship, and citations are proposed through the Knowledge
  proposal path. Only proposal acceptance materializes their canonical
  `object_relations` edge; structured affiliation/author metadata lives in the
  edge's `metadata_json`, so there is no domain-table dual write. The proposal
  applier validates relation-type-specific metadata (including affiliation
  timestamps and authored-by position/boolean fields) before canonical write.
  Affiliation dates accept ISO calendar dates (UTC midnight) and timestamps
  with a timezone. When both dates are known, the end must be on or after the
  start. Ending an affiliation checks both date formats and order before creating
  the proposal. A plain
  archive preserves existing affiliation metadata, including legacy dates.
  It also validates typed endpoints: `affiliated_with` is person → organization
  and `authored_by` is source → person. Domain readers join those subtype tables
  rather than treating an arbitrary object edge as a valid typed relation.

The module owns these Drizzle-authored tables in `server/src/db/schema/`:

- `relation_people`
- `relation_organizations`
- `relation_identities`
- `relation_notes`
- `relation_source_links`
- `academic_papers`

## Boundaries

Relations does not own:

- Project selection, Project Sources, or Project corpus membership. Those stay
  with `projects` and `sources`.
- Graph rendering. Relations and Academic create graph-readable objects/edges;
  `graph` owns projection and view-state routes.
- Memory writes. Relationship facts that should become memory must still go
  through proposal-gated memory workflows.
- CRM pipeline semantics, sales workflows, or contact task automation.
- Plugin install/enablement. Academic research is exposed through a Project
  Profile, not through an official plugin.

Reads follow the shared content levels: writes stay owner-only, a
summary-level reader of a person or organization gets its name, status, kind
and structure but not what its owner wrote (summary, pronouns, headline,
homepage, identity values, note bodies, source-link reference and note,
affiliation role/title), and every full-level cross-person read is recorded in
`content_access_logs` before it is served (see
[SECURITY_AND_ACCESS_BOUNDARIES](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md)).

The personal Assistant pins an affiliation's full model delivery through the
relation's own gate. It locks the endpoints, provenance objects and other
delivered Space-object roots in one ID-ordered batch before locking the
relations. The incoming Note link writer uses the same Space-object ID order.
Model lists sort by disclosed start date, then creation time and ID. The browser
affiliation response orders rows by start date descending (undated rows last),
then by creation time descending. Identity and note cards record the first full
display when the receipt lacks a full-read flag, including when the list is
empty. Name search (`GET /api/v1/relations/search`,
`relations.search`) is shared too: it serves each readable person or
organization's id, kind and name at any level, records no B11 read in the
browser or a card, and gives the model each object by name alone, pinned
through its own gate at summary level as a summary-level list row is
(`personReadsDb` "serves a Relations name search": the same rows and order in
browser, card and model, per-member notices, no B11 read, an undisclosed or
egress-closed Space given nothing; "stops a continued Relations search
context": a formal revocation stops it at the formal queueing,
`POST /api/v1/me/assistant/turns`, and at the actual Host bind through the
real Host adapter with synthetic frames — the revocation committed at the
adapter's `observeModel` point, after its check before launch passed, so only
the bind's own judgement refuses and the Host receives no frame — while an
unchanged grant resumes it). Person and organization objects carry no Source lineage of their
own (no formal materializer writes them), so the Space's model-source gates
are what restrict a search. Source links (`GET
/api/v1/relations/:objectId/source-links`, `relations.source_links`) are
shared as identities and notes are: the object's read gate (404 when
unreadable), its B11 `detail_read` at full level with or without rows (a
card's redisplay excepted, receipt `read_recorded`), and each link listed only
while the Activity, Source item or evidence it names is readable. The model is
given a link's external reference and note only when the object is held in full
through its own gate (pinned there; a demotion or revocation stops a continued
context), else both are null as in the browser, the object pinned at summary
level. The Activity, Source item or evidence is named by id alone, never
counted as read and none of its content given, but only as that target is read
now through its own formal gate as the person alone at summary level
(`ownGatedId`, root `id_only`) with its Source lineage released to the
destination: judged again under the release's locks (a revocation committed
after the listing makes the read run again without that link) and pinned to the
reader's generation there, so a revocation — even re-granted — stops a continued
context at the queue and the actual Host bind. A Source item is given through
its own read as the person alone (gate `own`: never through oversight, which the
browser's listing admits), with every internal origin it was copied from (an
Activity, a Run's event, an Artifact) read in full as the person alone, locked
after the item and pinned to its generation, so only that origin's revocation
and re-grant stops the context too. An Artifact origin that is a Reader document
or raw snapshot is read in full only while the Source item or snapshot its body
copies is, as the person alone too; the Source rows the item's lineage visits
are held with the item (items, then snapshots, then connections) before the
Artifact, and that item or snapshot is pinned in the Artifact's generation. An Activity given by id alone is held at
summary level through its own gate and is no internal origin of itself (a
formal summary-level grant suffices); the other Sources it carries — its
producing Run's output among them — keep their gates. An Activity or Source item
held only through oversight keeps its link on the card. Each receipt names
`source_link_projection`; a context or Personal Space reply gathered from a Run
whose receipt of a delivered source link read lacks the current one (written
when a target was named under no root, or an item pinned without its origins) is
never continued or given back. A member's notice names a linked evidence row
only while that member reads the Source it was derived from and, for a copy,
the internal origin it was copied from as themselves (`personReadsDb`
"attributes the Relations reads", "pins what a Relations read gives",
"receipts an identity or note read", "gives a Relations source link's Activity,
Source item or evidence id", "names a Relations source link's evidence", "never
continues or gives back a context whose Run was given a Relations source link
read before", "judges an older Relations source link receipt", "Source item
copied from a source_reader_document Artifact", "Source item to the model only through the item's own read",
"evidence copied from an Activity in a member's notice", "Activity held through
a formal summary-level grant").

The five Academic GETs are person reads shared with the personal Assistant
(`academic/personReads.ts`). The browser bodies are unchanged; author and
citation rows carry their `object_relation_id` for model attribution only, and
the route strips it. The browser still serves a summary-level paper's
bibliographic fields; the model receives them only for a paper held in full
through its own gate, and an author position or cited paper's identifiers only
through the relation's own gate. Names and ties given without those fields are
pinned at summary level, the model's paper page and author order use only what
it is given, and a materialized paper carries every Source item linked to it
through `source_item_references` — followed by the model channel's lineage walk
wherever it reaches the paper (a relation drawn from it), each linked item judged
and pinned through its own read at the level the row gave the object reaching it
— while the formal merge and the model channel share the paper row's lock (see
[agents.md](agents.md#account-personal-assistant)).

## Project And Academic Workflow

The `academic_paper_v1` extraction profile reuses:

- Project Sources for source monitoring and item collection;
- Project Corpus for the project-specific set of collected papers, evidence,
  and related graph objects;
- Relations for people and organizations;
- Academic for paper metadata and citation/authorship links;
- Graph with `lens_id=academic_citation_v1` for the project citation/relation
  view.

The Profile may tune creation defaults and labels for academic work, but the durable
data model remains the normal Project + Sources + Relations + Graph model.

## API Shape

Current Relations routes include:

- `POST /api/v1/relations/people`
- `GET /api/v1/relations/people`
- `GET /api/v1/relations/people/:objectId`
- `PATCH /api/v1/relations/people/:objectId`
- `DELETE /api/v1/relations/people/:objectId`
- `POST /api/v1/relations/organizations`
- `GET /api/v1/relations/organizations`
- `GET /api/v1/relations/organizations/:objectId`
- `GET /api/v1/relations/search`
- `POST /api/v1/relations/:objectId/identities`
- `GET /api/v1/relations/:objectId/identities`
- `DELETE /api/v1/relations/identities/:identityId`
- `POST /api/v1/relations/affiliations`
- `GET /api/v1/relations/affiliations`
- `POST /api/v1/relations/affiliations/:affiliationId/end`
- `POST /api/v1/relations/:objectId/notes`
- `GET /api/v1/relations/:objectId/notes`
- `POST /api/v1/relations/:objectId/source-links`
- `GET /api/v1/relations/:objectId/source-links`

Current Academic routes include:

- `POST /api/v1/academic/papers`
- `GET /api/v1/academic/papers`
- `GET /api/v1/academic/papers/:objectId`
- `PATCH /api/v1/academic/papers/:objectId`
- `POST /api/v1/academic/papers/:objectId/authors`
- `GET /api/v1/academic/papers/:objectId/authors`
- `POST /api/v1/academic/papers/:objectId/citations`
- `GET /api/v1/academic/papers/:objectId/citations`
- `GET /api/v1/academic/papers/:objectId/cited-by`

## Testing

Use real-Postgres tests for schema/FK/constraint behavior:

- `server/test/relationsDb.test.ts`
- `server/test/decisionRelationContentAccessDb.test.ts` (summary projection, B11 audit)
- `server/test/academicDb.test.ts`
- `server/test/personReadsDb.suite.ts` (Relations and Academic reads shared with the personal Assistant)
- `server/test/projectCorpusGraph.test.ts`

Use route/service unit tests for route contracts and authorization where a fake
service is sufficient.

## Related Files

- `server/src/modules/relations/`
- `server/src/modules/academic/`
- `server/src/db/schema/relations.ts`
- `server/src/db/schema/academic.ts`
- `server/src/modules/extractionProfiles/`
- `server/src/modules/graph/`
- `.agent/architecture/PROJECTS.md`
- `.agent/modules/graph-view.md`

## Operation core commands (P5 continuation)

All ten Relations mutation URLs above are formal adapters to the strict,
keyed, human-only `relation.*` commands in `relations/operations.ts`.
They return the core envelope with `{id, space_id, object_id, kind}`;
content remains behind the existing GET readers. Deletes return a 200 receipt.
Affiliation create/end return 202 proposal receipts and still use the canonical
Knowledge proposal writers; no active graph edge is written before acceptance.
No approval mapping or Agent capability was opened.

Person/organization creation reuses the access-owned Personal/Project placement
resolver. The service takes a `Queryable`; its multi-row writes join the core
transaction through `withQueryableTransaction`. Ownership and Project writer
checks run under ordered Project/root locks, and cached receipts recheck current
ownership/Project authority. Identity deletion binds the key to the identity id,
so its replay can authorize the surviving parent after the identity row is gone.
Source citations reuse the Source release-lock closure, including the relation
card's Projects in the same sorted audience set, then recheck the existing
SourceItem/Evidence read predicates. Activity citations pin their row and grants.
The Source helper's existing callers retain their unchanged default scope.

There are no production Agent or typed web callers of Relations mutations in
this tree; the retained REST and generic operation entry points use one service.
Academic's four mutation URLs remain pending work in the broader P5 block.
Focused core coverage: `server/test/relationOperationsDb.test.ts`; domain
consumers remain `relationsDb.test.ts` and `relationsService.test.ts`.


## Academic core commands (P5 continuation)

Four human-only keyed commands retain Academic's four mutation URLs:
`academic.paper.create`, `academic.paper.update`,
`academic.paper.author.propose` and `academic.paper.citation.propose`.
Creation uses the access-owned Personal/Project placement rule. Mutations pin
sorted Project authority and object roots before canonical full-content/owner
checks, rediscover scope after waits, and join the core's transaction. The
Academic service now accepts a Queryable and joins an existing transaction;
there is no nested Pool transaction or concurrent query batch on that port.

Receipts contain identity and kind, never the paper body. Author/citation links
still create `object_relation_create` proposals through the canonical Knowledge
writer; only acceptance creates graph edges. No approval mapping is enabled.
