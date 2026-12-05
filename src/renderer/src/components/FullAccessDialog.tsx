import { ShieldAlert } from 'lucide-react'
import { useStore } from '../store'
import { errMsg } from '../api'
import { Modal } from './ui'

/** 选择菜单时先确认；确认前不改草稿、不调用 create / setMode。 */
export function FullAccessDialog() {
  const p = useStore(s => s.fullAccessPrompt)
  if (!p) return null
  const close = () => useStore.setState({ fullAccessPrompt: null })
  return (
    <div role="dialog" aria-modal="true" aria-label="完全允许（当前任务）">
      <Modal
        title={<span className="row gap"><ShieldAlert size={16} /> 完全允许（当前任务）</span>}
        width={540}
        onClose={close}
        footer={<>
          <button type="button" className="btn" autoFocus onClick={close}>取消，保持原权限</button>
          <button type="button" className="btn danger solid" onClick={() => void p.onOk().catch(e => useStore.getState().toast(errMsg(e)))}>确认，仅此任务完全允许</button>
        </>}
      >
        <p><b>{p.title}</b>{p.isDraft ? '：仅将授权给由此草稿创建的这一个任务。' : '：仅改变这一个任务的操作权限。'}</p>
        <div className="trust-path">{p.cwd || 'DeskCode 经典工作区（发送时创建独立任务目录）'}</div>
        <p>Claude 将可以<b>编辑、删除文件和运行命令</b>，不再逐次请求你的确认。这可能造成不可恢复的文件改动或执行有风险的命令，请只在你了解任务内容并信任工作环境时开启。</p>
        <p>这<b>不是操作系统（OS）沙箱</b>，也不会把进程隔离在任务文件夹内；命令仍可使用当前系统账户具备的访问权限。</p>
        <p>授权会保存在<b>当前任务</b>中，应用重启、继续此任务时仍保留；<b>其他任务、以后新建的任务及全局默认不受影响</b>。你可以随时在输入框旁切回「每次询问」等模式，已执行的操作不会因此撤销。</p>
        {p.isDraft && <p className="full-access-note">确认只设置此草稿的选择，不会发送消息；取消不会留下草稿授权。</p>}
      </Modal>
    </div>
  )
}
