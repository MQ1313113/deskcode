#!/usr/bin/env python3
"""读取最终 app 的所有 CodeResources，验证资源哈希与链接；不访问用户目录。"""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import sys
from classic_macho import bundle_binary, verify_file
app = Path(sys.argv[1]).resolve()
assert app.name == 'DeskCodeClassicPreview.app'
reports = []
for current, dirs, names in os.walk(app, followlinks=False):
    dirs[:] = [n for n in dirs if not (Path(current) / n).is_symlink()]
    if Path(current).name != '_CodeSignature' or 'CodeResources' not in names:
        continue
    path = Path(current) / 'CodeResources'
    base = path.parent.parent
    data = plistlib.loads(path.read_bytes())
    checked = links = nested = 0
    for table in ['files', 'files2']:
        for name, value in data.get(table, {}).items():
            target = base / name
            assert target.resolve().is_relative_to(app), f'资源越界：{name}'
            if isinstance(value, bytes):
                assert hashlib.sha1(target.read_bytes()).digest() == value, f'SHA1 资源不符：{target}'
                checked += 1
            elif isinstance(value, dict):
                if 'symlink' in value:
                    assert target.is_symlink() and os.readlink(target) == value['symlink'], f'资源链接不符：{target}'
                    links += 1
                for key, algo in [('hash', 'sha1'), ('hash2', 'sha256')]:
                    if key in value:
                        assert getattr(hashlib, algo)(target.read_bytes()).digest() == value[key], f'{algo} 资源不符：{target}'
                        checked += 1
                if 'cdhash' in value:
                    assert target.exists(), f'嵌套代码不存在：{target}'
                    binary = bundle_binary(target) if target.is_dir() else target.resolve()
                    code = verify_file(binary)
                    assert code, f'嵌套代码不是签名 Mach-O：{target}'
                    hashes = [cd['cdhash'] for s in code['slices'] for cd in s['codeDirectories']]
                    assert value['cdhash'].hex() in hashes, f'嵌套代码 cdhash 与外层封印不符：{target}'
                    nested += 1
    reports.append({'path': str(path.relative_to(app)), 'resourceHashes': checked, 'symlinks': links, 'nestedCodeReferences': nested})
assert reports and sum(r['resourceHashes'] for r in reports) > 10
print(json.dumps({'status': 'PASS', 'seals': reports}, ensure_ascii=False))
