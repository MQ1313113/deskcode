import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../src/renderer/src/styles/app.css'

const fixture = window as any
fixture.__calls = []
fixture.__pickMode = 'preview'
fixture.__confirmFail = false
fixture.__refreshFail = false
fixture.__refreshCount = 0
fixture.__preview = { token: 'token-one', root: '/fixture/项目', skipped: 3, truncated: false, rows: [
  { id: 'root-row', path: '/fixture/项目', name: '项目', suggested: 'project', allowed: ['project'], existing: [], reason: '所选项目目录', parentProjectPath: null },
  { id: 'plain-row', path: '/fixture/项目/普通', name: '普通', suggested: 'folder', allowed: ['project', 'task'], existing: [], reason: '普通文件夹需手动指定', parentProjectPath: '/fixture/项目' },
  { id: 'existing-row', path: '/fixture/项目/已存在', name: '已存在', suggested: 'task', allowed: ['task'], existing: ['task'], reason: '保留原编号和归属', parentProjectPath: '/fixture/原项目' }
] }
fixture.api = { classicDirectoryImport: {
  pick: async () => { fixture.__calls.push(['pick']); return fixture.__pickMode === 'cancel' ? null : structuredClone(fixture.__preview) },
  confirm: async (token: string, picks: unknown) => { fixture.__calls.push(['confirm', token, picks]); if (fixture.__confirmFail) throw new Error('injected confirm failure'); return { projectsAdded: 1, tasksAdded: 1, skipped: 0 } },
  cancel: async (token: string) => { fixture.__calls.push(['cancel', token]) }
} }
const { ClassicDirectoryImport } = await import('../../src/renderer/src/components/ClassicDirectoryImport')
function Fixture() {
  const [open, setOpen] = useState(false)
  return <><main><button id="open-import" onClick={() => setOpen(true)}>导入目录…</button><button id="background">背景按钮</button><div id="untouched">经典主界面夹具</div></main>{open && <ClassicDirectoryImport onClose={() => setOpen(false)} onImported={async () => { fixture.__refreshCount++; if (fixture.__refreshFail) throw new Error('injected refresh failure') }} />}</>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
