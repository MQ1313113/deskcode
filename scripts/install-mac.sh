#!/bin/sh
# 经典预览版不允许从 releases/latest 在线替换正式应用。
printf '%s\n' '本分支在线安装脚本已停用。请校验并手动安装 DeskCodeClassicPreview 专用 DMG，不得覆盖 DeskCode 或 DeskCodePreview。' >&2
exit 2
