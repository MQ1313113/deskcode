#!/usr/bin/env python3
"""生成 DMG 窗口背景 build/dmg/background.tiff（1x + 2x 两页，Retina 屏自动用高清那页）。

只在修改 build/dmg/background.html 之后需要重新运行；生成的文件已提交到仓库，发版时不需要 Python。

依赖：chromium（或 google-chrome）、Python 包 tifffile numpy pillow
    python3 -m venv /tmp/dmgpy && /tmp/dmgpy/bin/pip install tifffile numpy pillow
    /tmp/dmgpy/bin/python scripts/make-dmg-assets.py
"""
import os
import shutil
import subprocess
import sys
import tempfile

import numpy as np
import tifffile
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "build", "dmg", "background.html")
OUT = os.path.join(ROOT, "build", "dmg", "background.tiff")
W, H = 660, 440


def browser():
    for name in ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable"):
        p = shutil.which(name)
        if p:
            return p
    mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    if os.path.exists(mac):
        return mac
    sys.exit("没有找到 chromium / Chrome，无法渲染背景图")


def render(scale, out):
    subprocess.run(
        [
            browser(), "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
            f"--force-device-scale-factor={scale}", f"--window-size={W},{H}",
            f"--screenshot={out}", "file://" + SRC,
        ],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    img = Image.open(out).convert("RGB")
    if img.size != (W * scale, H * scale):
        img = img.crop((0, 0, W * scale, H * scale))
    return np.asarray(img)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        one = render(1, os.path.join(tmp, "bg1.png"))
        two = render(2, os.path.join(tmp, "bg2.png"))
        Image.fromarray(two).save(os.path.join(ROOT, "build", "dmg", "background-preview@2x.png"))
    with tifffile.TiffWriter(OUT) as tw:
        tw.write(one, photometric="rgb", compression="zlib", resolution=(72, 72), resolutionunit="INCH")
        tw.write(two, photometric="rgb", compression="zlib", resolution=(144, 144), resolutionunit="INCH")
    print(f"已生成 {OUT}（{os.path.getsize(OUT) // 1024} KB，{one.shape[1]}x{one.shape[0]} + {two.shape[1]}x{two.shape[0]}）")


if __name__ == "__main__":
    main()
