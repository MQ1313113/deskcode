#!/usr/bin/env python3
"""解码最终 NSIS 脚本头，核验旧 installed helper 依赖的正式键名；不运行安装。"""
import json
from pathlib import Path
import re
import struct
import sys
import zlib
assert len(sys.argv) in (2, 3), '用法：verify-classic-nsis.py installer.exe [target-version]'
version = sys.argv[2] if len(sys.argv) == 3 else json.loads((Path(__file__).resolve().parent.parent / 'package.json').read_text())['version']
assert re.fullmatch(r'\d+\.\d+\.\d+', version), '必须指定稳定目标版本'
b = Path(sys.argv[1]).read_bytes()
sig = b'\xef\xbe\xad\xdeNullsoftInst'
i = b.find(sig)
assert i >= 4 and b.find(sig, i + 1) < 0, 'NSIS 第一头不唯一'
header_length = struct.unpack_from('<I', b, i + 16)[0]
block = i + 24
encoded_length = struct.unpack_from('<I', b, block)[0]
data = b[block + 4:block + 4 + (encoded_length & 0x7fffffff)]
header = zlib.decompress(data, -15) if encoded_length & 0x80000000 else data
assert len(header) == header_length, 'NSIS 实际脚本头尺寸不符'
text = header.decode('utf-16le', errors='replace')
strings = text.split('\x00')
guid = '449b313d-1c20-4c5e-8cdd-2c697cb3c01e'
regkey = 'Software\\' + guid
unkey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid
required = ['DeskCode', 'com.deskcode.app', guid, 'DeskCode.exe', 'Uninstall DeskCode.exe', regkey, unkey, 'InstallLocation', 'DisplayVersion', version]
for value in required:
    # NSIS 将安装路径编码为变量控制码 + "\\DeskCode.exe"；只认完整路径后缀。
    executable_path = value == 'DeskCode.exe' and any(s.endswith('\\DeskCode.exe') for s in strings)
    assert value in strings or executable_path or (value == guid and value in text), f'真实 NSIS 脚本头缺少正式合同：{value}'
for value in ['8fb7ca35-cbe3-4e1b-97ad-13c5eb8ef421', 'ad7f3dad-3ce5-4621-91ab-0be12fbce2e6', 'com.deskcode.classicpreview', 'com.deskcode.preview', 'DeskCodeClassicPreview', 'DeskCodePreview.exe']:
    assert value.lower() not in text.lower(), f'NSIS 混入预览版身份：{value}'
print(json.dumps({'status': 'PASS', 'headerBytes': len(header), 'product': 'DeskCode', 'guid': guid, 'installLocationKey': 'HKCU\\' + regkey, 'uninstallKey': 'HKCU\\' + unkey, 'displayVersion': version, 'requiredScriptStrings': required, 'scope': '最终 EXE 解码的真实安装/卸载脚本头；不声称原生 Windows 安装已通过'}, ensure_ascii=False))
