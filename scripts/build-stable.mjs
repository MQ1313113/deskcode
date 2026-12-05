#!/usr/bin/env node
// 正式生产构建只允许父代理完成源码验收后启动；不发布、不写源码。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { snapshot, BUILD_MARKER } from './classic-build-state.mjs'
import { identity } from './classic-packaging-tools.mjs'
import { SOURCE_MARKER } from './stable-release-config.mjs'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
assert(existsSync(SOURCE_MARKER), `父代理尚未准许：缺少 ${SOURCE_MARKER}，拒绝生产 build`)
identity(JSON.parse(readFileSync(join(root, 'package.json'))))
const before = snapshot(root).inputs
console.log('父代理已准许；唯一构建者开始正式生产 build。')
const child = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' })
assert.equal(child.status, 0, '生产 build 失败，不写完成标记')
const state = snapshot(root)
assert.deepEqual(state.inputs, before, '生产 build 期间输入变化，拒绝交付')
mkdirSync(dirname(BUILD_MARKER), { recursive: true })
writeFileSync(BUILD_MARKER, Object.entries(state.outputs).map(([name, item]) => `${item.sha256}  ${name}`).join('\n') + '\n')
console.log(`生产 build 成功，完整 out 指纹写入 ${BUILD_MARKER}`)
