import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { AlertTriangle, Brain, Eraser, Eye, FolderOpen, FolderTree, GitFork, Undo2 } from 'lucide-react'
import { DEFAULT_PREFS, type DirMode, type MemoryInfo, type MemoryMode, type MemScope, type OrganizeResult } from '@shared/types'
import { api } from '../api'
import { useStore } from '../store'
import { baseName, cx, homeShort, isBroadDir, relTime } from '../utils'
import { Modal, Select, Spinner } from './ui'

// ---------- 文案 ----------
export const DIR_OPTIONS: { value: DirMode; label: string; short: string; hint: string; desc: string }[] = [
  { value: 'folder', label: '专属文件夹（推荐）', short: '专属文件夹', hint: '每个任务一个自己的文件夹', desc: '在项目里给每个任务建一个自己的文件夹，它的文件都放在里面，不会和项目里其他任务混在一起。' },
  { value: 'worktree', label: '独立副本（Git）', short: '独立副本', hint: '独立的 Git 副本和分支', desc: '给每个任务一份独立的代码副本，有自己的分支，改动不会影响其他任务。代码类任务建议选这个。' },
  { value: 'shared', label: '直接用项目文件夹', short: '项目文件夹', hint: '和其他任务共用项目文件夹', desc: '所有任务都在项目文件夹里工作（以前的做法），文件会混在一起。' }
]
export const MEM_OPTIONS: { value: MemoryMode; label: string; short: string; hint: string; desc: string }[] = [
  { value: 'task', label: '按任务（推荐）', short: '按任务', hint: '每个任务各记各的', desc: '每个任务单独一份，互不影响，不会串。' },
  { value: 'project', label: '按项目', short: '按项目', hint: '项目里所有任务共用一份', desc: '项目里所有任务共用一份：一个任务记下的内容，其他任务也能用到。' },
  { value: 'off', label: '不记', short: '不记', hint: 'Claude 不读取也不保存', desc: 'Claude 不读取、也不保存它自己的记忆。' }
]
export const MEM_SHORT: Record<MemoryMode, string> = { task: '按任务', project: '按项目', off: '不记' }
const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`)

/** 单选列表：每项有标题和说明；off 有值时该项不可选并显示原因 */
export function OptionList<T extends string>({ value, options, onChange, disabled }: { value: T; options: { value: T; label: string; desc: string; off?: string }[]; onChange: (v: T) => void; disabled?: boolean }) {
  return (
    <div className="opt-list" role="radiogroup">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} disabled={disabled || !!o.off} className={cx('opt', o.value === value && 'on')} onClick={() => onChange(o.value)}>
          <span className="opt-dot" />
          <span className="opt-main">
            <b>{o.label}</b>
            <small>{o.off ? `不能用：${o.off}` : o.desc}</small>
          </span>
        </button>
      ))}
    </div>
  )
}

// ---------- 新建任务页：工作文件夹与记忆 ----------
export function TaskSetupRow() {
  const draft = useStore((s) => s.draft)
  const proj = useStore((s) => s.proj)
  const app = useStore((s) => s.app)
  const patch = useStore((s) => s.patchDraft)
  const openPrefs = useStore((s) => s.openPrefs)
  const [wt, setWt] = useState<{ ok: boolean; why?: string } | null>(null)
  useEffect(() => {
    setWt(null)
    if (!draft.cwd) return
    let live = true
    api.projects.dirOptions(draft.cwd).then((r) => live && setWt(r.worktree)).catch(() => undefined)
    return () => {
      live = false
    }
  }, [draft.cwd])
  if (!draft.cwd) return null
  const prefs = proj.prefs[draft.cwd] ?? DEFAULT_PREFS
  const broad = isBroadDir(draft.cwd, app.home)
  const wtBad = !!wt && !wt.ok
  const want: DirMode = broad ? 'shared' : (draft.dir ?? prefs.dir)
  const dir: DirMode = want === 'worktree' && wtBad ? 'folder' : want
  const mem: MemoryMode = draft.memory ?? prefs.memory
  const name = proj.names[draft.cwd] || baseName(draft.cwd)
  const dirNote = broad
    ? '这是范围很大的目录，任务会直接在里面工作，不会单独建文件夹。'
    : want === 'worktree' && wtBad
      ? `这个项目现在不能建独立副本（${wt?.why || '不是 Git 项目'}），改用专属文件夹。`
      : dir === 'folder'
        ? `会在「${name}」里给这个任务建一个专属文件夹，它的文件都放在里面，不会和项目里其他任务混在一起。`
        : dir === 'worktree'
          ? '会给这个任务建一份独立的 Git 副本（有自己的分支），改动不会影响项目里其他任务。'
          : `这个任务和项目里其他任务共用「${name}」，文件会混在一起。`
  const memNote = mem === 'task' ? '记忆只属于这个任务。' : mem === 'project' ? '记忆和项目里其他任务共用。' : 'Claude 不记忆。'
  return (
    <div className="setup">
      <div className="setup-row">
        <span className="setup-lab">工作文件夹</span>
        <Select
          value={dir}
          tip={`设置本次任务的工作位置。${dirNote}`}
          width={300}
          items={DIR_OPTIONS.map((o) => ({
            value: o.value,
            label: o.label,
            hint: o.value === 'worktree' && wtBad ? `不能用：${wt?.why || '不是 Git 项目'}` : o.hint,
            disabled: broad ? o.value !== 'shared' : o.value === 'worktree' && wtBad,
            icon: o.value === 'worktree' ? <GitFork size={14} /> : <FolderTree size={14} />
          }))}
          onChange={(v) => patch({ dir: v as DirMode })}
          render={() => (
            <>
              {dir === 'worktree' ? <GitFork size={13} /> : <FolderTree size={13} />}
              <b>{DIR_OPTIONS.find((o) => o.value === dir)?.short}</b>
            </>
          )}
        />
        <span className="setup-lab">记忆</span>
        <Select
          value={mem}
          tip={`选择本次任务的记忆范围；${mem === 'off' ? 'Claude 不读取也不保存自己的记忆，CLAUDE.md 不受影响' : memNote}`}
          width={280}
          items={MEM_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: o.hint, icon: <Brain size={14} /> }))}
          onChange={(v) => patch({ memory: v as MemoryMode })}
          render={() => (
            <>
              <Brain size={13} />
              <b>{MEM_SHORT[mem]}</b>
            </>
          )}
        />
        <button className="link-btn" onClick={() => openPrefs(draft.cwd)} data-tip="设置这个项目以后新建任务的工作位置与记忆默认值">默认设置…</button>
      </div>
      <div className="setup-note">
        {dirNote} {memNote}
      </div>
    </div>
  )
}

// ---------- 记忆文件列表（任务的 / 项目共用的） ----------
export function MemoryFilesBox({ scope, version = 0, extra, onChanged }: { scope: MemScope; version?: number; extra?: (info: MemoryInfo) => ReactNode; onChanged?: () => void }) {
  const app = useStore((s) => s.app)
  const toast = useStore((s) => s.toast)
  const [info, setInfo] = useState<MemoryInfo | null | undefined>(undefined)
  const [open, setOpen] = useState<string | null>(null)
  const [text, setText] = useState<{ ok: boolean; text?: string; error?: string } | null>(null)
  const [confirm, setConfirm] = useState(false)
  const load = useCallback(async () => setInfo(await api.memory.info(scope)), [scope.taskId, scope.project]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setOpen(null)
    setConfirm(false)
    void load()
  }, [load, version])
  const view = async (name: string) => {
    if (open === name) return setOpen(null)
    setOpen(name)
    setText(null)
    setText(await api.memory.read(scope, name))
  }
  const finder = app.platform === 'darwin' ? '访达' : '资源管理器'
  if (info === undefined) return <div className="mem-box"><Spinner size={14} /></div>
  if (!info) return <div className="mem-box muted">找不到这份记忆</div>
  if (info.mode === 'off' || !info.dir) return <div className="mem-box muted">现在是「不记」：Claude 不读取，也不保存它自己的记忆。</div>
  return (
    <div className="mem-box">
      <div className="mem-path">
        <code title={info.dir}>{homeShort(info.dir, app.home)}</code>
        <button className="link-btn" data-tip={`在${finder}中显示这份记忆的文件夹`} onClick={() => void api.memory.reveal(scope)}>
          <FolderOpen size={13} /> 在{finder}中打开
        </button>
      </div>
      {info.files.length === 0 ? (
        <div className="mem-empty">还没有记忆。Claude 在对话中觉得值得记住的内容（你的偏好、约定、踩过的坑）会保存在这里。</div>
      ) : (
        <ul className="mem-files">
          {info.files.map((f) => (
            <li key={f.name}>
              <div className="mem-file">
                <span className="mem-name" title={f.name}>{f.name}</span>
                <small>{fmtSize(f.size)} · {relTime(f.mtime)}</small>
                <button className="link-btn" aria-expanded={open === f.name} data-tip={open === f.name ? '收起记忆文件预览' : '只读预览这份记忆文件的内容'} onClick={() => void view(f.name)}>
                  <Eye size={13} /> {open === f.name ? '收起' : '查看'}
                </button>
              </div>
              {open === f.name && <pre className="mem-pre">{text ? (text.ok ? text.text || '（空文件）' : text.error || '读取失败') : '读取中…'}</pre>}
            </li>
          ))}
        </ul>
      )}
      {extra?.(info)}
      {info.files.length > 0 &&
        (confirm ? (
          <div className="mem-confirm">
            <AlertTriangle size={14} /> 清空后无法恢复（共 {info.files.length} 个文件）。
            <button className="btn" onClick={() => setConfirm(false)}>取消</button>
            <button
              className="btn warn"
              data-tip={`永久删除这份记忆的 ${info.files.length} 个文件，无法恢复`}
              onClick={() =>
                void api.memory.clear(scope).then((n) => {
                  setConfirm(false)
                  toast(`已清空 ${n} 项记忆`)
                  void load()
                  onChanged?.()
                })
              }
            >
              确定清空
            </button>
          </div>
        ) : (
          <button className="link-btn danger" data-tip={info.mode === 'project' ? '确认后清空项目共用记忆，会影响共用它的任务；不影响 CLAUDE.md' : '确认后清空这个任务的记忆，不影响项目记忆或 CLAUDE.md'} onClick={() => setConfirm(true)}>
            <Eraser size={13} /> 清空这份记忆…
          </button>
        ))}
    </div>
  )
}

// ---------- 任务的记忆面板 ----------
export function MemoryPanel() {
  const id = useStore((s) => s.memoryFor)
  const task = useStore((s) => s.tasks.find((t) => t.id === s.memoryFor))
  if (!id || !task) return null
  return <MemoryPanelInner key={id} id={id} />
}
function MemoryPanelInner({ id }: { id: string }) {
  const task = useStore((s) => s.tasks.find((t) => t.id === id))!
  const proj = useStore((s) => s.proj)
  const refresh = useStore((s) => s.refreshTasks)
  const toast = useStore((s) => s.toast)
  const close = () => useStore.setState({ memoryFor: null })
  const [ver, setVer] = useState(0)
  const [busy, setBusy] = useState(false)
  const mode: MemoryMode = task.memory ?? 'project'
  const legacy = !task.memory
  const projName = proj.names[task.dirOf || task.group] || baseName(task.dirOf || task.group)
  const change = async (m: MemoryMode) => {
    if (m === mode) return
    setBusy(true)
    const r = await api.tasks.setMemory(task.id, m)
    setBusy(false)
    if (!r.ok) return toast(r.error || '没能修改')
    await refresh()
    setVer((v) => v + 1)
    toast(`记忆已改为「${MEM_SHORT[m]}」，从下一条消息起生效`)
  }
  return (
    <Modal
      title="记忆"
      width={620}
      onClose={close}
      className="mem-modal"
      footer={<button className="btn primary solid" onClick={close}>完成</button>}
    >
      <p className="muted mem-tip">
        Claude 会把你的偏好、约定、踩过的坑记下来，下次直接用。这里决定「{task.title}」的记忆放在哪：
      </p>
      <OptionList value={mode} disabled={busy} onChange={(v) => void change(v)} options={MEM_OPTIONS.map((o) => ({ value: o.value, label: o.value === 'project' ? `按项目（和「${projName}」里的其他任务共用）` : o.label, desc: o.desc }))} />
      {legacy && <p className="muted mem-tip">这是以前建的任务，一直是按项目记忆。改成「按任务」后，从下一条消息起它单独记一份。</p>}
      <p className="muted mem-tip">项目说明（CLAUDE.md）和你自己的全局 CLAUDE.md 不受影响：项目里所有任务始终都会读取。</p>
      <div className="mem-title">{mode === 'task' ? '这个任务的记忆' : mode === 'project' ? '项目共用的记忆' : '当前记忆'}</div>
      <MemoryFilesBox
        scope={{ taskId: id }}
        version={ver}
        extra={(info) =>
          mode === 'task' && info.projectFiles > 0 ? (
            <div className="mem-copy">
              项目共用的记忆里有 {info.projectFiles} 个文件。
              <button
                className="btn"
                data-tip="复制项目共用记忆到这个任务，不覆盖同名文件"
                onClick={() =>
                  void api.memory.copyFromProject(id).then((n) => {
                    toast(n ? `已复制 ${n} 个文件给这个任务` : '没有需要复制的文件（同名的不会覆盖）')
                    setVer((v) => v + 1)
                  })
                }
              >
                复制一份给这个任务
              </button>
            </div>
          ) : null
        }
      />
    </Modal>
  )
}

// ---------- 项目：任务与记忆的默认设置 ----------
export function ProjectPrefsDialog() {
  const path = useStore((s) => s.prefsFor)
  if (!path) return null
  return <PrefsInner key={path} path={path} />
}
function PrefsInner({ path }: { path: string }) {
  const proj = useStore((s) => s.proj)
  const app = useStore((s) => s.app)
  const organize = useStore((s) => s.organize)
  const setPrefs = useStore((s) => s.setProjectPrefs)
  const openOrganize = useStore((s) => s.openOrganize)
  const close = () => useStore.setState({ prefsFor: null })
  const [wt, setWt] = useState<{ ok: boolean; why?: string } | null>(null)
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    void api.projects.dirOptions(path).then((r) => setWt(r.worktree)).catch(() => undefined)
  }, [path])
  const prefs = proj.prefs[path] ?? DEFAULT_PREFS
  const name = proj.names[path] || baseName(path)
  const broad = isBroadDir(path, app.home)
  const inPlan = organize?.projects.find((p) => p.path === path)
  const save = async (p: Partial<typeof prefs>) => {
    if (await setPrefs(path, p)) {
      setSaved(true)
      setTimeout(() => setSaved(false), 1600)
    }
  }
  return (
    <Modal
      title={`任务与记忆 · ${name}`}
      width={640}
      onClose={close}
      className="mem-modal"
      footer={
        <>
          {saved && <span className="note-file">已保存</span>}
          <button className="btn primary solid" onClick={close}>完成</button>
        </>
      }
    >
      <div className="mem-title">新建任务时的工作文件夹</div>
      {broad ? (
        <div className="inline-warn"><AlertTriangle size={14} /> 这是范围很大的目录，任务会直接在里面工作，不会单独建文件夹。建议把项目设成具体的文件夹。</div>
      ) : (
        <OptionList
          value={prefs.dir}
          onChange={(v) => void save({ dir: v })}
          options={DIR_OPTIONS.map((o) => ({ value: o.value, label: o.label, desc: o.desc, off: o.value === 'worktree' && wt && !wt.ok ? wt.why || '不是 Git 项目' : undefined }))}
        />
      )}
      <div className="mem-title">新建任务时的记忆</div>
      <OptionList value={prefs.memory} onChange={(v) => void save({ memory: v })} options={MEM_OPTIONS.map((o) => ({ value: o.value, label: o.label, desc: o.desc }))} />
      <p className="muted mem-tip">只对以后新建的任务生效，已有的任务不受影响（每个任务的记忆方式可以在任务顶部的「记忆」里单独改）。项目说明（CLAUDE.md）始终是项目里所有任务共用的，你自己的全局 CLAUDE.md 所有任务也都会读取。</p>
      {inPlan && (
        <div className="mem-copy">
          这个项目里有 {inPlan.tasks.length} 个任务还直接在项目文件夹里工作，文件会混在一起。
          <button className="btn" data-tip="预览整理方案，让旧任务以后各用专属文件夹，不移动原文件" onClick={() => (close(), openOrganize(path))}>整理任务文件夹…</button>
        </div>
      )}
      <div className="mem-title">项目共用的记忆</div>
      <p className="muted mem-tip">选了「按项目」的任务，以及以前建的任务，用的是这一份。</p>
      <MemoryFilesBox scope={{ project: path }} />
    </Modal>
  )
}

// ---------- 一键整理 ----------
export function OrganizeBanner() {
  const org = useStore((s) => s.organize)
  const open = useStore((s) => s.openOrganize)
  if (!org || !org.projects.length || org.dismissed) return null
  const n = org.projects.reduce((a, p) => a + p.tasks.length, 0)
  return (
    <div className="org-banner">
      <div className="org-banner-head">
        <FolderTree size={15} />
        <b>有 {n} 个任务还直接在项目文件夹里工作</b>
      </div>
      <small>分布在 {org.projects.length} 个项目里，文件会混在一起。可以一键整理成各自的文件夹，以前的文件不会被移动。</small>
      <div className="org-banner-act">
        <button className="btn primary solid sm" data-tip="先预览整理方案；原文件保留在项目文件夹，不会移动或删除" onClick={() => open()}>一键整理</button>
        <button className="btn sm" data-tip="隐藏这批任务的整理提醒，可从项目菜单再次打开" onClick={() => void api.organize.dismiss(org.sig).then(() => useStore.getState().refreshOrganize())}>
          以后再说
        </button>
      </div>
    </div>
  )
}

export function OrganizeDialog() {
  const open = useStore((s) => s.organizeOpen)
  if (!open) return null
  return <OrganizeInner only={open.only} />
}
function OrganizeInner({ only }: { only?: string }) {
  const org = useStore((s) => s.organize)
  const toast = useStore((s) => s.toast)
  const close = () => useStore.setState({ organizeOpen: null })
  const [sel, setSel] = useState<Record<string, boolean>>({})
  const [copyMem, setCopyMem] = useState(true)
  const [phase, setPhase] = useState<'preview' | 'working' | 'done'>('preview')
  const [res, setRes] = useState<OrganizeResult | null>(null)
  const [undoing, setUndoing] = useState(false)
  const projects = org?.projects ?? []
  const on = (p: string) => sel[p] ?? (only ? p === only : true)
  const chosen = projects.filter((p) => on(p.path))
  const nTasks = chosen.reduce((a, p) => a + p.tasks.filter((t) => !t.busy).length, 0)
  const nBusy = chosen.reduce((a, p) => a + p.tasks.filter((t) => t.busy).length, 0)
  const hasMem = chosen.some((p) => p.memoryFiles > 0)
  const copyMemTip = phase === 'working' ? '正在整理，暂时不能更改记忆复制选项' : copyMem ? '每个任务复制一份项目记忆，之后各记各的，不修改原记忆' : '不复制项目记忆，整理后的任务从空白记忆开始'
  const after = async () => {
    const s = useStore.getState()
    await Promise.all([s.refreshTasks(), s.refreshProjects(), s.refreshOrganize()])
  }
  const run = async () => {
    setPhase('working')
    const r = await api.organize.apply({ projects: chosen.map((p) => p.path), copyMemory: copyMem && hasMem })
    await after()
    if (!r.ok) {
      setPhase('preview')
      return toast(r.error || '没能整理')
    }
    setRes(r)
    setPhase('done')
  }
  const undo = async (batchId: string) => {
    setUndoing(true)
    const r = await api.organize.undo(batchId)
    setUndoing(false)
    await after()
    toast(r.ok ? `已撤销整理，任务回到原来的项目文件夹${r.skipped ? `（${r.skipped} 个任务没能撤销）` : ''}` : r.error || '没能撤销')
    if (r.ok) {
      setRes(null)
      setPhase('preview')
    }
  }
  const later = () => {
    if (org?.sig && projects.length) void api.organize.dismiss(org.sig).then(() => useStore.getState().refreshOrganize())
    close()
  }

  if (phase === 'done' && res?.batch) {
    const b = res.batch
    return (
      <Modal
        title="整理完成"
        width={600}
        onClose={close}
        className="org-modal"
        footer={
          <>
            <button className="btn" disabled={undoing} data-tip={undoing ? '正在恢复原来的工作位置' : '恢复任务原来的工作位置，已有文件的新文件夹会保留'} onClick={() => void undo(b.id)}>
              <Undo2 size={14} /> {undoing ? '撤销中…' : '撤销整理'}
            </button>
            <button className="btn primary solid" onClick={close}>完成</button>
          </>
        }
      >
        <p className="org-lead">已整理 {b.tasks.length} 个任务，每个都有自己的专属文件夹了。</p>
        <ul className="org-list">
          {b.tasks.map((t) => (
            <li key={t.id}>
              <span className="org-t" title={t.title}>{t.title}</span>
              <span className="org-arrow">→</span>
              <code title={t.to}>{baseName(t.to)}</code>
            </li>
          ))}
        </ul>
        {!!res.skipped && <div className="inline-warn"><AlertTriangle size={14} /> 另有 {res.skipped} 个任务正在运行或没能整理，这次没动。等它们空下来，再整理一次即可。</div>}
        <ul className="org-notes">
          <li>从这些任务的下一条消息起，Claude 在新的文件夹里工作，并会被告知以前的文件还在项目文件夹里。</li>
          <li>它们的记忆已改为「按任务」，各记各的。可以在任务顶部的「记忆」里查看或修改。</li>
          <li>不满意可以撤销：任务回到原来的项目文件夹；新文件夹里已经有文件的会保留，不会删除。</li>
        </ul>
      </Modal>
    )
  }

  const last = org?.last
  return (
    <Modal
      title="一键整理任务文件夹"
      width={660}
      onClose={phase === 'working' ? undefined : close}
      closable={phase !== 'working'}
      className="org-modal"
      footer={
        projects.length ? (
          <>
            <button className="btn" disabled={phase === 'working'} data-tip="关闭并隐藏这批任务的整理提醒，可从项目菜单再次打开" onClick={later}>以后再说</button>
            <button className="btn primary solid" disabled={phase === 'working' || nTasks === 0} data-tip={phase === 'working' ? '正在为任务创建专属文件夹，请稍候' : nTasks === 0 ? '请选择含有空闲任务的项目，运行中的任务会跳过' : '为所选项目的空闲任务创建专属文件夹，原文件不会移动或删除'} onClick={() => void run()}>
              {phase === 'working' ? (
                <>
                  <Spinner size={13} /> 正在整理…
                </>
              ) : (
                `一键整理（${nTasks} 个任务）`
              )}
            </button>
          </>
        ) : (
          <button className="btn primary solid" onClick={close}>完成</button>
        )
      }
    >
      {projects.length === 0 ? (
        <p className="org-lead">现在没有需要整理的任务：没有任务还直接在共用的项目文件夹里工作。</p>
      ) : (
        <>
          <p className="org-lead">下面这些项目里，有任务还直接在项目文件夹里工作，文件会和别的任务混在一起。整理后，每个任务有自己的专属文件夹（建在项目里），以后它新建、修改的文件都放在里面。</p>
          {projects.map((p) => (
            <div key={p.path} className={cx('org-proj', !on(p.path) && 'off')}>
              <label className="org-proj-head">
                <input type="checkbox" checked={on(p.path)} disabled={phase === 'working'} aria-label={`整理项目「${p.name}」的任务`} data-tip={phase === 'working' ? '整理期间不能更改项目选择' : on(p.path) ? '此项目的空闲任务将参与整理' : '此项目不参与本次整理'} onChange={(e) => setSel((s) => ({ ...s, [p.path]: e.target.checked }))} />
                <b>{p.name}</b>
                <small title={p.path}>{p.tasks.length} 个任务还在 {homeShort(p.path, useStore.getState().app.home)} 里直接工作</small>
              </label>
              <ul className="org-list">
                {p.tasks.map((t) => (
                  <li key={t.id} className={cx(t.busy && 'busy')}>
                    <span className="org-t" title={t.title}>{t.title}</span>
                    <span className="org-arrow">→</span>
                    <code title={t.to}>{baseName(t.to)}</code>
                    {t.busy && <i className="org-busy">正在运行，这次跳过</i>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {nBusy > 0 && <div className="inline-warn"><AlertTriangle size={14} /> 有 {nBusy} 个任务正在运行，这次不会整理它们。等它们空下来，再整理一次即可。</div>}
          <ul className="org-notes">
            <li>以前做的文件不会被移动或删除，还在项目文件夹里；这些任务的下一条消息里，Claude 会被告知。</li>
            <li>在终端里开始的历史会话、已归档的任务不动。</li>
            <li>整理后可以撤销。</li>
          </ul>
          {hasMem && (
            <label className="org-check" data-tip={copyMemTip}>
              <input type="checkbox" data-tip={copyMemTip} checked={copyMem} disabled={phase === 'working'} onChange={(e) => setCopyMem(e.target.checked)} />
              <span>
                <b>把项目原有的记忆复制给每个任务一份（推荐）</b>
                <small>整理后每个任务的记忆是单独一份。复制后它们一开始都带着项目里原有的记忆，之后各记各的；不复制的话，任务从空白记忆开始。</small>
              </span>
            </label>
          )}
        </>
      )}
      {last && (
        <div className="org-last">
          <span>
            上一次整理：{relTime(last.ts)}，{last.tasks.length} 个任务
          </span>
          <button className="btn" disabled={undoing || phase === 'working'} data-tip={undoing ? '正在撤销上一次整理' : '撤销上一次整理，恢复任务原来的工作位置；已有文件会保留'} onClick={() => void undo(last.id)}>
            <Undo2 size={14} /> {undoing ? '撤销中…' : '撤销那次整理'}
          </button>
        </div>
      )}
    </Modal>
  )
}
