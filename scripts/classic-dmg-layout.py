#!/usr/bin/env python3
"""生成独立经典预览 DMG 的简洁 Finder 布局；只写 worktree .cache。"""
from pathlib import Path
from ds_store import DSStore
root = Path(__file__).resolve().parents[1]
out = root / '.cache/classic-dmg/DS_Store'
out.parent.mkdir(parents=True, exist_ok=True)
if out.exists():
    out.unlink()
with DSStore.open(str(out), 'w+') as d:
    d['.']['vSrn'] = ('long', 1)
    d['.']['bwsp'] = {'ShowStatusBar': False, 'WindowBounds': '{{200, 120}, {660, 428}}', 'ShowToolbar': False, 'ShowSidebar': False, 'ShowPathbar': False}
    d['.']['icvp'] = {'viewOptionsVersion': 1, 'backgroundType': 1, 'backgroundColorRed': 0.97, 'backgroundColorGreen': 0.97, 'backgroundColorBlue': 0.99, 'gridOffsetX': 0.0, 'gridOffsetY': 0.0, 'gridSpacing': 100.0, 'arrangeBy': 'none', 'showIconPreview': False, 'showItemInfo': False, 'labelOnBottom': True, 'textSize': 12.0, 'iconSize': 112.0, 'scrollPositionX': 0.0, 'scrollPositionY': 0.0}
    d['.']['icvl'] = ('type', b'icnv')
    for name, pos in {'DeskCodeClassicPreview.app': (170, 170), 'Applications': (490, 170), '.VolumeIcon.icns': (250, 620), '.DS_Store': (390, 620)}.items():
        d[name]['Iloc'] = pos
print(out)
