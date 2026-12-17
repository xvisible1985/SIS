import { LineChart } from 'lucide-react'
import type { ReactNode, Ref } from 'react'
import type { SignalCardStyle } from '../../../types'
import type { SignalState } from '../types'

function cardBg(state?: SignalState) {
  if (state === 'buy')
    return 'border-emerald-400/30 bg-[linear-gradient(180deg,rgba(52,211,153,.08)_0%,rgba(52,211,153,.03)_100%)] shadow-[0_10px_28px_-18px_rgba(52,211,153,.35)]'
  if (state === 'sell')
    return 'border-rose-400/30 bg-[linear-gradient(180deg,rgba(251,113,133,.08)_0%,rgba(251,113,133,.03)_100%)] shadow-[0_10px_28px_-18px_rgba(251,113,133,.35)]'
  return 'border-white/[.06] bg-white/[.08]'
}

interface Props {
  title: string
  description?: string
  formula: ReactNode
  badge?: ReactNode
  actions?: ReactNode
  state?: SignalState
  style?: SignalCardStyle
  onChartClick?: () => void
  rootRef?: Ref<HTMLDivElement>
  children?: ReactNode
}

export function SignalCardFrame({
  title, description, formula, badge, actions, state, style = 'standard', onChartClick, rootRef, children,
}: Props) {
  const compact = style === 'compact'
  const header = (
    <div className={compact ? 'flex min-w-0 items-center gap-2' : 'flex items-start gap-2.5 px-3 pt-3 pb-2.5'}>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] font-bold leading-tight tracking-tight text-slate-50">{title}</div>
        {description && <div className="mt-1 min-h-[30px] text-[11px] leading-snug text-slate-400 line-clamp-2">{description}</div>}
      </div>
      {(badge || onChartClick || actions) && (
        <div className="shrink-0 flex items-center gap-1.5">
          {badge}
          {onChartClick && (
            <button type="button"
              onClick={event => { event.stopPropagation(); onChartClick() }}
              className="w-7 h-7 inline-flex items-center justify-center rounded-[7px] bg-white/[.04] border border-white/[.08] text-slate-400 hover:text-[#5b8cff] hover:bg-[#5b8cff]/[.10] hover:border-[#5b8cff]/30 transition-colors"
              title="Открыть график">
              <LineChart size={13} />
            </button>
          )}
          {actions}
        </div>
      )}
    </div>
  )

  return (
    <div ref={rootRef} className={`flex h-full flex-col overflow-hidden rounded-[12px] border ${cardBg(state)} ${style === 'accent' ? 'border-l-2 border-l-violet-400' : ''}`}>
      {compact ? (
        <div className="grid min-w-0 gap-1.5 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] sm:items-center">
          {header}
          <div className="min-w-0 break-words font-mono text-[10px] leading-relaxed text-slate-300">{formula}</div>
        </div>
      ) : (
        <>
          {header}
          <div className="px-3 pb-2.5">
            <div className="min-h-[52px] rounded-md border border-white/[.06] bg-black/30 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-slate-200 break-words line-clamp-3">
              {formula}
            </div>
          </div>
        </>
      )}
      {children}
    </div>
  )
}

