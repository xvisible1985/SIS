import { Bot, X } from 'lucide-react'

export const BOT_EDITOR_OVERLAY = 'fixed inset-0 z-[100] flex items-center justify-center overflow-auto bg-[rgba(8,11,18,.78)] p-6 backdrop-blur'
export const BOT_EDITOR_PANEL = 'flex max-h-[calc(100vh-48px)] w-full max-w-[680px] flex-col overflow-hidden rounded-[18px] border border-white/[.08] bg-[#0c1018] shadow-[0_32px_80px_-16px_rgba(0,0,0,.7)]'

export function BotEditorHeader({ title, subtitle, avatar, titleId, onClose }: {
  title: string
  subtitle: string
  avatar?: string | null
  titleId?: string
  onClose: () => void
}) {
  return (
    <header className="flex items-center gap-3 border-b border-white/[.06] px-5 py-4">
      <div className="h-9 w-9 shrink-0 overflow-hidden rounded-[9px] border border-[#5b8cff]/30">
        {avatar
          ? <img src={avatar} alt="" className="h-full w-full object-cover" />
          : <div className="flex h-full w-full items-center justify-center bg-[#5b8cff]/[.12] text-[#5b8cff]"><Bot size={16} strokeWidth={2} /></div>}
      </div>
      <div className="min-w-0 flex-1">
        <h2 id={titleId} className="font-display text-[16px] font-bold tracking-tight text-slate-50">{title}</h2>
        <p className="text-[11px] text-slate-400">{subtitle}</p>
      </div>
      <button type="button" onClick={onClose} aria-label="Закрыть"
        className="flex h-[30px] w-[30px] items-center justify-center rounded-md border border-white/[.08] bg-white/[.04] text-slate-300 hover:bg-white/[.08]">
        <X size={14} />
      </button>
    </header>
  )
}
