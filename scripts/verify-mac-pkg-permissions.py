#!/usr/bin/env python3
"""Fail-closed permission gate for DeskCode's *final flat* macOS .pkg.

Python >= 3.9; no Python dependencies. Never installs, executes package scripts,
extracts a payload to the filesystem, follows host symlinks, chmods, or chowns.
Linux: pass --lsbom /path/to/bomutils/build/bin/lsbom (the project's existing
.cache/bomutils-0.2/build/bin/lsbom works). macOS: /usr/bin/lsbom is preferred;
--native-expand additionally cross-checks extraction using /usr/sbin/pkgutil.

Supported: one component, /Applications, one .app, XAR v1 (raw/zlib members),
gzip or raw odc/newc CPIO. pbzx, binary CPIO, hard-linked regular files, special
files, AppleDouble metadata and ambiguous/escaping paths fail closed. This is
intentionally a project-specific gate, not a general macOS Installer emulator.
Adapt layout with --app, --pty-scope and --arch; unsupported package formats
need a reviewed parser, NOT a 'skip BOM' or 'ignore permissions' switch.

Policy applies to BOTH Payload and Bom: uid=0; gid=0 or 80; no group/other
write or special mode bits on real files/directories; group AND others can read
every regular file and read/search every directory (admin users may match gid
80 rather than use other bits). Declared executable files, the
Info.plist CFBundleExecutable, and spawn-helper must be executable by others.
Required PTY manifests/entrypoints/native addon must exist outside ASAR.
Ancestors (including symlink targets) are checked, not just leaf mode bits.
Symlink modes are not Unix access controls: never require chmod(0755) on them;
compare type/owner/target, resolve inside the .app, reject cycles/dangling links.

Exit codes: 0 = checked and passed; 1 = policy/BOM disagreement; 2 = cannot
complete inspection (missing tools, malformed/unsupported input, etc.). CI must
accept ONLY 0. Neither nonzero status is a warning. --json emits one JSON object.

Scope: archive metadata only. Root ownership is REQUIRED at packaging time,
even when a production postinstall deliberately hands the app to a console
user for self-updates. No reliance on postinstall to repair bad archive modes.
Does not attest installed ACLs/xattrs, target-volume / or /Applications modes,
TCC, Gatekeeper, notarization, code signatures, or actual PTY execution. Run a
separate clean-account install/runtime test on macOS. Scripts are not executed
or statically certified and can change the installed state after this gate.

Examples:
  python3 scripts/verify-mac-pkg-permissions.py release/preview/Example.pkg \
    --lsbom .cache/bomutils-0.2/build/bin/lsbom
  python3 scripts/verify-mac-pkg-permissions.py /tmp/new.pkg --native-expand
  python3 scripts/test-verify-mac-pkg-permissions.py
"""

import argparse
from collections import deque
from dataclasses import dataclass
import gzip
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zlib


class InspectionError(Exception):
    """Inspection is incomplete; never convert this to PASS."""


def require(condition, message):
    if not condition:
        raise InspectionError(message)


def clean_text(value, label):
    require(isinstance(value, str) and bool(value), f"{label}: empty/non-string")
    require(not any(ord(c) < 32 or ord(c) == 127 for c in value),
            f"{label}: control characters")
    require("\\" not in value, f"{label}: backslash is unsupported")
    return value


def archive_path(value):
    clean_text(value, "archive path")
    if value == "." or value == "./":
        return "."
    if value.startswith("./"):
        value = value[2:]
    value = value.rstrip("/")
    require(value and not value.startswith("/"), "absolute/empty archive path")
    require(all(p not in ("", ".", "..") for p in value.split("/")),
            f"unsafe/ambiguous archive path: {value!r}")
    return value


def parse_xml(data, label):
    require(b"<!DOCTYPE" not in data.upper() and b"<!ENTITY" not in data.upper(),
            f"{label}: DTD/entities unsupported")
    try:
        return ET.fromstring(data)
    except ET.ParseError as exc:
        raise InspectionError(f"{label}: invalid XML: {exc}") from exc


