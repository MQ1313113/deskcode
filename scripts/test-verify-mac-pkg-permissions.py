#!/usr/bin/env python3
"""Independent unittest suite; writes fixtures ONLY in /tmp, never builds a release.

  PYTHONDONTWRITEBYTECODE=1 python3 scripts/test-verify-mac-pkg-permissions.py

Pure parser/policy tests always run. Integration tests use real mkbom + lsbom,
found in .cache/bomutils-0.2/build/bin, macOS /usr/bin, or environment variables
MAC_PKG_TEST_MKBOM / MAC_PKG_TEST_LSBOM. Missing tools cause an explicit SKIP,
NOT a simulated BOM success. This does not run native macOS Installer or PTYs.
"""

import copy
from dataclasses import replace
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zlib

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "verify-mac-pkg-permissions.py"
SPEC = importlib.util.spec_from_file_location("mac_pkg_permissions", SCRIPT)
v = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = v
SPEC.loader.exec_module(v)
APP = "DeskCodePreview.app"
SCOPE = "Contents/Resources/node_modules/@lydell"
NATIVE = f"{APP}/{SCOPE}/node-pty-darwin-arm64"
WRAPPER = f"{APP}/{SCOPE}/node-pty"


def tools(name):
    env = os.environ.get("MAC_PKG_TEST_" + name.upper())
    if env:
        return env
    candidates = (Path("/usr/bin") / name,
                  HERE.parent / ".cache/bomutils-0.2/build/bin" / name)
    return next((str(p) for p in candidates if p.is_file() and os.access(p, os.X_OK)), shutil.which(name))


def fixture():
    result = {".": v.Entry(".", stat.S_IFDIR | 0o755, 0, 80)}

    def put(path, data=b"", mode=0o644, target=""):
        parent = path.rpartition("/")[0]
        missing = []
        while parent and parent not in result:
            missing.append(parent)
            parent = parent.rpartition("/")[0]
        for directory in reversed(missing):
            result[directory] = v.Entry(directory, stat.S_IFDIR | 0o755, 0, 80)
        if target:
            result[path] = v.Entry(path, stat.S_IFLNK | 0o777, 0, 80, len(target.encode()), target)
        else:
            result[path] = v.Entry(path, stat.S_IFREG | mode, 0, 80, len(data), data=data)

    put(f"{APP}/Contents/Info.plist", plistlib.dumps({"CFBundleExecutable": "DeskCodePreview"}))
    put(f"{APP}/Contents/MacOS/DeskCodePreview", b"not a Mach-O; permissions fixture only", 0o755)
    put(f"{APP}/Contents/Resources/app.asar", b"asar fixture")
    put(f"{WRAPPER}/package.json", json.dumps({"name": "@lydell/node-pty", "exports": {
        ".": {"types": "./node-pty.d.ts", "default": "./index.js"}}}).encode())
    put(f"{WRAPPER}/index.js", b"module.exports = require('@lydell/node-pty-darwin-arm64');")
    put(f"{NATIVE}/package.json", json.dumps({"name": "@lydell/node-pty-darwin-arm64",
                                             "exports": "./lib/index.js"}).encode())
    for name in ("index.js", "unixTerminal.js", "utils.js"):
        put(f"{NATIVE}/lib/{name}", b"module.exports = {};\n")
    put(f"{NATIVE}/prebuilds/darwin-arm64/pty.node", b"native fixture")
    put(f"{NATIVE}/prebuilds/darwin-arm64/spawn-helper", b"helper fixture", 0o755)
    framework = f"{APP}/Contents/Frameworks/My Framework.framework"
    put(f"{framework}/Versions/A/My Framework", b"framework fixture", 0o755)
    put(f"{framework}/Versions/Current", target="A")
    put(f"{framework}/My Framework", target="Versions/Current/My Framework")
    return result


