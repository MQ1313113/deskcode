#!/bin/sh
# 正式版本仅交付本地附件，在线安装与外部发布入口保持停用。
printf '%s\n' '在线安装入口已停用。请先校验 SHA256SUMS.txt，再使用正式 DeskCode 的 DMG 拖拽安装或完整签名 ZIP；详情见随附件提供的中文安装说明。' >&2
exit 2