def number(text, base, label):
    pattern = r"[0-7]+" if base == 8 else r"[0-9]+" if base == 10 else r"[0-9a-fA-F]+"
    require(isinstance(text, str) and re.fullmatch(pattern, text) is not None,
            f"{label}: invalid base-{base} integer {text!r}")
    return int(text, base)


class Xar:
    """Read checked members to private scratch files, never extract archive paths."""

    def __init__(self, path):
        self.path = Path(path)
        require(stat.S_ISREG(self.path.lstat().st_mode), "input must be a regular .pkg file")
        self.size = self.path.stat().st_size
        with self.path.open("rb") as stream:
            header = stream.read(28)
            require(len(header) == 28, "truncated XAR header")
            magic, hsize, version, zlen, rawlen, algorithm = struct.unpack(">IHHQQI", header)
            require(magic == 0x78617221 and hsize == 28 and version == 1,
                    "unsupported XAR header/version")
            require(0 < zlen <= 32 * 1024**2 and 0 < rawlen <= 32 * 1024**2,
                    "XAR TOC exceeds 32 MiB or is empty")
            compressed = stream.read(zlen)
            require(len(compressed) == zlen, "truncated XAR TOC")
        dec = zlib.decompressobj()
        raw = dec.decompress(compressed, rawlen + 1)
        require(dec.eof and not dec.unused_data and not dec.unconsumed_tail
                and len(raw) == rawlen, "invalid XAR TOC compression/length")
        root = parse_xml(raw, "XAR TOC")
        require(root.tag == "xar" and len(root.findall("toc")) == 1, "invalid XAR TOC root")
        toc = root.find("toc")
        checksum = toc.find("checksum")
        algs = {1: "sha1", 2: "md5", 3: "sha256", 4: "sha512"}
        require(algorithm in algs and checksum is not None, "XAR TOC checksum required")
        alg = algs[algorithm]
        require(checksum.get("style") == alg, "XAR TOC checksum algorithm mismatch")
        self.heap = hsize + zlen
        off = number(checksum.findtext("offset"), 10, "TOC checksum offset")
        size = number(checksum.findtext("size"), 10, "TOC checksum size")
        digest = hashlib.new(alg, compressed).digest()
        require(size == len(digest), "XAR TOC checksum size mismatch")
        with self.path.open("rb") as stream:
            stream.seek(self.heap + off)
            require(stream.read(size) == digest, "XAR TOC checksum mismatch")
        self.members = {}

        def visit(parent, prefix=""):
            for node in parent.findall("file"):
                name = clean_text(node.findtext("name"), "XAR name")
                require("/" not in name and name not in (".", ".."), "unsafe XAR name")
                full = f"{prefix}/{name}" if prefix else name
                require(full not in self.members, f"duplicate XAR member: {full}")
                kind = node.findtext("type")
                require(kind in ("file", "directory"), f"unsupported XAR type: {full}: {kind}")
                require(node.find("ea") is None, f"unsupported XAR extended attributes: {full}")
                self.members[full] = node
                if kind == "directory":
                    require(node.find("data") is None, "XAR directory with data")
                    visit(node, full)
                else:
                    require(not node.findall("file"), "XAR file with children")
        visit(toc)
        require(self.members, "empty XAR archive")

    def copy(self, member, output):
        node = self.members.get(member)
        require(node is not None and node.findtext("type") == "file", f"missing XAR file: {member}")
        data = node.find("data")
        require(data is not None, f"missing XAR data: {member}")
        offset = number(data.findtext("offset"), 10, "XAR offset")
        length = number(data.findtext("length"), 10, "XAR archived length")
        size = number(data.findtext("size"), 10, "XAR extracted size")
        require(self.heap + offset + length <= self.size and size <= 8 * 1024**3,
                f"XAR member out of bounds/too large: {member}")
        encoding = data.find("encoding")
        style = encoding.get("style") if encoding is not None else None
        require(style in ("application/octet-stream", "application/x-gzip"),
                f"unsupported XAR encoding {style!r}: {member}")
        hashes = []
        for label in ("archived-checksum", "extracted-checksum"):
            item = data.find(label)
            require(item is not None and item.get("style") in ("sha1", "sha256", "sha512", "md5"),
                    f"required/unsupported XAR {label}: {member}")
            hashes.append((hashlib.new(item.get("style")), (item.text or "").strip().lower()))
        dec = zlib.decompressobj(47) if style == "application/x-gzip" else None
        written = 0
        with self.path.open("rb") as source, Path(output).open("wb") as dest:
            source.seek(self.heap + offset)
            left = length
            while left:
                block = source.read(min(left, 1024**2))
                require(block, f"truncated XAR member: {member}")
                left -= len(block)
                hashes[0][0].update(block)
                block = dec.decompress(block, size - written + 1) if dec else block
                written += len(block)
                require(written <= size and (not dec or not dec.unconsumed_tail),
                        f"XAR member decompression overflow: {member}")
                hashes[1][0].update(block)
                dest.write(block)
        require(written == size and (not dec or (dec.eof and not dec.unused_data)),
                f"XAR member decompression/size mismatch: {member}")
        for computed, expected in hashes:
            require(computed.hexdigest() == expected, f"XAR member checksum mismatch: {member}")


