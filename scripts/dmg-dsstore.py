#!/usr/bin/env python3
"""兼容入口：只生成经典预览版布局，不写 build 下的稳定版素材。"""
from pathlib import Path
import runpy
runpy.run_path(str(Path(__file__).with_name('classic-dmg-layout.py')), run_name='__main__')
