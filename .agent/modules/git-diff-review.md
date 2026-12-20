# Module: Git Diff Review

## Status
**READS ONLY** — Files & Code under `projectFolders` serves git status and
git diff. There is no DiffReview record, annotation, or approve-to-commit
workflow.

## Current fact
- Routes live on `projectFolders` (tree, file, git status, git diff),
  including remote Locations via `hosts` / `@rainver/folder-read`.
- Code-patch apply and rollback go through accepted `code_patch` proposals
  and `code_patch_snapshots`, not a git-commit review page.
- A conversation request group's default-collapsed Changes summary can show
  workspace batch states such as unsaved, saved, merged, and kept without
  merging, along with recorded Run diffs. Eligible saved batches offer a merge
  request through the [workspace integration flow](project-files.md#agent-verification-and-conflict-repair).
  Recorded diffs are read-only `remote_diff` Artifacts looked up by Run for both
  managed-workspace and registered-Location Host Runs. The Files & Code link
  opens the Project's current Folder view.

## Related Modules
- [project-files.md](project-files.md)
- [proposals.md](proposals.md)
