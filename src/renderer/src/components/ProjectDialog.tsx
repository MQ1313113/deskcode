import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, CircleAlert, FolderOpen, FolderPlus, ShieldCheck } from 'lucide-react'
import { projectNameError, PROJECT_NAME_MAX } from '@shared/projects'
import { api } from '../api'
import { useStore } from '../store'
import { baseName, cx, homeShort, isBroadDir } from '../utils'
import { Modal, Segmented, Spinner } from './ui'

/** 新建项目：在本地新建一个文件夹，或把电脑上已有的文件夹加为项目 */
export function ProjectDialog() {
  const dlg = useStore((s) => s.projectDialog)!
  const proj = useStore((s) => s.proj)
  const home = useStore((s) => s.app.home)
  const toast = useStore((s) => s.toast)
  const close = () => useStore.setState({ projectDialog: null })

  const [tab, setTab] = useState<'new' | 'existing'>(dlg.tab)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // —— 新建文件夹 ——
  const [name, setName] = useState('')
  const [parent, setParent] = useState(proj.defaultParent)
  const [git, setGit] = useState(proj.gitAvailable)
  const [claudeMd, setClaudeMd] = useState(true)
  const [intro, setIntro] = useState('')
  const [check, setCheck] = useState<{ path?: string; error?: string } | null>(null)

  // —— 使用已有文件夹 ——
  const [path, setPath] = useState(dlg.path ?? '')
  const [label, setLabel] = useState(dlg.path ? proj.names[dlg.path] || baseName(dlg.path) : '')
  const [trusted, setTrusted] = useState(false)
  const [trust, setTrust] = useState(true)

  // 打开时刷新一次（拿到最新的默认位置和 Git 状态）
  useEffect(() => {
    void api.projects.state().then((st) => {
      useStore.setState({ proj: st })
      setParent((p) => p || st.defaultParent)
      setGit((g) => g || st.gitAvailable)
    })
  }, [])

  const nameErr = name ? projectNameError(name) : null
  useEffect(() => {
    if (tab !== 'new' || !name || nameErr || !parent) return setCheck(null)
    let off = false
    const t = setTimeout(() => void api.projects.validate(parent, name).then((r) => !off && setCheck(r)), 120)
    return () => ((off = true), clearTimeout(t))
  }, [tab, name, parent, nameErr])

  useEffect(() => {
    if (!path) return
    void api.projects.isTrusted(path).then(setTrusted)
  }, [path])

  const sep = parent.includes('\\') ? '\\' : '/'
  const target = check?.path ?? (parent && name ? parent.replace(/[\\/]+$/, '') + sep + name : '')
  const newError = nameErr || check?.error || null
  const broad = !!path && isBroadDir(path, home)
  const inList = !!path && proj.mine.some((p) => p.path === path) && !proj.hidden.includes(path)
  const canNew = tab === 'new' && !!name && !newError && !!check?.path && !busy
  const canExisting = tab === 'existing' && !!path && !busy

  const changeParent = async () => {
    const p = await api.projects.pickParent(parent)
    if (p) setParent(p)
  }
  const pickFolder = async () => {
    const p = await api.projects.pickExisting()
    if (!p) return
    setPath(p)
    // 之前移除过的项目：沿用当时的显示名称
    setLabel(useStore.getState().proj.names[p] || baseName(p))
    setTrust(!isBroadDir(p, home))
    setErr(null)
  }

  const submit = async () => {
    if (tab === 'new' ? !canNew : !canExisting) return
    setBusy(true)
    setErr(null)
    try {
      const r =
        tab === 'new'
          ? await api.projects.create({ mode: 'new', parent, name, git: git && proj.gitAvailable, claudeMd, intro: claudeMd ? intro : '' })
          : await api.projects.create({ mode: 'existing', path, name: label, trust: trust && !trusted })
      if (!r.ok || !r.path) {
        setErr(r.error || '创建失败')
        return
      }
      close()
      const shown = tab === 'new' ? name : label.trim() || baseName(r.path)
      if (r.warnings?.length) toast(`已创建项目「${shown}」，但${r.warnings[0]}`)
      else toast(tab === 'new' ? `已创建项目「${shown}」` : r.already ? `「${shown}」已在项目列表中` : `已添加项目「${shown}」`)
      await useStore.getState().projectReady(r.path)
    } finally {
      setBusy(false)
    }
  }
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) (e.preventDefault(), void submit())
  }

  const parentShort = useMemo(() => homeShort(parent, home), [parent, home])
  const gitTip = !proj.gitAvailable ? '未检测到 Git，请先在环境检测中安装' : git ? '创建项目时初始化 Git 仓库，可记录和回退改动' : '创建项目时不初始化 Git 仓库'
  const claudeMdTip = claudeMd ? '创建项目说明文件，供 Claude 开始任务时读取' : '不创建项目说明文件，可稍后从项目菜单添加'
  const trustTip = trust ? `${broad ? '范围很大的目录：' : ''}添加时信任，允许 Claude 读取、修改文件并运行命令` : '暂不信任，首次开始任务时会再次询问'

  return (
    <Modal
      title={<span className="row gap"><FolderPlus size={16} /> 新建项目</span>}
      width={540}
      className="svc-dialog proj-dialog"
      onClose={close}
      footer={
        <>
          <button className="btn" onClick={close}>取消</button>
          <button className="btn primary solid" disabled={tab === 'new' ? !canNew : !canExisting} onClick={() => void submit()}>
            {busy && <Spinner size={13} />} {tab === 'new' ? '创建项目' : '添加项目'}
          </button>
        </>
      }
    >
      <div className="form">
        <Segmented
          value={tab}
          onChange={(v) => (setTab(v), setErr(null))}
          options={[
            { value: 'new', label: '新建文件夹' },
            { value: 'existing', label: '使用已有文件夹' }
          ]}
        />
        {tab === 'new' ? (
          <>
            <label className="fld">
              <span>项目名称</span>
              <input className="input" autoFocus value={name} maxLength={PROJECT_NAME_MAX} placeholder="例如：my-app" onChange={(e) => (setName(e.target.value), setErr(null))} onKeyDown={onEnter} />
              <small>同时也是文件夹的名字，建议使用字母、数字和短横线</small>
            </label>
            <div className="fld">
              <span>存放位置</span>
              <div className="row">
                <div className="path-box" title={parent}>{parentShort || '未选择'}</div>
                <button className="btn" data-tip="选择新项目文件夹的存放位置" onClick={() => void changeParent()}>更改…</button>
              </div>
            </div>
            {name && (
              <div className={cx('proj-target', newError ? 'bad' : check?.path ? 'ok' : '')}>
                {newError ? <CircleAlert size={14} /> : check?.path ? <CheckCircle2 size={14} /> : <Spinner size={13} />}
                <div>
                  {target && <code title={target}>{homeShort(target, home)}</code>}
                  <small>{newError || (check?.path ? '将新建这个文件夹作为项目' : '正在检查…')}</small>
                </div>
              </div>
            )}
            <div className="chk-list">
              <label className={cx('chk-row', !proj.gitAvailable && 'disabled')} data-tip={gitTip}>
                <input type="checkbox" data-tip={gitTip} checked={git && proj.gitAvailable} disabled={!proj.gitAvailable} onChange={(e) => setGit(e.target.checked)} />
                <span>
                  <b>初始化 Git 仓库</b>
                  <small>{proj.gitAvailable ? '运行 git init，之后可以在「改动」里查看 Claude 改了什么、随时回退' : '未检测到 Git，可在左下角「环境检测」中一键安装'}</small>
                </span>
              </label>
              <label className="chk-row" data-tip={claudeMdTip}>
                <input type="checkbox" data-tip={claudeMdTip} checked={claudeMd} onChange={(e) => setClaudeMd(e.target.checked)} />
                <span>
                  <b>创建 CLAUDE.md</b>
                  <small>项目说明文件，Claude 每次在这个项目里开始任务都会先读它</small>
                </span>
              </label>
              {claudeMd && <textarea className="input" rows={3} value={intro} placeholder="项目简介（可选）：要做什么、用什么技术栈、有哪些约定…" onChange={(e) => setIntro(e.target.value)} />}
            </div>
          </>
        ) : (
          <>
            <div className="fld">
              <span>文件夹</span>
              <div className="row">
                <div className={cx('path-box', !path && 'empty')} title={path}>{path ? homeShort(path, home) : '还没有选择文件夹'}</div>
                <button className={cx('btn', !path && 'primary solid')} data-tip="把本机已有文件夹加为项目，不移动或复制原文件" onClick={() => void pickFolder()}>
                  <FolderOpen size={14} /> {path ? '重新选择…' : '选择文件夹…'}
                </button>
              </div>
            </div>
            {path && (
              <>
                <label className="fld">
                  <span>显示名称</span>
                  <input className="input" value={label} placeholder={baseName(path)} onChange={(e) => setLabel(e.target.value)} onKeyDown={onEnter} />
                  <small>只改 DeskCode 侧栏里显示的名字，不会重命名文件夹</small>
                </label>
                {broad && (
                  <div className="inline-warn danger">
                    <AlertTriangle size={14} /> 这是一个范围很大的目录，其中可能有大量个人文件，Claude 可以读取并修改它们。建议改选具体的项目文件夹。
                  </div>
                )}
                {trusted ? (
                  <div className="form-note row gap"><ShieldCheck size={14} /> 这个文件夹已信任，可以直接开始任务</div>
                ) : (
                  <div className="chk-list">
                    <label className="chk-row" data-tip={trustTip}>
                      <input type="checkbox" data-tip={trustTip} checked={trust} onChange={(e) => setTrust(e.target.checked)} />
                      <span>
                        <b>信任这个文件夹</b>
                        <small>Claude 可以读取、修改并运行其中的文件和命令；不勾选的话，第一次开始任务时会再问你</small>
                      </span>
                    </label>
                  </div>
                )}
                {inList && <div className="form-note">这个文件夹已经在项目列表中，点「添加项目」会直接打开它。</div>}
              </>
            )}
            {!path && <div className="form-note">选择电脑上已有的代码或文档文件夹。DeskCode 不会移动或复制它，Claude 直接在原位置工作；这个文件夹里在终端用过的 Claude 会话也会一起显示。</div>}
          </>
        )}
        {err && (
          <div className="inline-warn danger">
            <CircleAlert size={14} /> {err}
          </div>
        )}
      </div>
    </Modal>
  )
}