@dataclass
class Entry:
    path: str
    mode: int
    uid: int
    gid: int
    size: int = 0
    target: str = ""
    data: bytes = b""

    @property
    def kind(self):
        return stat.S_IFMT(self.mode)

    def describe(self):
        return f"{self.path} mode={self.mode & 0o7777:04o} uid={self.uid} gid={self.gid}"


def read_cpio(path, capture=(), max_bytes=4 * 1024**3):
    """Metadata-only parser. Preserve symlinks as data, never host filesystem links."""
    entries = {}
    consumed = 0
    capture = set(capture)
    with Path(path).open("rb") as raw:
        magic = raw.read(6)
        raw.seek(0)
        require(not magic.startswith(b"pbzx"), "pbzx payload unsupported; inspection cannot PASS")
        stream = gzip.GzipFile(fileobj=raw) if magic.startswith(b"\x1f\x8b") else raw

        def read_exact(count):
            nonlocal consumed
            consumed += count
            require(consumed <= max_bytes, "CPIO uncompressed byte limit exceeded")
            value = stream.read(count)
            require(len(value) == count, "truncated CPIO data/header")
            return value

        while True:
            magic = read_exact(6)
            require(magic in (b"070707", b"070701"),
                    f"unsupported CPIO magic {magic!r} (supports odc/newc, no CRC variant)")
            newc = magic == b"070701"
            if newc:
                header = read_exact(104).decode("ascii")
                v = [number(header[i:i+8], 16, "newc field") for i in range(0, 104, 8)]
                ino, mode, uid, gid, links, mtime, size, dev1, dev2, rdev1, rdev2, namesize, check = v
                require(check == 0, "unexpected newc checksum")
            else:
                header = read_exact(70).decode("ascii")
                widths = (6, 6, 6, 6, 6, 6, 6, 11, 6, 11)
                fields, pos = [], 0
                for width in widths:
                    fields.append(number(header[pos:pos+width], 8, "odc field"))
                    pos += width
                dev1, ino, mode, uid, gid, links, rdev1, mtime, namesize, size = fields
            require(1 <= namesize <= 65536 and size <= max_bytes, "CPIO path/file too large")
            name = read_exact(namesize)
            require(name.endswith(b"\0") and b"\0" not in name[:-1], "invalid CPIO name termination")
            name = name[:-1].decode("utf-8")
            if newc:
                require(not any(read_exact((-(110 + namesize)) % 4)), "nonzero newc name padding")
            if name == "TRAILER!!!":
                require(size == 0, "nonempty CPIO trailer")
                break
            name = archive_path(name)
            require(name not in entries, f"duplicate CPIO path: {name}")
            require(len(entries) < 250000, "CPIO entry count limit exceeded")
            require(not any(p.startswith("._") for p in name.split("/")),
                    f"AppleDouble metadata unsupported: {name}")
            kind = stat.S_IFMT(mode)
            require(kind in (stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK), f"special CPIO file: {name}")
            require(0 <= mode <= 0o177777, f"invalid CPIO mode: {name}")
            require(links >= 1 and (kind != stat.S_IFREG or links == 1),
                    f"hardlinked/invalid CPIO file unsupported: {name}")
            require(kind != stat.S_IFDIR or size == 0, f"CPIO directory with data: {name}")
            keep = kind == stat.S_IFLNK or name in capture
            require(not keep or size <= 2 * 1024**2, f"CPIO metadata file >2 MiB: {name}")
            body, remaining = [], size
            while remaining:
                block = read_exact(min(remaining, 1024**2))
                remaining -= len(block)
                if keep:
                    body.append(block)
            body = b"".join(body)
            target = clean_text(body.decode("utf-8"), f"symlink {name}") if kind == stat.S_IFLNK else ""
            entries[name] = Entry(name, mode, uid, gid, size, target,
                                  body if kind == stat.S_IFREG and keep else b"")
            if newc:
                require(not any(read_exact((-size) % 4)), "nonzero newc data padding")
        if newc:
            # Trailer's data length is zero, so no additional data alignment.
            pass
        # Consume gzip to EOF to validate its CRC; reject concatenated archives/data.
        while True:
            tail = stream.read(1024**2)
            if not tail:
                break
            consumed += len(tail)
            require(consumed <= max_bytes and not any(tail), "nonzero/excess CPIO trailing data")
        if stream is not raw:
            stream.close()
    require(entries, "empty CPIO payload")
    return entries


