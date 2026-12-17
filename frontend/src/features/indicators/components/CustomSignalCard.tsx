import { useState } from 'react'
import type { DragEventHandler } from 'react'
import { Ellipsis } from 'lucide-react'
import type { CustomSignalComponent, SignalCardStyle } from '../../../types'
import { SignalCardFrame } from './SignalCardFrame'

export const SIGNAL_CARD_STYLES: { value: SignalCardStyle; label: string }[] = [
  { value: 'standard', label: 'Стандартная' },
  { value: 'compact', label: 'Компактная' },
  { value: 'accent', label: 'С акцентом' },
]

interface Props {
  name: string
  badge: string
  components: CustomSignalComponent[]
  cardStyle?: SignalCardStyle
  formatTimeframe: (interval: string) => string
  onChartClick?: () => void
  chartUnavailable?: boolean
  onDragStart?: DragEventHandler<HTMLElement>
  onDragEnd?: DragEventHandler<HTMLElement>
  actions?: { pinned: boolean; pending: boolean; onTogglePin: () => void; onDelete: () => void }
}

export function CustomSignalCard({
  name, badge, components, cardStyle, formatTimeframe, onChartClick, chartUnavailable, onDragStart, onDragEnd, actions,
}: Props) {
  const [actionsOpen, setActionsOpen] = useState(false)
  const style = cardStyle === 'compact' || cardStyle === 'accent' ? cardStyle : 'standard'
  const formula = components.length ? components.map((item, index) => (
    <span key={index} className="inline-block">
      {index > 0 && <span className="mr-1 text-slate-500">И</span>}
      {item.signal_name}
      {item.params.tf != null && <span className="ml-1 mr-1 text-sky-300">{formatTimeframe(String(item.params.tf))}</span>}
      {' '}
    </span>
  )) : 'Условия появятся здесь'

  return (
    <article data-card-style={style} draggable={!!onDragStart} onDragStart={onDragStart} onDragEnd={onDragEnd}
      className={onDragStart ? 'cursor-grab active:cursor-grabbing' : undefined}>
      <SignalCardFrame
        title={name}
        description={style === 'compact' ? undefined : 'Комбинация сигналов'}
        state="neutral"
        style={style}
        badge={badge && <span className={`max-w-[5rem] truncate rounded px-1.5 py-0.5 text-[10px] font-bold ${style === 'accent'
          ? 'bg-violet-400/20 text-violet-200'
          : 'bg-white/[.06] text-slate-300'}`}>{badge}</span>}
        formula={formula}
        onChartClick={onChartClick}
        actions={actions && (
          <button type="button" title="Действия с сигналом" aria-expanded={actionsOpen}
            onClick={() => setActionsOpen(open => !open)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-[7px] border border-white/[.08] bg-white/[.04] text-slate-400 hover:bg-white/[.08] hover:text-slate-200">
            <Ellipsis size={14} aria-hidden="true" /><span className="sr-only">Действия с сигналом</span>
          </button>
        )}
      >
        {actions && actionsOpen && (
          <div className="flex flex-wrap gap-1.5 border-t border-white/[.06] px-3 py-2">
            <button type="button" disabled={actions.pending}
              onClick={() => { setActionsOpen(false); actions.onTogglePin() }}
              className="rounded px-2 py-1 text-xs font-medium text-violet-200 hover:bg-violet-400/10 disabled:opacity-40">
              {actions.pinned ? 'Убрать из пула' : 'Добавить в пул'}
            </button>
            <button type="button" disabled={actions.pending} onClick={actions.onDelete}
              className="rounded px-2 py-1 text-xs font-medium text-rose-300 hover:bg-rose-400/10 disabled:opacity-40">
              Удалить сигнал
            </button>
          </div>
        )}
        {chartUnavailable && (
          <p className="border-t border-white/[.06] px-3 py-2 text-[10px] text-slate-400">
            Исторический график доступен для свечных условий на одном таймфрейме.
          </p>
        )}
      </SignalCardFrame>
    </article>
  )
}

