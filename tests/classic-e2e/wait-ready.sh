#!/bin/bash
set -euo pipefail
# 只等待父任务冻结标记，不触发构建；最长 15 分钟。
for ((n=0;n<450;n++)); do
 if [[ -f /tmp/dc-classic/build.ready ]]; then
  printf '父任务冻结构建已就绪：\n'; cat /tmp/dc-classic/build.ready; exit 0
 fi
 if ((n % 15 == 0)); then printf '仍在等待 /tmp/dc-classic/build.ready（%s 秒）\n' "$((n*2))"; fi
 sleep 2
done
printf '等待冻结构建超时，产品 UI 尚未执行。\n' >&2
exit 1
