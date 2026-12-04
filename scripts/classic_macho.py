#!/usr/bin/env python3
"""独立校验 arm64 ad-hoc Mach-O：页面哈希、Info/资源/requirements/entitlements 特殊槽。
不声称实现 Apple trust policy、公证或 Gatekeeper；空 CMS 仅在 ADHOC 标记时允许。
"""
import hashlib
import json
import math
from pathlib import Path
import plistlib
import struct
import sys


def bundle_binary(bundle):
    bundle = Path(bundle)
    for info, binary_base in [(bundle / 'Contents/Info.plist', bundle / 'Contents/MacOS'), (bundle / 'Resources/Info.plist', bundle), (bundle / 'Info.plist', bundle)]:
        if info.is_file():
            name = plistlib.loads(info.read_bytes()).get('CFBundleExecutable')
            if name and (binary_base / name).is_file():
                return (binary_base / name).resolve()
    raise AssertionError(f'嵌套 bundle 无主程序：{bundle}')


def _bundle_specials(path):
    path = Path(path).resolve()
    for base in path.parents:
        if not (base / '_CodeSignature/CodeResources').is_file():
            continue
        for info, executable in [(base / 'Info.plist', base / 'MacOS'), (base / 'Resources/Info.plist', base)]:
            if info.is_file():
                name = plistlib.loads(info.read_bytes()).get('CFBundleExecutable')
                if name and (executable / name).resolve() == path:
                    return {1: info.read_bytes(), 3: (base / '_CodeSignature/CodeResources').read_bytes()}
    return {}


def verify_file(path):
    path = Path(path)
    data = path.read_bytes()
    magic = data[:4]
    if magic == b'\xcf\xfa\xed\xfe':
        slices = [(0, len(data))]
    elif magic in [b'\xca\xfe\xba\xbe', b'\xca\xfe\xba\xbf']:
        count = struct.unpack_from('>I', data, 4)[0]
        assert 0 < count <= 8
        stride = 32 if magic == b'\xca\xfe\xba\xbf' else 20
        slices = []
        for i in range(count):
            o = 8 + i * stride
            cpu = struct.unpack_from('>I', data, o)[0]
            assert cpu == 0x0100000c, f'非 arm64 Fat slice：{path}'
            slices.append(struct.unpack_from('>QQ' if stride == 32 else '>II', data, o + 8))
    else:
        return None
    specials = _bundle_specials(path)
    results = []
    for slice_offset, slice_length in slices:
        b = data[slice_offset:slice_offset + slice_length]
        assert b[:4] == b'\xcf\xfa\xed\xfe' and struct.unpack_from('<I', b, 4)[0] == 0x0100000c, f'不是 arm64 Mach-O：{path}'
        ncmds, sizeofcmds = struct.unpack_from('<II', b, 16)
        o = 32
        signature = None
        for _ in range(ncmds):
            command, size = struct.unpack_from('<II', b, o)
            assert size >= 8 and o + size <= 32 + sizeofcmds
            if command == 0x1d:
                assert signature is None
                signature = struct.unpack_from('<II', b, o + 8)
            o += size
        assert o == 32 + sizeofcmds and signature is not None, f'缺少 LC_CODE_SIGNATURE：{path}'
        sig_offset, sig_length = signature
        assert sig_offset + sig_length <= len(b)
        s = b[sig_offset:sig_offset + sig_length]
        supermagic, superlength, count = struct.unpack_from('>III', s)
        assert supermagic == 0xfade0cc0 and superlength <= len(s) and 0 < count < 32
        blobs = {}
        for i in range(count):
            kind, offset = struct.unpack_from('>II', s, 12 + i * 8)
            _, length = struct.unpack_from('>II', s, offset)
            assert offset >= 12 + count * 8 and offset + length <= superlength and kind not in blobs
            blobs[kind] = s[offset:offset + length]
        assert 0 in blobs, f'缺少 CodeDirectory：{path}'
        directories = []
        for kind, cd in blobs.items():
            if kind != 0 and not 0x1000 <= kind <= 0x1005:
                continue
            magic, length, version, flags, hash_offset, identifier_offset, n_special, n_code, code_limit = struct.unpack_from('>9I', cd)
            hash_size, hash_type, platform, page_power = struct.unpack_from('4B', cd, 36)
            assert magic == 0xfade0c02 and length == len(cd)
            assert flags & 2, f'不是预期的 ad-hoc 签名：{path}'
            assert 0 < identifier_offset < hash_offset and b'\0' in cd[identifier_offset:hash_offset]
            assert page_power <= 16 and n_special < 32
            algo = {1: 'sha1', 2: 'sha256', 3: 'sha256', 4: 'sha384'}[hash_type]
            assert hash_size == {1: 20, 2: 32, 3: 20, 4: 48}[hash_type]
            if version >= 0x20100:
                assert struct.unpack_from('>I', cd, 44)[0] == 0, '不接受未实现的 scatter CodeDirectory'
            if version >= 0x20300:
                limit64 = struct.unpack_from('>Q', cd, 56)[0]
                if limit64:
                    code_limit = limit64
            assert code_limit == sig_offset, f'签名未覆盖全部代码：{path}'
            page_size = 1 << page_power if page_power else code_limit
            assert n_code == math.ceil(code_limit / page_size)
            assert hash_offset - n_special * hash_size >= 44 and hash_offset + n_code * hash_size <= len(cd)
            digest = lambda value: hashlib.new(algo, value).digest()[:hash_size]
            for i in range(n_code):
                actual = digest(b[i * page_size:min((i + 1) * page_size, code_limit)])
                assert actual == cd[hash_offset + i * hash_size:hash_offset + (i + 1) * hash_size], f'代码页面哈希错误：{path} / {i}'
            checked_specials = []
            for slot in range(1, n_special + 1):
                stored = cd[hash_offset - slot * hash_size:hash_offset - (slot - 1) * hash_size]
                value = specials.get(slot) if slot in [1, 3] else blobs.get(slot)
                if stored == b'\0' * hash_size:
                    assert value is None, f'特殊槽有内容却未封印：{path} / {slot}'
                else:
                    assert value is not None and digest(value) == stored, f'特殊槽哈希错误：{path} / {slot}'
                    checked_specials.append(slot)
            if 0x10000 in blobs:
                assert blobs[0x10000] == bytes.fromhex('fade0b0100000008'), 'ad-hoc CMS 必须为空，不能误报商业信任验证'
            directories.append({'slot': kind, 'hash': algo, 'pages': n_code, 'specialSlots': checked_specials, 'cdhash': hashlib.new(algo, cd).digest()[:20].hex()})
        results.append({'architecture': 'arm64', 'codeDirectories': directories})
    return {'path': str(path), 'slices': results}


if __name__ == '__main__':
    app = Path(sys.argv[1]).resolve()
    assert app.name == 'DeskCodeClassicPreview.app'
    results = []
    for p in sorted(app.rglob('*')):
        if p.is_file() and not p.is_symlink():
            result = verify_file(p)
            if result:
                result['path'] = str(p.relative_to(app))
                results.append(result)
    assert len(results) >= 10
    print(json.dumps({'status': 'PASS', 'method': '独立 CodeDirectory 页面哈希 + Info/资源/requirements/entitlements 特殊槽，ADHOC 标记与空 CMS；非 Apple trust policy', 'machO': results}, ensure_ascii=False))
