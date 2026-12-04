#!/usr/bin/env python3
"""生成 DMG 用的 Finder 窗口布局文件 build/dmg/DS_Store（已提交到仓库，发版时不需要 Python）。

Finder 打开 DMG 时读取 .DS_Store：窗口大小、隐藏工具栏、背景图、图标大小和位置。
背景图通过 Mac 的“别名”记录定位，别名里写的是卷名 + 文件编号（CNID）+ 路径，
scripts/macdmg.mjs 生成镜像时会按同样的顺序创建文件，保证编号一致：
    /.background        → CNID 16（新建卷后的第一个对象）
    /.background/background.tiff → CNID 17
卷创建时间也会被写成 VOLUME_DATE（见 macdmg.mjs 里的 VOLUME_DATE_MAC），与别名一致。

依赖：python3 -m venv /tmp/dmgpy && /tmp/dmgpy/bin/pip install ds_store mac_alias
运行：/tmp/dmgpy/bin/python scripts/dmg-dsstore.py
"""
import datetime
import os
import sys

from ds_store import DSStore
from mac_alias import ALIAS_FIXED_DISK, ALIAS_KIND_FILE, Alias, TargetInfo, VolumeInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "dmg", "DS_Store")

VOLUME_NAME = b"DeskCode"
# 2026-01-01 00:00:00（Mac 纪元 1904-01-01 起的秒数 = 3850070400）
VOLUME_DATE = datetime.datetime(2026, 1, 1, 0, 0, 0, tzinfo=datetime.timezone.utc)
BG_DIR_CNID = 16
BG_FILE_CNID = 17

# 背景图 660×440；Finder 窗口高度 = 内容区 + 标题栏（约 28）
WIN_W, WIN_H = 660, 440 + 28
ICON_SIZE = 128
ICONS = {
    "DeskCode.app": (170, 170),
    "Applications": (490, 170),
    # 隐藏文件放到可视区域外（只有开启“显示隐藏文件”时才会看到）
    ".background": (110, 620),
    ".VolumeIcon.icns": (250, 620),
    ".DS_Store": (390, 620),
}


def background_alias():
    target = TargetInfo(
        ALIAS_KIND_FILE, b"background.tiff", BG_DIR_CNID, BG_FILE_CNID, VOLUME_DATE, b"\0\0\0\0", b"\0\0\0\0"
    )
    target.folder_name = b".background"
    target.posix_path = b"/.background/background.tiff"
    target.carbon_path = VOLUME_NAME + b":.background:\0background.tiff"
    target.cnid_path = [BG_DIR_CNID]
    a = Alias()
    a.target = target
    a.volume = VolumeInfo(VOLUME_NAME, VOLUME_DATE, b"H+", ALIAS_FIXED_DISK, 0, b"\0\0")
    a.volume.posix_path = b"/Volumes/" + VOLUME_NAME
    return a.to_bytes()


def main():
    if sys.argv[1:] not in ([], ['--preview']):
        raise SystemExit('仅支持 --preview；不传则生成正式版布局。')
    preview = sys.argv[1:] == ['--preview']
    out = OUT + '-preview' if preview else OUT
    if os.path.exists(out):
        os.remove(out)
    bwsp = {
        "ShowStatusBar": False,
        "WindowBounds": f"{{{{200, 120}}, {{{WIN_W}, {WIN_H}}}}}",
        "ContainerShowSidebar": False,
        "PreviewPaneVisibility": False,
        "SidebarWidth": 180,
        "ShowTabView": False,
        "ShowToolbar": False,
        "ShowPathbar": False,
        "ShowSidebar": False,
    }
    icvp = {
        "viewOptionsVersion": 1,
        "backgroundType": 2,
        "backgroundImageAlias": background_alias(),
        "backgroundColorRed": 1.0,
        "backgroundColorGreen": 1.0,
        "backgroundColorBlue": 1.0,
        "gridOffsetX": 0.0,
        "gridOffsetY": 0.0,
        "gridSpacing": 100.0,
        "arrangeBy": "none",
        "showIconPreview": False,
        "showItemInfo": False,
        "labelOnBottom": True,
        "textSize": 12.0,
        "iconSize": float(ICON_SIZE),
        "scrollPositionX": 0.0,
        "scrollPositionY": 0.0,
    }
    icons = ICONS
    if preview:
        bwsp['WindowBounds'] = '{{200, 120}, {530, 260}}'
        icvp['backgroundType'] = 0
        del icvp['backgroundImageAlias']
        icvp['iconSize'] = 96.0
        icons = {'DeskCodePreview.app': (145, 105), 'Applications': (390, 105)}
    with DSStore.open(out, "w+") as d:
        d["."]["vSrn"] = ("long", 1)
        d["."]["bwsp"] = bwsp
        d["."]["icvp"] = icvp
        d["."]["icvl"] = ("type", b"icnv")
        for name, pos in icons.items():
            d[name]["Iloc"] = pos
    print(f"已生成 {out}（{os.path.getsize(out)} 字节）")


if __name__ == "__main__":
    main()
