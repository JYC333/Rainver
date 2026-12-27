#!/usr/bin/env python3
"""The two backup formats, for restore.sh and the self-check of backup.sh.

A `rainver-backup.v1` archive holds every file. A `rainver-backup.v2` archive
names the files under `storage/` in `storage.manifest.jsonl`; their bytes are
in `objects/<first two>/<sha256>` beside it, shared with other archives.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import posixpath
import re
import shutil
import stat
import sys
from dataclasses import dataclass

from safe_extract import safe_extract

SELF_CONTAINED = "rainver-backup.v1"
INCREMENTAL = "rainver-backup.v2"
MANIFEST = "backup_manifest.json"
STORAGE_MANIFEST = "storage.manifest.jsonl"
ROOTS = {"db", "artifacts", "config", "workspaces", "logs", MANIFEST}
CHUNK = 1024 * 1024


class ArchiveError(Exception):
    pass


@dataclass(frozen=True)
class Entry:
    path: str
    size: int
    mtime_ns: int
    mode: int
    sha256: str


def extract(archive: str, destination: str) -> str:
    """Unpacks either format into an empty directory and returns which one it is."""
    safe_extract(archive, destination, ROOTS | {"storage", STORAGE_MANIFEST})
    root = pathlib.Path(destination)
    try:
        manifest = json.loads((root / MANIFEST).read_text("utf-8"))
    except FileNotFoundError:
        raise ArchiveError(f"archive is missing {MANIFEST}") from None
    except ValueError:
        raise ArchiveError(f"{MANIFEST} is not valid JSON") from None
    backup_format = manifest.get("backup_format") if isinstance(manifest, dict) else None
    unexpected = "storage" if backup_format == INCREMENTAL else STORAGE_MANIFEST
    if (root / unexpected).exists():
        raise ArchiveError(f"unexpected archive path: {unexpected}")
    if backup_format == INCREMENTAL:
        entries(destination)
    return backup_format or ""


def entries(staging: str) -> list[Entry]:
    """The files a v2 archive names; refuses a manifest that is cut short or names an unsafe path."""
    root = pathlib.Path(staging)
    try:
        content = (root / STORAGE_MANIFEST).read_bytes()
    except FileNotFoundError:
        raise ArchiveError(f"archive is missing {STORAGE_MANIFEST}") from None
    expected = json.loads((root / MANIFEST).read_text("utf-8")).get("storage") or {}
    if hashlib.sha256(content).hexdigest() != expected.get("manifest_sha256"):
        raise ArchiveError(f"{STORAGE_MANIFEST} is incomplete or was changed")
    found: list[Entry] = []
    paths: set[str] = set()
    # Only a newline ends a line: a name may hold U+2028 or another character that `splitlines` breaks at.
    for line in filter(None, content.decode("utf-8").split("\n")):
        try:
            row = json.loads(line)
            entry = Entry(row["path"], row["size"], int(row["mtime_ns"]), row["mode"], row["sha256"])
        except (ValueError, KeyError, TypeError):
            raise ArchiveError(f"{STORAGE_MANIFEST} has a line that cannot be read") from None
        parts = entry.path.split("/") if isinstance(entry.path, str) else []
        if (len(parts) < 2 or parts[0] != "storage" or ".." in parts or "\0" in entry.path or "\\" in entry.path
                or posixpath.normpath(entry.path) != entry.path):
            raise ArchiveError(f"unsafe path in {STORAGE_MANIFEST}: {entry.path!r}")
        if entry.path in paths:
            raise ArchiveError(f"{STORAGE_MANIFEST} names a path twice: {entry.path!r}")
        if (type(entry.size) is not int or entry.size < 0 or type(entry.mode) is not int or entry.mode & ~0o777
                or not isinstance(entry.sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", entry.sha256)):
            raise ArchiveError(f"{STORAGE_MANIFEST} describes {entry.path!r} wrongly")
        paths.add(entry.path)
        found.append(entry)
    for path in paths:
        parent = posixpath.dirname(path)
        while parent:
            if parent in paths:
                raise ArchiveError(f"{STORAGE_MANIFEST} names a file inside the file {parent!r}")
            parent = posixpath.dirname(parent)
    return found


def open_object(objects: str, sha256: str) -> int:
    """Opens an object without following a link in `objects` or waiting for what is not a file."""
    shard = os.open(os.path.join(objects, sha256[:2]), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        found = os.open(sha256, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=shard)
    finally:
        os.close(shard)
    if not stat.S_ISREG(os.fstat(found).st_mode):
        os.close(found)
        raise ArchiveError(f"object {sha256} is not a file")
    return found


def read_object(objects: str, entry: Entry, output=None) -> None:
    """Reads an object in full, into `output` when given, and refuses one that is not what its entry says."""
    digest = hashlib.sha256()
    size = 0
    try:
        with os.fdopen(open_object(objects, entry.sha256), "rb") as source:
            while chunk := source.read(CHUNK):
                digest.update(chunk)
                size += len(chunk)
                if output:
                    output.write(chunk)
    except FileNotFoundError:
        raise ArchiveError(f"missing object {entry.sha256} of {entry.path!r}") from None
    if size != entry.size or digest.hexdigest() != entry.sha256:
        raise ArchiveError(f"damaged object {entry.sha256} of {entry.path!r}")


def check(staging: str, objects: str, target: str | None = None) -> int:
    """Every object is there with the right content, and `target` has room for the files. Returns how many files there are."""
    named = entries(staging)
    if target:
        needed, free = sum(entry.size for entry in named), shutil.disk_usage(target).free
        if needed > free:
            raise ArchiveError(f"not enough free space in {target}: the files need {needed} bytes, {free} are free")
    problems = 0
    for entry in {(entry.sha256, entry.size): entry for entry in named}.values():
        try:
            read_object(objects, entry)
        except (ArchiveError, OSError) as error:
            problems += 1
            if problems <= 20:
                print(f"ERROR: {error if isinstance(error, ArchiveError) else f'object of {entry.path!r} cannot be read: {error}'}", file=sys.stderr)
    if problems:
        raise ArchiveError(f"{problems} object(s) in {objects} are missing or damaged")
    return len(named)


def build(staging: str, objects: str, destination: str) -> None:
    """Writes the `storage/` tree into the empty directory `destination`, with the times and modes of its files."""
    root = pathlib.Path(destination)
    for entry in entries(staging):
        path = root.joinpath(*entry.path.split("/")[1:])
        parents = [parent for parent in path.parents if parent.is_relative_to(root)]
        for parent in reversed(parents):
            parent.mkdir(mode=0o700, exist_ok=True)
        with open(path, "xb") as output:
            read_object(objects, entry, output)
        path.chmod(entry.mode)
        os.utime(path, ns=(entry.mtime_ns, entry.mtime_ns))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser("extract", help="unpack an archive and print its format")
    command.add_argument("archive")
    command.add_argument("destination")
    command = commands.add_parser("check", help="read every object an unpacked v2 archive names, and print how many files it has")
    command.add_argument("staging")
    command.add_argument("objects")
    command.add_argument("--target", help="a directory whose file system must have room for the files")
    command = commands.add_parser("build", help="write the storage directory of an unpacked v2 archive")
    command.add_argument("staging")
    command.add_argument("objects")
    command.add_argument("destination")
    args = parser.parse_args()
    try:
        if args.command == "extract":
            print(extract(args.archive, args.destination))
        elif args.command == "check":
            print(check(args.staging, args.objects, args.target))
        else:
            build(args.staging, args.objects, args.destination)
    except (ArchiveError, ValueError, OSError) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
