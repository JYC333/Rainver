# Skills, Tools And Workflows

| Concept | Meaning and authority |
|---|---|
| Skill | Procedural content read by a model. Imported original package files remain authoritative. |
| Tool / System Action | Code-owned, registered operation, gated on every invocation. |
| Workflow / pipeline | Server-enforced order, gates, checkpoints and retries that start Runs. |
| Official Optional Module | Product feature package with its own per-Space or per-user enablement. |

Rainver owns a Skill's provenance, risk review, scoped bindings and Runtime
Context Delivery authorization. It does not convert the package into a canonical
ability definition. `NormalizedSkill` is the parser and scan result, not a new
content authority. The Skill library lives in `server/src/modules/skills/`
and `/skills`; the legacy definitions, packs, conversion APIs and `/capabilities`
page are removed. Runtime Context checks explicit message selections against
effective Skill bindings. It resolves Role system Skills separately from the
Agent's configuration. Both use the same authorized Delivery path for reviewed
packages. Hosts materialize the original bytes. Declared tools, hooks, scripts,
dependencies and MCP servers install nothing and grant no permissions.

The required [Rainver Work Skill](../.agent/architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md#rainver-work-skill)
defines the work-surface contract in code, independently of library packages
and bindings. Auto Research's eight stage tags belong to its pipeline, not
the Skill library. Its future process shape is a separate decision.

## Built-in Role Skill

The original cleanup shipped no built-in product packages. Rainver now ships
one, `phd-opportunity-discovery`. The server syncs only the
[current shipped release](../.agent/architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md#builtin-package-source)
at startup for existing Spaces and during new Space creation. Each release
enters the library as `reviewed` without an import, Proposal or Skill binding.
Changed content requires a new release. Previously stored versions remain intact.

The `phd_application.assistant` Role includes the key by default in
`context_policy.system_resources.skills`. An authorized Agent configurer can
remove or restore it. The Run's pinned AgentVersion must list the key, and
the Agent's source Role must match the package's `agent_roles` allowlist.

Runtime Context checks [companion Agent admission](../.agent/modules/runtime-context.md#role-system-skills-and-data-packs)
and verifies the original files of the current shipped release in that Space
before delivery. The Run must identify an instructing person who can read the
active Project. The plugin must be enabled for that person and bound to that
Project. Ordinarily, the person must be allowed to use the Agent in the
Run's own active Room in that Project. If the Run has a conversation, the
person must also be in its audience. The sole exception to these Room and
audience checks is a recognized
[recurring PhD search](../.agent/architecture/OFFICIAL_OPTIONAL_MODULES.md#recurring-opportunity-search-and-reminders)
Run. The server then checks the active schedule's current slot, the
person's Project write access and the Agent's eligibility.

All releases of this [Role system Skill](../.agent/architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md#role-system-skills)
are Role-internal. You cannot enable them through Skill bindings or select
them with `/` or `@`. Existing bindings have no effect. The Skill grants no
tool, network or credential access.

## Diagnostic catalog

The server exposes three read-only views of its on-disk `catalog/`.

- `GET /api/v1/server/catalog` returns availability and counts.
- `GET /api/v1/server/catalog/capabilities` summarizes manifests in `catalog/capabilities/`.
- `GET /api/v1/server/catalog/agent-roles` lists Agent Role definitions.

These diagnostics grant no execution authority. The catalog is neither a
callable registry nor a marketplace. Rainver never executes capability
manifests. Session reflection writes a Memory proposal
through its own service rather than executing the `memory.reflect` manifest.

## Using the unified Skill library

Open **Skills** in the Agent navigation. Import a Skill from the global CLI
directories on a connected Host, GitHub, or a local file.
In the Files tab, drag in one Markdown (`.md`, up to 256 KiB) or ZIP
(`.zip`, up to 3 MiB) file, or click to choose it, then preview and confirm
the import. Markdown content is retained unchanged as `SKILL.md`; use ZIP
for a Skill with supporting files. A ZIP made with macOS Finder imports as
its Skill folder: `__MACOSX/`, AppleDouble `._*` and `.DS_Store` entries are
dropped.
The Local CLIs tab discovers Skills automatically after selecting an online Host;
choose a discovered Skill, preview it, then import. It needs no Project Folder. Preview first, then import that exact hash. By default, importing
files one Proposal that reviews the package and enables it: for the Space when
you are a Space owner or admin, otherwise only for you (only owners and admins
are offered the Space scope). Choose "Import only" to enable it later. If the
enabling request cannot be filed, the import is kept, its review alone is filed
and the dialog says what is left. Approve that Proposal directly in the Skill's
panel, or from Proposals, and the Skill appears in the `/` and `@` menus. Skill
review and scope Proposals need a Space owner or admin (or the Project owner for
a Project scope); a critical-risk package needs the owner. An unreviewed Skill in
the library can likewise be reviewed and enabled for the Space, yourself or an
Agent with one Proposal; Project scope is requested after review. While your
review is pending, asking for a different one points you to the pending one
instead. Binding changes also take effect through Proposals. A more specific
scope overrides a broader scope (Project, Agent, user, Space), including disablement.

In a direct or Room conversation, type `/` or `@` and choose a Skill. Its
`/Skill name` reference appears at the current input position, highlighted like
an `@Agent` mention, with the package version pinned separately. Backspace
removes the whole reference. Delete or change the reference to deselect; typing
a name alone does not select a package. Historical messages that predate inline
references keep their Skill chips. A Room's `@Agent` mention
continues to choose the recipient. All addressed recipients must have the Skill
enabled, so a Room menu lists only Skills enabled for everyone the message will
reach (the manager when nobody is named). You can explicitly select up to four
distinct Skills per turn without adding text. History and retries retain the
selected version. When another Room member retries your turn, your selection
must still be enabled for each recipient or the retry is refused. To update
an imported Skill, import and review a new package.

Limits: 200 files, 256 KiB per file, 2 MiB total; ZIP input up to 3 MiB. Original
text and binary files are retained. Inventory-only older packages need reimport.
Local CLI import follows the Host's folder-read policy and omits forbidden paths,
symlinks and dependency directories. Arbitrary website/registry acquisition is
not available. Hooks and dependencies are not installed automatically; existing
runtime permissions continue to apply. Daemon 0.4.3 introduced owner-authorized
global CLI Skill scanning and reading. At `hello`, the server enforces the
current minimum defined by
[`MIN_HOST_DAEMON_VERSION`](../server/src/modules/hosts/daemonCompatibility.ts).

API and storage details:
[Skill, Tool and Workflow architecture](../.agent/architecture/CAPABILITY_WORKFLOW_SKILL_SYSTEM.md).
