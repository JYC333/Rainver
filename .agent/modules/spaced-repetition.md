# Module: Spaced Repetition

## Current fact
- Schema: `cards`, `card_review_states`, `card_reviews` in
  `server/src/db/schema/cards.ts`. No server module and no runtime SQL.
- Open **Cards** from the Knowledge header's section switcher (`/knowledge/cards`).
  `KnowledgeCardsPanel` shows “Cards are coming soon” with no card list or review
  controls.
  Standalone `/cards` is registered `enabled: false`, `visible: false`.
- A separate `learning` HTTP module exists; the web client does not call
  `learningApi`. Project `/learning` redirects to Pulse.

## Learning core commands

The separate Learning module retains POST objectives, items and item review as
`learning.objective.create`, `learning.item.create`, and `learning.item.review`.
They are keyed human commands with strict protocol schemas and typed clients.
LearningService's actual writers join `withQueryableTransaction`; admission
uses the existing Source release closure to discover and lock all destination,
objective, Knowledge Project/share/Folder/grant dependencies before person and
roots, and refuses scope drift. Creation retains Project writer and current
shared-Knowledge read/version authority; mastery remains private per person
under current Project read authority. Domain state, required audit and receipt
commit together. Cached results recheck those same current authorities and
never increment mastery again. No Card scheduler or active Memory writer is
introduced.

## Learning reads

`GET /api/v1/learning/objectives` and
`GET /api/v1/projects/:projectId/learning-objectives` use the same read as the
Web personal Assistant. The Space list includes Space-wide objectives and
objectives in readable Projects. An explicitly selected Project must itself
be readable. Model delivery uses the existing Space release gate and records
the objective and its Project, when present.

`GET /api/v1/learning/items` and `GET /api/v1/projects/:projectId/learning-items`
share the item list, including the optional objective filter. A model row
carries the item, its Project and objective where present, and the Knowledge
anchor from the version stored on the item. The anchor must still match that
version, be fully readable by the person, and pass Source read and destination
consent. The HTTP routes return Learning items under the person's current read
access. The Web personal Assistant can call these catalog entries through
`personal.account.read`. When the conversation loads, the browser read card
re-runs the read as the conversation owner only for reads with a retained
selector that did not continue a model page. The generic renderer omits
Learning item prompts and answers.

Reuse / Dependency Check. The catalog entries reuse `LearningService` list
methods, the Project ACL, shared Source lineage release, and the person-read
route helper.