def cpio(entries, newc=False):
    stream = io.BytesIO()
    items = sorted(entries.values(), key=lambda e: (e.path.count("/"), e.path))
    items += [v.Entry("TRAILER!!!", 0, 0, 0)]
    for ino, e in enumerate(items, 1):
        name = (e.path if e.path in (".", "TRAILER!!!") else "./" + e.path).encode() + b"\0"
        data = e.target.encode() if e.kind == stat.S_IFLNK else e.data
        links = 2 if e.kind == stat.S_IFDIR else 1
        if newc:
            fields = (ino, e.mode, e.uid, e.gid, links, 0, len(data), 0, 0, 0, 0, len(name), 0)
            stream.write(b"070701" + "".join(f"{f:08x}" for f in fields).encode() + name)
            stream.write(b"\0" * ((-(110 + len(name))) % 4))
        else:
            fields = ((0, 6), (ino, 6), (e.mode, 6), (e.uid, 6), (e.gid, 6),
                      (links, 6), (0, 6), (0, 11), (len(name), 6), (len(data), 11))
            stream.write(b"070707" + "".join(f"{n:0{w}o}" for n, w in fields).encode() + name)
        stream.write(data)
        if newc:
            stream.write(b"\0" * ((-len(data)) % 4))
    return stream.getvalue()


def write_xar(members, output, compressed_members=False):
    root = ET.Element("xar")
    toc = ET.SubElement(root, "toc")
    checksum = ET.SubElement(toc, "checksum", style="sha1")
    ET.SubElement(checksum, "offset").text = "0"
    ET.SubElement(checksum, "size").text = "20"
    offset, blobs, directories = 20, [], {"": toc}
    for path, data in members.items():
        parent = ""
        parts = path.split("/")
        for part in parts[:-1]:
            full = f"{parent}/{part}".lstrip("/")
            if full not in directories:
                node = ET.SubElement(directories[parent], "file")
                ET.SubElement(node, "name").text = part
                ET.SubElement(node, "type").text = "directory"
                directories[full] = node
            parent = full
        node = ET.SubElement(directories[parent], "file")
        ET.SubElement(node, "name").text = parts[-1]
        ET.SubElement(node, "type").text = "file"
        meta = ET.SubElement(node, "data")
        encoded = zlib.compress(data) if compressed_members else data
        ET.SubElement(meta, "length").text = str(len(encoded))
        ET.SubElement(meta, "offset").text = str(offset)
        ET.SubElement(meta, "size").text = str(len(data))
        ET.SubElement(meta, "encoding", style="application/x-gzip" if compressed_members else "application/octet-stream")
        for key, value in (("archived-checksum", encoded), ("extracted-checksum", data)):
            ET.SubElement(meta, key, style="sha1").text = hashlib.sha1(value).hexdigest()
        blobs.append(encoded)
        offset += len(encoded)
    raw = ET.tostring(root, encoding="utf-8")
    zipped = zlib.compress(raw)
    output.write_bytes(struct.pack(">IHHQQI", 0x78617221, 28, 1, len(zipped), len(raw), 1)
                       + zipped + hashlib.sha1(zipped).digest() + b"".join(blobs))


