"""ops/scripts/system/backup.sh with a fake `docker`: no container or database is touched.

The fake runs what the server image's backup command would write, so the
script's own part is under test: which archive it asks for, who may run it,
where it looks for the archive, and the check that a restore would make.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("backup.sh")
FAKE_DOCKER = """#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$*" in
  *"image inspect"*) printf '%040d\\n' 1 ;;
  *"ps --services --all"*) [[ -z "${FAKE_ACTIVE:-}" ]] || printf 'server\\n' ;;
  *"ps --services"*) printf 'postgres\\n' ;;
  *" run "*)
    [[ -z "${FAKE_BACKUP_FAIL:-}" ]] || { echo "ERROR: stored files are missing" >&2; exit 1; }
    target="$RAINVER_ROOT/$FAKE_MODE/${FAKE_BACKUPS:-backups}"
    for ((i = 1; i <= $#; i++)); do [[ "${!i}" != *:/backup-output ]] || target="${!i%:/backup-output}"; done
    mkdir -p "$target"
    cp "$FAKE_ARCHIVE" "$target/system-20260101-000000.tar.gz"
    printf 'something else\\n/anywhere/system-20260101-000000.tar.gz\\n' ;;
esac
exit 0
"""


class BackupScriptTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for mode in ("test", "prod"):
            (self.root / mode).mkdir()
            (self.root / mode / ".env").write_text("POSTGRES_USER=rainver\nPOSTGRES_DB=rainver\n")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for name, body in (("docker", FAKE_DOCKER), ("sleep", "#!/bin/sh\nexit 0\n")):
            (bin_dir / name).write_text(body)
            (bin_dir / name).chmod(0o700)
        self.log = self.root / "docker.log"
        self.archive = self.root / "fixture.tar.gz"
        self.pack({"backup_manifest.json": '{"backup_format": "rainver-backup.v1", "warnings": ["one file is elsewhere"]}'})
        self.environment = {
            "RAINVER_ROOT": str(self.root), "HOME": str(self.root), "TMPDIR": str(self.root), "PATH": f"{bin_dir}:/usr/bin:/bin",
            "FAKE_LOG": str(self.log), "FAKE_ARCHIVE": str(self.archive),
        }

    def pack(self, files: dict[str, str]) -> None:
        with tempfile.TemporaryDirectory() as directory:
            for name, content in files.items():
                (Path(directory) / name).write_text(content)
            subprocess.run(["tar", "-czf", self.archive, "-C", directory, "."], check=True)

    def back_up(self, *options: str, mode: str = "test", **extra: str) -> tuple[subprocess.CompletedProcess[str], str]:
        self.log.write_text("")
        result = subprocess.run(["bash", str(SCRIPT), "--mode", mode, *options], env={**self.environment, "FAKE_MODE": mode, **extra},
                                text=True, capture_output=True, timeout=60)
        run = [line for line in self.log.read_text().splitlines() if " run " in line]
        return result, run[0] if run else ""

    def test_asks_for_the_archive_the_options_mean(self) -> None:
        output = self.root / "elsewhere"
        for options, asked, absent in (
            ((), "\n", "--self-contained"),
            (("--self-contained", "--include-logs"), " --self-contained --include-logs\n", "--output"),
            (("--output", str(output)), " --output /backup-output\n", "--self-contained"),
        ):
            if os.geteuid() == 0 and "--output" in options:
                continue  # Refused as root.
            with self.subTest(options=options):
                result, _ = self.back_up(*options)
                self.assertEqual(result.returncode, 0, result.stderr)
                log = self.log.read_text()
                self.assertIn(f"cli.js \"$@\" sh{asked}", log)
                self.assertNotIn(absent, log)
                self.assertIn("WARNING: one file is elsewhere", result.stderr)
        if os.geteuid() != 0:
            self.assertEqual([path.name for path in output.iterdir()], ["system-20260101-000000.tar.gz"])

    def test_uses_the_pinned_production_image_without_pulling(self) -> None:
        result, run = self.back_up(mode="prod", RAINVER_IMAGE_TAG=f"sha-{1:040d}")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("--no-deps --pull never server", run)

    def test_running_services_stop_it_unless_forced(self) -> None:
        result, run = self.back_up(FAKE_ACTIVE="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(run, "")
        result, _ = self.back_up("--force-running", FAKE_ACTIVE="1")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_looks_for_the_archive_where_the_server_writes_it_or_refuses(self) -> None:
        settings = self.root / "test" / ".server.env"
        settings.write_text("BACKUP_ROOT=/rainver/kept/archives\n")
        result, _ = self.back_up(FAKE_BACKUPS="kept/archives")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"done: {self.root}/test/kept/archives/system-20260101-000000.tar.gz", result.stdout)
        for elsewhere in ("/mnt/backups", "backups", "/rainver", "/rainver/", "/rainver/.", "/rainver/./", "/rainver//", "/rainver/../mnt"):
            for options in ((), ("--output", str(self.root / "elsewhere"))):
                with self.subTest(elsewhere=elsewhere, options=options):
                    settings.write_text(f"BACKUP_ROOT={elsewhere}\n")
                    result, run = self.back_up(*options)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("BACKUP_ROOT is", result.stderr)
                    self.assertEqual(run, "")

    @unittest.skipIf(os.geteuid() == 0, "root owns every data root here")
    def test_refuses_whoever_would_leave_files_the_server_cannot_use(self) -> None:
        # A data root of another user: nothing may be written there, and nothing is asked of Docker.
        (self.root / "dev").symlink_to("/usr")
        result, _ = self.back_up(mode="dev")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("run this as the owner", result.stderr)
        identity = self.root / "bin" / "id"
        identity.write_text("#!/bin/sh\necho 0\n")
        identity.chmod(0o700)
        result, _ = self.back_up("--output", str(self.root / "elsewhere"), mode="dev")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("locks the server out", result.stderr)
        self.assertEqual(self.log.read_text(), "")
        self.assertFalse((self.root / "elsewhere").exists())
        # Nor when root owns the data root or can use it: the rule asks who runs it.
        result, run = self.back_up("--output", str(self.root / "elsewhere"))
        self.assertIn("refused as root", result.stderr)
        self.assertEqual(run, "")
        # Without --output the container writes as the image's own user, so root may.
        for options in ((), ("--self-contained",)):
            with self.subTest(options=options):
                result, run = self.back_up(*options)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotEqual(run, "")
                self.assertNotIn("--user", run)

    def test_reports_a_failed_backup_and_sets_an_archive_aside_that_cannot_be_restored(self) -> None:
        result, _ = self.back_up(FAKE_BACKUP_FAIL="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("stored files are missing", result.stderr)
        self.assertIn("no archive was written", result.stderr)
        for manifest, message in (
            ('{"backup_format": "rainver-backup.v2"}', "missing storage.manifest.jsonl"),
            ('{"backup_format": "rainver-backup.v3"}', "unknown backup format 'rainver-backup.v3'"),
            ("{}", "unknown backup format ''"),
        ):
            with self.subTest(manifest=manifest):
                self.pack({"backup_manifest.json": manifest})
                result, _ = self.back_up()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
                self.assertEqual([path.name for path in (self.root / "test" / "backups").iterdir()], ["system-20260101-000000.tar.gz.unverified"])


if __name__ == "__main__":
    unittest.main()
