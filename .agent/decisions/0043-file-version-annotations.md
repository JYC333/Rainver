# ADR 0043 — Annotations on a file version

Date: 2026-12-24

Status: accepted; the server part is implemented, the viewer shows none of it yet. It belongs to step 2 of the
[reading, files and annotation plan](../plans/reading-files-annotation-plan.md).
Contracts, measurements and packages are in the
[PDF annotation design](../plans/pdf-annotation-design.md).

## Context

Reader annotations name a text document by type and id and anchor to its extracted
text. A PDF needs positions on the page, and must work without any text. The plan
binds each PDF annotation to one version of a file, keeps existing text annotations
where they are, reuses visibility and comment threads, and wants both kinds in one
reading note. [ADR 0041](0041-shared-file-authority.md) gives files immutable versions
and leaves every read decision to the place that uses the file.

## Decision

1. **One annotation table.** `reader_annotations` gains the document type
   `file_version`. `document_id` stays the only name of the document. A generated
   column derived from it carries the foreign key to `file_versions`. The `reader`
   module stays the only writer of annotation content. `contentAccess` keeps writing the
   visibility columns, under decision 6.
2. **The anchor holds geometry and evidence.** Rectangles in unrotated PDF user space
   are what is drawn. The raw page text of the selection, its offsets, its context and
   the text engine's version are kept as evidence for repair and later proof. Existing
   text anchors keep their own format; `format` tells them apart.
3. **The server computes the order**: page, text offset, distance from the top.
4. **The file's use decides access.** The Reader's document gate asks the `files`
   facade whether some active use shows this exact version and lets this person read it
   in full now. It always asks for the person alone, without Space oversight, for reading
   as for writing. An annotation adds its own visibility on top and can never replace that
   answer, and neither can a Space role or oversight. Behind the gate, oversight applies to
   reading other people's annotations as it does for text annotations.
5. **Annotations never move.** A new version starts without them, and no code rewrites
   their target. Trashing a file hides them because the gate fails; purging the file
   removes them; formal notes stay.
6. **Sharing has two states** on a file version: private, or readable by the members of
   the Project that holds the file. Sharing requires that the same version is shared
   there, in full. The `reader` module registers a guard with the access service, which runs
   the document gate, the author check and this rule wherever that service decides about or
   changes a single annotation.
7. **One document note.** The private Note bound to a document is shared by its text and
   by all versions of its file. It is bound to the file as well as to the item, so it
   outlives the removal of either use. It is not an annotation.
8. **Native selection in the first version**, measured with the PDF's own fonts.
   Character-level selection may replace it later and would write the same anchor.

## Alternatives rejected

| Alternative | Why not |
| --- | --- |
| A separate table for PDF annotations | It needs its own threads, access resource, writer, model gate and lists. Reading notes would join two authorities for one idea |
| Keeping `source_snapshot` as the target of a PDF annotation | Project documents have no snapshot, and one file may be used in several places |
| Writing annotations into the PDF | It changes the version's bytes and cannot hold visibility or comments |
| A text anchor for everything | It cannot hold an area or a scan |
| Rectangles alone | They cannot be repaired, or proven before a model reads the quote |
| Page fractions or viewer pixels | They depend on the crop box or the viewer |
| Letting oversight open the document gate, as it opens the pages | Annotations are private notes about a document. An owner who was never given the document would read what its members write on it |
| Moving annotations to a new version automatically | Ruled out by the plan; a wrong guess would be silent |

## Consequences

- The previous build can run on the migrated database. It never reads the new rows and
  refuses the new type.
- Every existing consumer of the table must state what it does with a file version. A
  test fixes the list of consumers.
- The access service gets one guard per resource type. Today it can widen an annotation
  beyond its document, for an administrator too, and only the document gate hides it. For
  text annotations that remains.
- The list of document types whose Reader data a model may not receive names refusals, so
  `file_version` must join it in the change that makes the type readable. PDF quotes stay
  out of model context until the server proves them from the file.
- An owner or admin who reads a PDF only by oversight sees its pages and no annotations, and
  cannot make any.
- The Reader depends on six calls of the `files` facade: a read, a shared lock, a version
  list, two lookups and the purge registration.
- Narrowing a shared annotation does not lock consuming Runs, because none can exist while
  quotes are withheld from models. The change that releases them must add that lock first.
- The purge of a file depends on the Reader's registered cleanup.
- Accuracy depends on pdf.js's text content. An upgrade must pass the geometry tests. The
  first measurements were made outside Rainver's viewer and are repeated in it before the
  engine is built.