def run_tool(argv):
    try:
        result = subprocess.run([str(x) for x in argv], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=90, env={**os.environ, "LC_ALL": "C"}, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise InspectionError(f"tool failed: {argv[0]}: {exc}") from exc
    require(result.returncode == 0 and not result.stderr.strip(),
            f"tool failed ({result.returncode}): {' '.join(map(str, argv))}: "
            f"{result.stderr.decode('utf-8', 'replace').strip()[:2000]}")
    require(len(result.stdout) <= 64 * 1024**2, "tool output >64 MiB")
    return result.stdout.decode("utf-8")


def read_bom(path, lsbom):
    entries = {}
    for line in run_tool([lsbom, "-p", "fmug", path]).splitlines():
        parts = line.split("\t")
        require(len(parts) == 4, f"unsupported lsbom fmug output: {line!r}")
        name = archive_path(parts[0])
        require(name not in entries, f"duplicate BOM path: {name}")
        entries[name] = Entry(name, number(parts[1], 8, "BOM mode"),
                              number(parts[2], 10, "BOM uid"), number(parts[3], 10, "BOM gid"))
        require(entries[name].kind in (stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK),
                f"unsupported BOM file type: {name}")
    require(entries, "empty BOM/lsbom output")
    seen = set()
    for line in run_tool([lsbom, "-f", "-p", "fs", path]).splitlines():
        parts = line.split("\t")
        require(len(parts) == 2, f"unsupported lsbom fs output: {line!r}")
        name = archive_path(parts[0])
        require(name in entries and entries[name].kind == stat.S_IFREG and name not in seen,
                f"inconsistent lsbom file output: {name}")
        seen.add(name)
        entries[name].size = number(parts[1], 10, "BOM file size")
    require(seen == {p for p, e in entries.items() if e.kind == stat.S_IFREG},
            "lsbom omitted file-size entries")
    # IMPORTANT: -p 'l' is a bomutils extension, NOT a documented Apple lsbom
    # format specifier. Use the documented default output for symbolic links:
    # path TAB octal-mode TAB uid/gid TAB size TAB checksum TAB link-target.
    # Apple/bomutils may differ only in an extra final TAB. Spaces in targets
    # must remain intact. Never whitespace-split or normalize targets here.
    seen = set()
    for line in run_tool([lsbom, "-l", path]).splitlines():
        parts = line.split("\t")
        if len(parts) == 7 and parts[-1] == "":
            parts.pop()
        require(len(parts) == 6, f"unsupported lsbom default symlink output: {line!r}")
        name = archive_path(parts[0])
        require(name in entries and entries[name].kind == stat.S_IFLNK and name not in seen,
                f"inconsistent lsbom link output: {name}")
        seen.add(name)
        entry = entries[name]
        require(number(parts[1], 8, "BOM link mode") == entry.mode
                and parts[2] == f"{entry.uid}/{entry.gid}", f"inconsistent lsbom link metadata: {name}")
        entry.target = clean_text(parts[5], "BOM link target")
        require(number(parts[3], 10, "BOM link size") == len(entry.target.encode("utf-8")),
                f"BOM link target length mismatch: {name}")
        number(parts[4], 10, "BOM link checksum")
    require(seen == {p for p, e in entries.items() if e.kind == stat.S_IFLNK},
            "lsbom omitted link-target entries")
    return entries


class Audit:
    def __init__(self):
        self.errors = []

    def fail(self, code, message):
        record = {"code": code, "message": message}
        if record not in self.errors:
            self.errors.append(record)

    def check(self, ok, code, message):
        if not ok:
            self.fail(code, message)
        return bool(ok)


def resolve_entry(entries, path, app):
    """Resolve against archive metadata only, checking every visited directory.

    Process '..' AFTER symlink expansion, not normpath() before expansion.
    A link may never leave the .app, even temporarily.
    """
    pending, current, hops = deque(path.split("/")), [], 0
    while pending:
        part = pending.popleft()
        if part in ("", "."):
            continue
        if part == "..":
            require(len(current) > 1, f"symlink escapes app: {path}")
            current.pop()
            continue
        current.append(part)
        name = "/".join(current)
        require(current[0] == app, f"path escapes selected app: {path}")
        entry = entries.get(name)
        require(entry is not None, f"missing/dangling path: {name} (required by {path})")
        if entry.kind == stat.S_IFLNK:
            hops += 1
            require(hops <= 40, f"symlink cycle/too many links: {path}")
            require(not entry.target.startswith("/"), f"absolute symlink: {name} -> {entry.target}")
            current.pop()
            pending.extendleft(reversed(entry.target.split("/")))
        elif pending:
            require(entry.kind == stat.S_IFDIR, f"ancestor is not a directory: {name}")
            require(entry.mode & 0o011 == 0o011, f"ancestor not traversable by ordinary user: {entry.describe()} (required by {path})")
    name = "/".join(current)
    entry = entries.get(name)
    require(entry is not None, f"missing path: {name}")
    return entry


def check_tree(entries, app, label, audit):
    for path, e in entries.items():
        audit.check(path == "." or path == app or path.startswith(app + "/"),
                    "OUTSIDE_APP", f"{label}: unexpected installed path {path}")
        audit.check(e.uid == 0 and e.gid in (0, 80), "OWNER",
                    f"{label}: expected root:(wheel|admin), got {e.describe()}")
        if e.kind != stat.S_IFLNK:
            audit.check(not e.mode & 0o022, "WRITABLE", f"{label}: group/other writable: {e.describe()}")
            audit.check(not e.mode & 0o7000, "SPECIAL_MODE", f"{label}: setuid/setgid/sticky: {e.describe()}")
            if e.kind == stat.S_IFDIR:
                audit.check(e.mode & 0o055 == 0o055, "DIR_ACCESS",
                            f"{label}: directory not readable/traversable by ordinary user: {e.describe()}")
            else:
                audit.check(e.mode & 0o044 == 0o044, "FILE_READ", f"{label}: file not ordinary-user readable: {e.describe()}")
                if e.mode & 0o111:
                    audit.check(e.mode & 0o011 == 0o011, "FILE_EXEC", f"{label}: executable not ordinary-user executable: {e.describe()}")
        if path != ".":
            parent = path.rpartition("/")[0] or "."
            audit.check(parent in entries and entries[parent].kind == stat.S_IFDIR,
                        "PHYSICAL_PARENT", f"{label}: missing/non-directory physical parent {parent} of {path}")
        if e.kind == stat.S_IFLNK:
            try:
                resolve_entry(entries, path, app)
            except InspectionError as exc:
                audit.fail("SYMLINK", f"{label}: {exc}")
    audit.check("." in entries and entries["."].kind == stat.S_IFDIR,
                "PAYLOAD_ROOT", f"{label}: missing/non-directory payload root '.' (/Applications)")


def compare_trees(payload, bom, audit):
    for path in sorted(payload.keys() | bom.keys()):
        if path not in payload or path not in bom:
            audit.fail("BOM_PATHS", f"{path}: missing from {'Payload' if path not in payload else 'BOM'}")
            continue
        a, b = payload[path], bom[path]
        audit.check((a.kind, a.uid, a.gid) == (b.kind, b.uid, b.gid), "BOM_METADATA",
                    f"{path}: type/uid/gid differs; Payload={a.describe()}, BOM={b.describe()}")
        if a.kind == b.kind == stat.S_IFLNK:
            # macpkg writes 120755, mkbom commonly records 120777. Neither is
            # directory/file access control, so compare target, never chmod it.
            audit.check(a.target == b.target, "BOM_LINK", f"{path}: Payload/BOM link target differs")
        elif a.kind == b.kind:
            audit.check(a.mode == b.mode, "BOM_MODE",
                        f"{path}: Payload mode={a.mode & 0o7777:04o}, BOM mode={b.mode & 0o7777:04o}")
            if a.kind == stat.S_IFREG:
                audit.check(a.size == b.size, "BOM_SIZE", f"{path}: Payload/BOM file size differs")


def check_required(entries, app, relative, executable, label, audit):
    path = f"{app}/{relative}"
    try:
        root = entries.get(".")
        require(root is not None and root.kind == stat.S_IFDIR and root.mode & 0o011 == 0o011,
                "payload root (/Applications) not traversable")
        e = resolve_entry(entries, path, app)
        require(e.kind == stat.S_IFREG, f"required file is not regular: {path}")
        require(e.mode & 0o044 == 0o044, f"required file not ordinary-user readable: {e.describe()}")
        require(not executable or e.mode & 0o011 == 0o011, f"required file not ordinary-user executable: {e.describe()}")
    except InspectionError as exc:
        audit.fail("REQUIRED_ACCESS", f"{label}: {exc}")


def manifest_entries(manifest):
    """Conservatively check every runtime root export, excluding type-only paths.

    @lydell's platform package has exports='./lib/index.js' and NO main field.
    Do not silently assume index.js when an exports map exists. Complex export
    maps are deliberately rejected rather than certifying an uninspected entry.
    """
    if "exports" not in manifest:
        return [archive_path(manifest.get("main", "index.js"))]
    exports = manifest["exports"]
    if isinstance(exports, dict) and any(k.startswith(".") for k in exports):
        require("." in exports, "PTY exports map has no root entry")
        exports = exports["."]
    results = []

    def collect(value):
        if isinstance(value, str):
            require(value.startswith("./") and "*" not in value, "unsupported PTY export target")
            results.append(archive_path(value))
        elif isinstance(value, dict):
            for condition, target in value.items():
                if condition != "types" and not condition.startswith("types@"):
                    collect(target)
        else:
            raise InspectionError("unsupported PTY exports map (expected string/conditions)")
    collect(exports)
    require(results and "." not in results, "PTY exports has no supported runtime entry")
    return sorted(set(results))


def inspect(pkg, lsbom, app_arg=None, scope="Contents/Resources/node_modules/@lydell",
            arch="arm64", native_expand=False):
    audit = Audit()
    xar = Xar(pkg)
    candidates = [n for n in xar.members if n == "Payload" or n.endswith("/Payload")]
    require(len(candidates) == 1, f"expected exactly one component Payload, found {len(candidates)}")
    payload_name = candidates[0]
    prefix = payload_name[:-len("Payload")]
    # A second component without Payload must not escape this single-component gate.
    require({n for n in xar.members if n == "PackageInfo" or n.endswith("/PackageInfo")}
            == {prefix + "PackageInfo"}, "multiple/mismatched components unsupported")
    scope = archive_path(scope)
    require(scope != ".", "PTY scope cannot be app root")
    with tempfile.TemporaryDirectory(prefix="deskcode-pkg-permissions-") as tmp:
        tmp = Path(tmp)
        for name, local in ((prefix + "PackageInfo", "PackageInfo"), (prefix + "Bom", "Bom"),
                            (payload_name, "Payload")):
            xar.copy(name, tmp / local)
        info = parse_xml((tmp / "PackageInfo").read_bytes(), "PackageInfo")
        require(info.tag == "pkg-info" and info.get("install-location") == "/Applications",
                "only explicit install-location=/Applications is supported")
        require(info.get("auth") == "root" and info.get("relocatable") == "false",
                "PackageInfo must explicitly require root and disable relocation")
        bundles = [archive_path(b.get("path", "")) for b in info.findall("bundle")]
        require(len(bundles) == 1 and "/" not in bundles[0] and bundles[0].endswith(".app"),
                "expected exactly one top-level app bundle in PackageInfo")
        app = app_arg or bundles[0]
        require(app == bundles[0], "--app disagrees with PackageInfo bundle path")
        if "Distribution" in xar.members:
            xar.copy("Distribution", tmp / "Distribution")
            dist = parse_xml((tmp / "Distribution").read_bytes(), "Distribution")
            refs = [(r.text or "").strip() for r in dist.iter("pkg-ref") if (r.text or "").strip()]
            expected = "#" + prefix.rstrip("/")
            require(prefix and refs == [expected], "Distribution must reference only the inspected local component")
        if native_expand:
            require(sys.platform == "darwin", "--native-expand requires macOS system pkgutil/lsbom")
            expanded = tmp / "native"
            run_tool(["/usr/sbin/pkgutil", "--expand", Path(pkg).absolute(), expanded])
            for local in ("PackageInfo", "Bom", "Payload"):
                file = expanded / prefix / local
                require(stat.S_ISREG(file.lstat().st_mode), f"pkgutil expansion not regular: {file}")
                with file.open("rb") as a, (tmp / local).open("rb") as b:
                    while True:
                        chunk = a.read(1024**2)
                        require(chunk == b.read(1024**2), f"pkgutil/XAR extraction differs: {local}")
                        if not chunk:
                            break
        native_name = "node-pty-darwin-" + arch
        wrapper = f"{scope}/node-pty"
        native = f"{scope}/{native_name}"
        manifests = [f"{wrapper}/package.json", f"{native}/package.json"]
        capture = [f"{app}/Contents/Info.plist"] + [f"{app}/{p}" for p in manifests]
        payload = read_cpio(tmp / "Payload", capture)
        bom = read_bom(tmp / "Bom", lsbom)
        for label, entries in (("Payload", payload), ("BOM", bom)):
            check_tree(entries, app, label, audit)
        compare_trees(payload, bom, audit)
        declared_payload = info.find("payload")
        if declared_payload is not None and declared_payload.get("numberOfFiles") is not None:
            count = number(declared_payload.get("numberOfFiles"), 10, "PackageInfo file count")
            audit.check(count == len(payload), "FILE_COUNT", f"PackageInfo count={count}, Payload count={len(payload)}")
        plist = payload.get(capture[0])
        require(plist is not None and plist.kind == stat.S_IFREG and plist.data, "missing regular Info.plist")
        try:
            plist = plistlib.loads(plist.data)
        except Exception as exc:
            raise InspectionError(f"cannot parse Info.plist: {exc}") from exc
        executable = clean_text(plist.get("CFBundleExecutable"), "CFBundleExecutable")
        require("/" not in executable and executable not in (".", ".."), "unsafe CFBundleExecutable")
        required = [("Contents/Info.plist", False), ("Contents/Resources/app.asar", False),
                    (f"Contents/MacOS/{executable}", True),
                    (f"{native}/prebuilds/darwin-{arch}/pty.node", False),
                    (f"{native}/prebuilds/darwin-{arch}/spawn-helper", True)]
        for relative in manifests:
            entry = payload.get(f"{app}/{relative}")
            require(entry is not None and entry.kind == stat.S_IFREG and entry.data,
                    f"missing regular external PTY manifest: {relative}")
            try:
                manifest = json.loads(entry.data)
            except (ValueError, UnicodeDecodeError) as exc:
                raise InspectionError(f"invalid PTY manifest {relative}: {exc}") from exc
            expected_name = "@lydell/" + ("node-pty" if relative == manifests[0] else native_name)
            require(isinstance(manifest, dict) and manifest.get("name") == expected_name,
                    f"wrong PTY manifest name: {relative}")
            required.append((relative, False))
            for main in manifest_entries(manifest):
                require(main != ".", f"invalid PTY main: {relative}")
                required.append((relative.rsplit("/", 1)[0] + "/" + main, False))
        # The native package loads these files at runtime; existence/readability
        # of just package.json and the binary is not sufficient.
        required += [(f"{native}/lib/unixTerminal.js", False)]
        for label, entries in (("Payload", payload), ("BOM", bom)):
            for relative, executable in required:
                check_required(entries, app, relative, executable, label, audit)
        return {"status": "FAIL" if audit.errors else "PASS", "pkg": str(Path(pkg).absolute()),
                "app": app, "component": prefix.rstrip("/") or ".", "arch": arch,
                "payload_entries": len(payload), "bom_entries": len(bom),
                "lsbom": str(lsbom), "native_expand": native_expand, "errors": audit.errors,
                "scope": "Payload/BOM metadata; root ownership at packaging; no install/script/runtime attestation"}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pkg", help="final flat .pkg (not a .app, .zip, or pre-pack staging directory)")
    parser.add_argument("--lsbom", help="lsbom executable; default macOS /usr/bin/lsbom, otherwise PATH")
    parser.add_argument("--app", help="expected top-level .app name; default from PackageInfo")
    parser.add_argument("--pty-scope", default="Contents/Resources/node_modules/@lydell",
                        help="app-relative @lydell directory outside ASAR")
    parser.add_argument("--arch", choices=("arm64", "x64"), default="arm64", help="PTY package layout (not Mach-O attestation)")
    parser.add_argument("--native-expand", action="store_true", help="also require macOS pkgutil extraction agreement")
    parser.add_argument("--json", action="store_true", help="machine-readable report on stdout")
    parser.add_argument("--max-errors", type=int, default=40, help="human report limit; JSON always contains all errors")
    args = parser.parse_args(argv)
    try:
        require(args.max_errors > 0, "--max-errors must be positive")
        lsbom = args.lsbom or ("/usr/bin/lsbom" if sys.platform == "darwin" else shutil.which("lsbom"))
        require(lsbom is not None, "lsbom required; on Linux pass --lsbom .cache/bomutils-0.2/build/bin/lsbom (build using existing macpkg tooling first)")
        report = inspect(args.pkg, lsbom, args.app, args.pty_scope, args.arch, args.native_expand)
        code = 0 if report["status"] == "PASS" else 1
    except (InspectionError, OSError, ValueError, TypeError, AttributeError, OverflowError, zlib.error, EOFError) as exc:
        report = {"status": "ERROR", "pkg": str(Path(args.pkg).absolute()),
                  "errors": [{"code": "INSPECTION_INCOMPLETE", "message": str(exc)}]}
        code = 2
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"{report['status']}: {report['pkg']}")
        if "payload_entries" in report:
            print(f"  {report['app']}: Payload={report['payload_entries']}, BOM={report['bom_entries']}; lsbom={report['lsbom']}")
        for error in report["errors"][:args.max_errors]:
            print(f"  [{error['code']}] {error['message']}")
        if len(report["errors"]) > args.max_errors:
            print(f"  ... {len(report['errors']) - args.max_errors} more; use --json for all errors")
        print("  Scope: archive Payload/BOM only; uid=0 required at packaging, not installed-state/ACL/TCC/signature/runtime proof.")
        print("  Ancestors / and target-volume /Applications outside the payload require a separate macOS installed-state check.")
    return code


if __name__ == "__main__":
    sys.exit(main())