def real_bom(entries, base, mkbom):
    base.mkdir()
    os.chmod(base, 0o755)
    # Never chmod links: create them AFTER all real directories/files.
    for e in sorted(entries.values(), key=lambda e: (e.path.count("/"), e.path)):
        if e.path == "." or e.kind == stat.S_IFLNK:
            continue
        target = base / e.path
        if e.kind == stat.S_IFDIR:
            target.mkdir()
        else:
            target.write_bytes(e.data)
        os.chmod(target, e.mode & 0o7777)
    for e in entries.values():
        if e.kind == stat.S_IFLNK:
            os.symlink(e.target, base / e.path)
    output = base.parent / (base.name + ".bom")
    subprocess.run([mkbom, "-u", "0", "-g", "80", str(base), str(output)], check=True,
                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return output.read_bytes()


class ParserPolicyTests(unittest.TestCase):
    def test_valid_tree_and_symlink_modes(self):
        entries = fixture()
        audit = v.Audit()
        v.check_tree(entries, APP, "Payload", audit)
        bom = copy.deepcopy(entries)
        for entry in entries.values():
            if entry.kind == stat.S_IFLNK:
                entry.mode = stat.S_IFLNK | 0o755
        v.compare_trees(entries, bom, audit)
        self.assertEqual(audit.errors, [])

    def test_reject_private_ancestor_even_with_good_leaf(self):
        entries = fixture()
        entries[NATIVE].mode = stat.S_IFDIR | 0o700
        with self.assertRaisesRegex(v.InspectionError, "ancestor not traversable"):
            v.resolve_entry(entries, f"{NATIVE}/package.json", APP)
        audit = v.Audit()
        v.check_tree(entries, APP, "Payload", audit)
        self.assertTrue(any(e["code"] == "DIR_ACCESS" for e in audit.errors))

    def test_group_match_cannot_fall_back_to_other_bits(self):
        entries = fixture()
        entries[NATIVE].mode = stat.S_IFDIR | 0o705
        with self.assertRaisesRegex(v.InspectionError, "ancestor not traversable"):
            v.resolve_entry(entries, f"{NATIVE}/package.json", APP)

    def test_mode_and_owner_policy(self):
        for mode, uid, gid, expected in ((0o777, 0, 80, "WRITABLE"),
                                         (0o4755, 0, 80, "SPECIAL_MODE"),
                                         (0o600, 0, 80, "FILE_READ"),
                                         (0o755, 501, 80, "OWNER"),
                                         (0o755, 0, 20, "OWNER"),
                                         (0o740, 0, 80, "FILE_EXEC")):
            with self.subTest(mode=oct(mode), uid=uid, gid=gid):
                entries = fixture()
                key = f"{WRAPPER}/index.js"
                entries[key] = replace(entries[key], mode=stat.S_IFREG | mode, uid=uid, gid=gid)
                audit = v.Audit()
                v.check_tree(entries, APP, "Payload", audit)
                self.assertIn(expected, [e["code"] for e in audit.errors])

    def test_framework_link_with_spaces_resolves(self):
        entries = fixture()
        e = v.resolve_entry(entries, f"{APP}/Contents/Frameworks/My Framework.framework/My Framework", APP)
        self.assertTrue(e.path.endswith("/Versions/A/My Framework"))

    def test_dangling_cycle_absolute_and_escape_fail(self):
        for target in ("no-such-file", "link", "/etc/passwd", "../../outside"):
            with self.subTest(target=target):
                entries = fixture()
                path = f"{APP}/link"
                entries[path] = v.Entry(path, stat.S_IFLNK | 0o777, 0, 80, target=target)
                with self.assertRaises(v.InspectionError):
                    v.resolve_entry(entries, path, APP)

    def test_dotdot_after_symlink_not_before(self):
        entries = fixture()
        entries[f"{APP}/alias"] = v.Entry(f"{APP}/alias", stat.S_IFLNK | 0o777, 0, 80,
                                           target="Contents/Resources")
        result = v.resolve_entry(entries, f"{APP}/alias/../Info.plist", APP)
        self.assertEqual(result.path, f"{APP}/Contents/Info.plist")

    def test_no_physical_children_beneath_links(self):
        entries = fixture()
        path = f"{APP}/Contents/Frameworks/My Framework.framework/Versions/Current/bad"
        entries[path] = v.Entry(path, stat.S_IFREG | 0o644, 0, 80)
        audit = v.Audit()
        v.check_tree(entries, APP, "Payload", audit)
        self.assertIn("PHYSICAL_PARENT", [e["code"] for e in audit.errors])

    def test_bom_mode_owner_paths_size_and_link_mismatch(self):
        original = fixture()
        for change, expected in (("mode", "BOM_MODE"), ("uid", "BOM_METADATA"),
                                  ("size", "BOM_SIZE"), ("path", "BOM_PATHS"),
                                  ("target", "BOM_LINK")):
            with self.subTest(change=change):
                other = copy.deepcopy(original)
                key = f"{WRAPPER}/index.js"
                if change == "path":
                    del other[key]
                elif change == "target":
                    next(e for e in other.values() if e.kind == stat.S_IFLNK).target = "different"
                else:
                    setattr(other[key], change, getattr(other[key], change) + 1)
                audit = v.Audit()
                v.compare_trees(original, other, audit)
                self.assertIn(expected, [e["code"] for e in audit.errors])

    def test_cpio_odc_newc_raw_gzip(self):
        entries = fixture()
        for newc in (False, True):
            for compressed in (False, True):
                with self.subTest(newc=newc, compressed=compressed), tempfile.TemporaryDirectory(dir="/tmp") as tmp:
                    data = cpio(entries, newc)
                    path = Path(tmp) / "Payload"
                    path.write_bytes(gzip.compress(data) if compressed else data)
                    result = v.read_cpio(path, [f"{NATIVE}/package.json"])
                    self.assertEqual(result.keys(), entries.keys())
                    self.assertIn(b"exports", result[f"{NATIVE}/package.json"].data)
                    self.assertEqual([e.target for e in result.values() if e.kind == stat.S_IFLNK],
                                     [e.target for e in sorted(entries.values(), key=lambda e: (e.path.count('/'), e.path))
                                      if e.kind == stat.S_IFLNK])

    def test_cpio_rejects_invalid_truncated_duplicate_trailing_and_pbzx(self):
        entries = fixture()
        valid = cpio(entries)
        bad = [b"pbzx1234", valid[:12], valid[:-12], valid + b"evil", valid.replace(b"070707", b"070702", 1)]
        duplicate = list(entries.values())[0]
        prefix = cpio({".": duplicate})
        # Append a second '.' record before an otherwise valid archive/trailer.
        trailer_at = prefix.index(b"TRAILER!!!") - 76
        bad.append(prefix[:trailer_at] + valid)
        for index, data in enumerate(bad):
            with self.subTest(index=index), tempfile.TemporaryDirectory(dir="/tmp") as tmp:
                path = Path(tmp) / "Payload"
                path.write_bytes(data)
                with self.assertRaises((v.InspectionError, EOFError)):
                    v.read_cpio(path)

    def test_cpio_gzip_crc_is_checked(self):
        data = bytearray(gzip.compress(cpio(fixture())))
        data[-8] ^= 1
        with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
            path = Path(tmp) / "Payload"
            path.write_bytes(data)
            with self.assertRaises((OSError, v.InspectionError)):
                v.read_cpio(path)

    def test_cpio_rejects_hardlinks_special_and_appledouble(self):
        entries = fixture()
        header = cpio(entries)
        # Locate the first regular-file record and edit its nlink field.
        regular_name = ("./" + f"{WRAPPER}/index.js").encode() + b"\0"
        start = header.index(regular_name) - 76
        hardlink = header[:start+36] + b"000002" + header[start+42:]
        special = copy.deepcopy(entries)
        special[f"{WRAPPER}/index.js"].mode = stat.S_IFIFO | 0o644
        apple = copy.deepcopy(entries)
        key = f"{APP}/._metadata"
        apple[key] = v.Entry(key, stat.S_IFREG | 0o644, 0, 80)
        for data in (hardlink, cpio(special), cpio(apple)):
            with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
                path = Path(tmp) / "Payload"
                path.write_bytes(data)
                with self.assertRaises(v.InspectionError):
                    v.read_cpio(path)

    def test_apple_and_bomutils_lsbom_default_link_formats(self):
        # Apple documents fmug/fs and default -l output, not bomutils -p fl.
        # Simulate only the documented text boundary, NOT a fake package PASS.
        metadata = ".\t40755\t0\t80\n./App.app\t40755\t0\t80\n./App.app/link\t120777\t0\t80\n"
        target = "Versions/Current/My Framework"
        default = f"./App.app/link\t120777\t0/80\t{len(target)}\t12345\t{target}"
        for ending in ("\n", "\t\n"):
            with self.subTest(ending=repr(ending)), patch.object(v, "run_tool", side_effect=[metadata, "", default + ending]) as run:
                result = v.read_bom("/tmp/unused.bom", "/usr/bin/lsbom")
                self.assertEqual(result["App.app/link"].target, target)
                self.assertEqual(run.call_args_list[0].args[0], ["/usr/bin/lsbom", "-p", "fmug", "/tmp/unused.bom"])
                self.assertEqual(run.call_args_list[2].args[0], ["/usr/bin/lsbom", "-l", "/tmp/unused.bom"])

    def test_lsbom_omissions_and_unknown_formats_fail_closed(self):
        metadata = ".\t40755\t0\t80\n./App.app\t40755\t0\t80\n./App.app/link\t120777\t0\t80\n"
        for links in ("", "./App.app/link\tbad\n"):
            with self.subTest(links=links), patch.object(v, "run_tool", side_effect=[metadata, "", links]):
                with self.assertRaises(v.InspectionError):
                    v.read_bom("/tmp/unused.bom", "/usr/bin/lsbom")

    def test_exports_entrypoints(self):
        self.assertEqual(v.manifest_entries({"exports": "./lib/index.js"}), ["lib/index.js"])
        self.assertEqual(v.manifest_entries({"exports": {".": {"types": "./index.d.ts", "default": "./index.js"}}}), ["index.js"])
        self.assertEqual(v.manifest_entries({"main": "./lib/index.js"}), ["lib/index.js"])
        for exports in (None, [], "../escape.js", {"./x": "./x.js"}, {"types": "./x.d.ts"}):
            with self.subTest(exports=exports), self.assertRaises(v.InspectionError):
                v.manifest_entries({"exports": exports})

    def test_xar_raw_compressed_members_and_checksum_corruption(self):
        for compress in (False, True):
            with self.subTest(compress=compress), tempfile.TemporaryDirectory(dir="/tmp") as tmp:
                tmp = Path(tmp)
                path, out = tmp / "test.pkg", tmp / "out"
                write_xar({"component/PackageInfo": b"hello" * 500}, path, compress)
                v.Xar(path).copy("component/PackageInfo", out)
                self.assertEqual(out.read_bytes(), b"hello" * 500)
                data = bytearray(path.read_bytes())
                data[-1] ^= 1
                path.write_bytes(data)
                with self.assertRaises((v.InspectionError, zlib.error)):
                    v.Xar(path).copy("component/PackageInfo", out)

    def test_cli_missing_lsbom_is_error_not_pass(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
            pkg = Path(tmp) / "invalid.pkg"
            pkg.write_bytes(b"not xar")
            result = subprocess.run([sys.executable, str(SCRIPT), str(pkg), "--lsbom", "/does/not/exist", "--json"],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(json.loads(result.stdout)["status"], "ERROR")


MKBOM, LSBOM = tools("mkbom"), tools("lsbom")


@unittest.skipUnless(MKBOM and LSBOM, "real mkbom + lsbom unavailable; set MAC_PKG_TEST_MKBOM/LSBOM")
class RealPackageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="mac-pkg-permissions-test-", dir="/tmp")
        self.addCleanup(self.temp.cleanup)
        self.tmp = Path(self.temp.name)

    def build(self, payload=None, bom=None, payload_bytes=None, compressed_members=False, newc=False):
        payload = copy.deepcopy(fixture() if payload is None else payload)
        bom = copy.deepcopy(payload if bom is None else bom)
        bom_bytes = real_bom(bom, self.tmp / "stage", MKBOM)
        info = (f'<pkg-info auth="root" relocatable="false" install-location="/Applications">'
                f'<payload numberOfFiles="{len(payload)}"/>'
                f'<bundle path="./{APP}"/></pkg-info>').encode()
        members = {"Distribution": b'<installer-gui-script><pkg-ref>#DeskCode.pkg</pkg-ref></installer-gui-script>',
                   "DeskCode.pkg/PackageInfo": info, "DeskCode.pkg/Bom": bom_bytes,
                   "DeskCode.pkg/Payload": payload_bytes if payload_bytes is not None else gzip.compress(cpio(payload, newc))}
        path = self.tmp / "final.pkg"
        write_xar(members, path, compressed_members)
        return path

    def check(self, path, expected, code=None, options=()):
        result = subprocess.run([sys.executable, str(SCRIPT), str(path), "--lsbom", LSBOM, "--json", *options],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        if code:
            self.assertIn(code, [e["code"] for e in report["errors"]], report)
        return report

    def test_valid_final_pkg_exports_and_symlinks(self):
        report = self.check(self.build(), 0)
        self.assertEqual(report["status"], "PASS")
        self.assertEqual(report["payload_entries"], report["bom_entries"])

    def test_valid_newc_and_xar_compression(self):
        self.check(self.build(compressed_members=True, newc=True), 0)

    def test_preview_0700_regression(self):
        entries = fixture()
        entries[NATIVE].mode = stat.S_IFDIR | 0o700
        report = self.check(self.build(entries), 1, "DIR_ACCESS")
        self.assertTrue(any("package.json" in e["message"] and "ancestor not traversable" in e["message"]
                            for e in report["errors"]))
        self.assertTrue(any(e["message"].startswith("BOM:") for e in report["errors"]))

    def test_bad_mode_only_in_bom(self):
        bom = fixture()
        bom[NATIVE].mode = stat.S_IFDIR | 0o700
        self.check(self.build(bom=bom), 1, "BOM_MODE")

    def test_payload_mode_disagrees_with_bom(self):
        entries = fixture()
        entries[f"{NATIVE}/lib/utils.js"].mode = stat.S_IFREG | 0o600
        self.check(self.build(payload=entries, bom=fixture()), 1, "BOM_MODE")

    def test_pty_package_json_not_readable(self):
        entries = fixture()
        entries[f"{NATIVE}/package.json"].mode = stat.S_IFREG | 0o600
        self.check(self.build(entries), 1, "FILE_READ")

    def test_dependency_not_readable(self):
        entries = fixture()
        entries[f"{NATIVE}/lib/utils.js"].mode = stat.S_IFREG | 0o600
        self.check(self.build(entries), 1, "FILE_READ")

    def test_spawn_helper_not_executable(self):
        entries = fixture()
        entries[f"{NATIVE}/prebuilds/darwin-arm64/spawn-helper"].mode = stat.S_IFREG | 0o644
        self.check(self.build(entries), 1, "REQUIRED_ACCESS")

    def test_main_not_executable(self):
        entries = fixture()
        entries[f"{APP}/Contents/MacOS/DeskCodePreview"].mode = stat.S_IFREG | 0o644
        self.check(self.build(entries), 1, "REQUIRED_ACCESS")

    def test_missing_native_addon(self):
        entries = fixture()
        del entries[f"{NATIVE}/prebuilds/darwin-arm64/pty.node"]
        self.check(self.build(entries), 1, "REQUIRED_ACCESS")

    def test_not_root_owned(self):
        entries = fixture()
        entries[f"{NATIVE}/package.json"].uid = 501
        self.check(self.build(payload=entries, bom=fixture()), 1, "OWNER")

    def test_world_writable_dependency(self):
        entries = fixture()
        entries[f"{NATIVE}/lib/utils.js"].mode = stat.S_IFREG | 0o666
        self.check(self.build(entries), 1, "WRITABLE")

    def test_setuid_executable(self):
        entries = fixture()
        entries[f"{APP}/Contents/MacOS/DeskCodePreview"].mode = stat.S_IFREG | 0o4755
        self.check(self.build(entries), 1, "SPECIAL_MODE")

    def test_bom_symlink_target_disagreement(self):
        bom = fixture()
        next(e for e in bom.values() if e.kind == stat.S_IFLNK).target = "Missing"
        self.check(self.build(bom=bom), 1, "BOM_LINK")

    def test_pbzx_is_error(self):
        self.check(self.build(payload_bytes=b"pbzx unsupported"), 2, "INSPECTION_INCOMPLETE")

    def test_tool_failure_is_error(self):
        self.check(self.build(), 2, "INSPECTION_INCOMPLETE", ("--lsbom", "/does/not/exist"))

    def test_true_tool_cannot_fake_bom_success(self):
        self.check(self.build(), 2, "INSPECTION_INCOMPLETE", ("--lsbom", "/usr/bin/true"))

    @unittest.skipIf(sys.platform == "darwin", "Linux-only unsupported-platform check")
    def test_native_expand_requires_macos(self):
        self.check(self.build(), 2, "INSPECTION_INCOMPLETE", ("--native-expand",))


if __name__ == "__main__":
    print(f"Real BOM integration tools: mkbom={MKBOM!r}, lsbom={LSBOM!r}", flush=True)
    unittest.main(verbosity=2)
