#!/usr/bin/env python3
"""先验证 ZIP 中实际的路径/Unix 权限/符号链接，再由调用者真实解包校验字节。"""
import json
from pathlib import PurePosixPath
import stat
import sys
import zipfile
archive, platform = sys.argv[1:]
with zipfile.ZipFile(archive) as z:
    entries = z.infolist()
    names = [i.filename for i in entries]
    assert len(names) == len(set(names)), 'ZIP 路径重复'
    links = []
    for i in entries:
        p = PurePosixPath(i.filename)
        assert not p.is_absolute() and '..' not in p.parts and '\\' not in i.filename, 'ZIP 危险路径'
        assert i.file_size < 512 * 1024 * 1024, 'ZIP 单项过大'
        if platform == 'mac':
            assert p.parts[0] == 'DeskCode.app', 'Mac ZIP 顶层不是 DeskCode.app'
            mode = i.external_attr >> 16
            assert i.create_system == 3, 'Mac ZIP 丢失 Unix 属性'
            assert stat.S_IFMT(mode) in [stat.S_IFREG, stat.S_IFDIR, stat.S_IFLNK], 'Mac ZIP 有特殊文件'
            if stat.S_ISLNK(mode):
                target = z.read(i).decode('utf8')
                assert not PurePosixPath(target).is_absolute(), 'app 内不允许绝对符号链接'
                links.append({'path': i.filename, 'target': target})
            else:
                assert mode & 0o7022 == 0, 'Mac ZIP 含特殊权限或组/其他人可写'
                assert mode & (0o055 if i.is_dir() else 0o044) == (0o055 if i.is_dir() else 0o044), 'Mac ZIP 不可读/遍历'
    assert sum(i.file_size for i in entries) < 1024 * 1024 * 1024, 'ZIP 解压体积过大'
    if platform == 'mac':
        assert len(links) > 0, 'Mac ZIP 的框架符号链接缺失'
    else:
        assert 'DeskCode.exe' in names and 'resources/app.asar' in names, 'portable ZIP 缺少根 EXE 或 ASAR'
    print(json.dumps({'status': 'PASS', 'entries': len(entries), 'uncompressedBytes': sum(i.file_size for i in entries), 'symlinks': links, 'scope': '最终 ZIP 中心目录 Unix 模式/路径/符号链接内容；另须真实解包与签名基线比较'}, ensure_ascii=False))
