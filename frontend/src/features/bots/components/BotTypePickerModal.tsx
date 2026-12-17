import { useEffect, useId } from 'react'
import { TrendingUp, Search, Shield, Layers, GitMerge, Lightbulb, Bot } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { BOT_KINDS, BOT_KIND_META } from '../botKindMeta'
import type { BotKind } from '../types'
type PickerKind = BotKind | 'ai'

const KIND_ICONS: Record<PickerKind, LucideIcon> = {
  ai: Bot,
  signal: TrendingUp,
  parser: Search,
  hedge:  Shield,
  matrix: Layers,
  multi:  GitMerge,
}

// ParserBot is still "В разработке" (see botKindMeta) — not worth a card slot in the
// picker until it's actually selectable.
const PICKER_KINDS = BOT_KINDS.filter((k) => k !== 'parser')

const AI_META = {
  ...BOT_KIND_META.signal,
  label: 'AI-Bot',
  tagline: 'Автоматически выбирает монету',
  desc: 'Анализирует движение и оборот свечи для сделок на виртуальном аккаунте.',
}

type Props = { onClose: () => void } & (
  { onSelect: (kind: BotKind) => void } | { onSelectAI: () => void }
)

export function BotTypePickerModal(props: Props) {
  const { onClose } = props
  const paper = 'onSelectAI' in props
  const titleId = useId()
  const kinds: PickerKind[] = paper ? ['ai'] : PICKER_KINDS

  // Закрытие по Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: 'rgba(0,0,0,0.72)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`relative w-full rounded-2xl border p-6 ${paper ? 'max-w-[440px]' : 'max-w-[980px]'}`}
        style={{
          background:   'linear-gradient(180deg,#10141f 0%,#0c1018 100%)',
          borderColor:  'rgba(255,255,255,0.08)',
          boxShadow:    '0 32px 80px -20px rgba(0,0,0,0.8)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* заголовок */}
        <div className="mb-5">
          <h2 id={titleId} className="text-[18px] font-bold tracking-tight text-slate-50">Выберите тип бота</h2>
          <div className="mt-1 text-[13px] text-slate-400">
            Тип определяет логику работы. Настройки можно изменить позже.
          </div>
        </div>

        {/* карточки */}
        <div className={paper ? 'grid gap-3.5' : 'grid grid-cols-4 gap-3.5'}>
          {kinds.map((kind) => {
            const m        = kind === 'ai' ? AI_META : BOT_KIND_META[kind]
            const Icon     = KIND_ICONS[kind]
            const disabled = m.disabled === true

            if (disabled) {
              return (
                <div
                  key={kind}
                  className="relative flex flex-col overflow-hidden rounded-[14px] border text-left"
                  style={{
                    borderColor: 'rgba(255,255,255,0.07)',
                    background:  'rgba(255,255,255,0.015)',
                    opacity:     0.42,
                    cursor:      'not-allowed',
                  }}
                >
                  {/* бейдж «Скоро» */}
                  <div
                    className="absolute right-3 top-3 rounded-[5px] border px-1.5 py-px text-[9px] font-bold uppercase tracking-wide"
                    style={{ borderColor: m.border, color: m.color, background: m.iconBg }}
                  >
                    Скоро
                  </div>

                  {/* шапка */}
                  <div className="px-4 pt-4 pb-3" style={{ background: m.bgHeader }}>
                    <div
                      className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border"
                      style={{ background: m.iconBg, borderColor: m.border, color: m.color }}
                    >
                      <Icon size={18} strokeWidth={2} />
                    </div>
                    <div className="font-display text-[17px] font-bold tracking-tight text-slate-500">
                      {m.label}
                    </div>
                    <div className="mt-0.5 text-[12px] font-medium text-slate-600">
                      {m.tagline}
                    </div>
                  </div>

                  {/* описание */}
                  <div className="px-4 py-3">
                    <p className="text-[12px] leading-relaxed text-slate-600">{m.desc}</p>
                  </div>

                  {/* кнопка-заглушка */}
                  <div
                    className="mx-4 mb-4 flex items-center justify-center rounded-lg border py-1.5 text-[11px] font-semibold text-slate-600"
                    style={{ borderColor: 'rgba(255,255,255,0.06)', background: 'rgba(255,255,255,0.03)' }}
                  >
                    В разработке
                  </div>
                </div>
              )
            }

            // активная карточка
            return (
              <button
                key={kind}
                type="button"
                onClick={() => {
                  if (kind === 'ai' && paper) props.onSelectAI()
                  else if (kind !== 'ai' && !paper) props.onSelect(kind)
                }}
                className="group relative flex flex-col overflow-hidden rounded-[14px] border text-left transition-all duration-150"
                style={{ borderColor: m.border, background: 'rgba(255,255,255,0.02)' }}
                onMouseEnter={(e) => {
                  ;(e.currentTarget as HTMLElement).style.background = m.bg
                  ;(e.currentTarget as HTMLElement).style.boxShadow = `0 8px 28px -8px ${m.border}`
                }}
                onMouseLeave={(e) => {
                  ;(e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,0.02)'
                  ;(e.currentTarget as HTMLElement).style.boxShadow = 'none'
                }}
              >
                <div className="px-4 pt-4 pb-3" style={{ background: m.bgHeader }}>
                  <div
                    className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border"
                    style={{ background: m.iconBg, borderColor: m.border, color: m.color }}
                  >
                    <Icon size={18} strokeWidth={2} />
                  </div>
                  <div
                    className="font-display text-[17px] font-bold tracking-tight"
                    style={{ color: m.color }}
                  >
                    {m.label}
                  </div>
                  <div className="mt-0.5 text-[12px] font-medium text-slate-400">
                    {m.tagline}
                  </div>
                </div>

                <div className="flex-1 px-4 py-3">
                  <p className="text-[12px] leading-relaxed text-slate-400">{m.desc}</p>
                </div>

                <div
                  className="mx-4 mb-4 mt-auto flex items-center justify-center rounded-lg border py-1.5 text-[11px] font-semibold transition-colors"
                  style={{ borderColor: m.border, color: m.color, background: m.iconBg }}
                >
                  Выбрать {m.label} →
                </div>
              </button>
            )
          })}
        </div>

        {!paper && (
        <div
          className="mt-4 flex gap-2.5 rounded-[12px] border px-4 py-3"
          style={{ borderColor: 'rgba(255,255,255,0.07)', background: 'rgba(255,255,255,0.02)' }}
        >
          <Lightbulb size={15} className="mt-0.5 shrink-0 text-amber-400" strokeWidth={2} />
          <div className="flex flex-col gap-1.5 text-[12px] leading-relaxed text-slate-400">
            <p className="font-semibold text-slate-300">Не уверены с выбором?</p>
            <p><span className="font-semibold text-slate-300">SignalBot</span> открывает позиции сам, по сигналам, — с него проще всего начать.</p>
            <p><span className="font-semibold text-slate-300">HedgeBot</span> своих позиций не открывает — он существует, чтобы защищать позиции другого бота.</p>
            <p><span className="font-semibold text-slate-300">MatrixBot</span> ведёт симметричную пару лонг/шорт на одной монете, независимо от других ботов.</p>
            <p><span className="font-semibold text-slate-300">МультиБот</span> — готовая связка Signal + Hedge: берите его, если хотите, чтобы вход и защита управлялись как одна сущность, без ручной сборки пары.</p>
          </div>
        </div>

        )}

        {/* закрыть */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Закрыть"
          className="absolute right-4 top-4 flex h-7 w-7 items-center justify-center rounded-full text-slate-500 hover:bg-white/[.06] hover:text-slate-300 transition-colors"
        >
          <svg width="13" height="13" viewBox="0 0 13 13" fill="none">
            <path d="M1 1l11 11M12 1L1 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
          </svg>
        </button>
      </div>
    </div>
  )
}
