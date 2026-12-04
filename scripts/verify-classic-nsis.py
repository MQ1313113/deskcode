#!/usr/bin/env python3
"""解码真实 NSIS 安装器脚本头；不运行安装程序。"""
import json
from pathlib import Path
import struct
import sys
import zlib
b = Path(sys.argv[1]).read_bytes()
sig = b'\xef\xbe\xad\xdeNullsoftInst'
i = b.find(sig)
assert i >= 4 and b.find(sig, i + 1) < 0, 'NSIS 第一头不唯一'
header_length = struct.unpack_from('<I', b, i + 16)[0]
block = i + 24
encoded_length = struct.unpack_from('<I', b, block)[0]
data = b[block + 4:block + 4 + (encoded_length & 0x7fffffff)]
# 当前 electron-builder NSIS 使用非 solid 的 zlib；其他编码应失败而非跳过身份检查。
header = zlib.decompress(data, -15) if encoded_length & 0x80000000 else data
assert len(header) == header_length, 'NSIS 实际脚本头尺寸不符'
text = header.decode('utf-16le', errors='replace')
required = ['DeskCodeClassicPreview', 'com.deskcode.classicpreview', '8fb7ca35-cbe3-4e1b-97ad-13c5eb8ef421', 'DeskCodeClassicPreview（经典预览版）', 'DeskCodeClassicPreview.exe']
for value in required:
    assert value.lower() in text.lower(), f'真实 NSIS 安装/卸载脚本头缺少独立身份：{value}'
for value in ['449b313d-1c20-4c5e-8cdd-2c697cb3c01e', 'ad7f3dad-3ce5-4621-91ab-0be12fbce2e6', 'com.deskcode.app', 'com.deskcode.preview', 'DeskCode.exe', 'DeskCodePreview.exe']:
    assert value.lower() not in text.lower(), f'NSIS 混入旧版身份：{value}'
print(json.dumps({'status': 'PASS', 'headerBytes': len(header), 'independentIdentity': required, 'oldStableAndPreviewIdentity': 'ABSENT', 'scope': '从最终 EXE 解码实际 NSIS 安装/卸载脚本头，非 builder 配置推断'}, ensure_ascii=False))
