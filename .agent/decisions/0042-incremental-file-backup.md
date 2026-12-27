# ADR 0042 — Incremental file backup

Date: 2026-12-24

Status: accepted and in effect. Built by work package 1.2b of the
[reading, files and annotation plan](../plans/reading-files-annotation-plan.md)
in `server/src/modules/backups/` and `ops/scripts/system/`. How to use it is in
[Backup and Restore](../../docs/BACKUP_AND_RESTORE.md); the procedure is in the
[file storage design](../plans/file-storage-design.md#11-backup-and-restore).

## Context

`BackupService` and `ops/scripts/system/backup.sh` both copied `storage/` in full
to a temporary directory and compressed it into every archive. With seven
retained archives a stored file existed eight times on disk, and each run needed
free space for another copy. That does not hold once files have no fixed size
limit.

## Decision

1. **Files under `storage/` are backed up as objects.** An archive holds the
   database dump, the other directories and a manifest of every file under
   `storage/` with its size and SHA-256. The bytes are kept once in
   `backups/objects/`, named by hash, and shared by all archives.
2. **The dump is taken first, then the files.** The list of files to capture is read in
   the snapshot the dump uses. No stored object is removed while a backup holds its
   lock, so everything the dump refers to is still there to copy, however long that
   takes. A backup that cannot capture a referenced file with its recorded size and hash fails, and asks for
   that file to be checked first, so that a file really lost is marked and does not stop the
   next backup. A missing cover is only a warning. Files kept outside the
   directories a backup covers are named in a warning, as they are in no backup today.
3. **Restore proves before it changes anything.** Every object the manifest names
   must be present with the right size and hash before the existing preflight may
   finish. The database and directory switch stays as it is.
4. **Objects are removed only when no retained archive names them.** If any
   retained archive cannot be read, nothing is removed. A self-contained archive names none.
5. **A self-contained archive stays available.** `rainver-backup.v1` remains the
   format of a complete archive, for moving a backup off the machine.
   `rainver-backup.v2` is the incremental one, written only beside its objects. An
   archive written to another directory is always self-contained. Both are written under the
   same lock, from the same snapshot and with the same check. Restore accepts both.
6. **One implementation writes backups.** The offline script runs the server
   image's backup command instead of keeping its own copy of the procedure. The backup
   lock therefore also holds between containers. It is a kernel lock on a file in the backup
   directory, which ends with its holder, so no lock is ever judged stale and taken over.

## Alternatives rejected

- **restic, Borg or Kopia.** They are mature, and would add a binary to the server
  image and to every restore machine, plus a repository password that itself
  needs a backup. Restore would still need its own checks and atomic switch. This
  is a judgement from the integration cost; none was prototyped.
- **Hard links into the live store.** They cost no space and share the damage: a
  corrupted live file is the backup.
- **`rsync --link-dest` snapshots.** They need another tool in the image and lose
  the single checked archive that restore relies on.
- **A lock file that is taken over when it looks abandoned.** Built first. Between the check and the
  removal of a stale file another process can have taken the lock, so two could hold it, and a
  recreated container kept backups waiting for up to a day.

## Consequences

- Server and offline script need `flock` (util-linux), which the server image has, and the backup directory
  must be on a file system of one machine that supports it.
- Manual and offline archives are kept until someone deletes them, and so are the
  objects they name.
- An incremental archive alone is not a backup. Copying one off the machine
  without `backups/objects/` loses the files, so the runbook must say which form
  to copy.
- An archive that is moved out of `backups/` gives up its objects there.
- An object that a disk damages without changing its size is noticed when its file is read
  again, within 30 days, or by a restore, an offline backup or `verify-restore.sh --content`.
- The offline script needs a server image that has the backup command, and takes the database
  from `BACKUP_DATABASE_URL` like the server.
- Files that change in place are still handled: they get a new hash and object.
- The first backup after the change copies everything once.
