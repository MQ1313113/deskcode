#!/usr/bin/env node
// 经典预览版更新通道隔离；不生成旧产品更新 helper，也不写 src。
console.error('经典预览版禁止生成稳定版 Windows updater。请由主任务维护独立预览更新策略。')
process.exitCode = 2
