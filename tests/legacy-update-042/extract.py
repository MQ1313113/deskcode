#!/usr/bin/env python3
"""Linux-only OS adapter: validate ZIP destinations, then use system unzip.

This is not a replacement updater: the exact v0.3.7 updater decides when to
extract and what layout is accepted. These additional guards only protect the
Linux test host and bound its disk usage. Native ditto/Windows behavior is not
claimed to be tested.
"""
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import sys
import zipfile

archive, destination = map(Path, sys.argv[1:])
base = Path('/tmp/dc042-legacy').resolve()
for p in (archive, destination):
    if not p.resolve().is_relative_to(base):
        raise SystemExit(f'拒绝访问测试目录外路径: {p}')
root = destination.resolve()
with zipfile.ZipFile(archive) as z:
    infos = z.infolist()
    links = set()
    for item in infos:
        name = PurePosixPath(item.filename)
        if name.is_absolute() or '..' in name.parts or '\\' in item.filename:
            raise SystemExit(f'拒绝不安全 ZIP 路径: {item.filename}')
        target = root.joinpath(*name.parts)
        if not target.resolve().is_relative_to(root):
            raise SystemExit(f'拒绝 ZIP 越界路径: {item.filename}')
        mode = item.external_attr >> 16
        if stat.S_ISLNK(mode):
            if item.file_size > 4096:
                raise SystemExit('异常长度 ZIP symlink')
            value = z.read(item).decode('utf-8')
            if not (target.parent / value).resolve().is_relative_to(root):
                raise SystemExit(f'拒绝 ZIP 越界符号链接: {item.filename} -> {value}')
            links.add(name)
    for item in infos:
        name = PurePosixPath(item.filename)
        if any(parent in links for parent in name.parents):
            raise SystemExit(f'拒绝经 ZIP 符号链接写入: {item.filename}')
    needed = sum(i.file_size for i in infos) + 64 * 1024 * 1024
    free = shutil.disk_usage(destination).free
    if needed > free:
        raise SystemExit(f'测试磁盘预检失败: 解压所需 {needed} bytes，当前可用 {free} bytes；未解包')
os.execve('/usr/bin/unzip', ['unzip', '-q', '-o', str(archive), '-d', str(destination)], os.environ)
