import React, { useState, useEffect, useRef } from 'react'
import ReactDOM from 'react-dom'
import { SIGNALS, STRUCTURE_BREAK_SHORT_ID, STRUCTURE_BREAK_TIMEFRAMES } from '../../features/indicators/signals'
import { INDICATORS } from '../../features/indicators/indicators'
import type { SignalConfig, CustomSignal } from '../../types'
import { apiClient } from '../../api/client'
import { listCustomSignals } from '../../api/customSignals'

// ─── useCustomSignals ───────────────────────────────────────────────────────
// The user's own saved combo signals (migrations/091_custom_signals.sql) — offered
// alongside the static catalog in SignalPickerField/SignalGateField below, so a strategy's
// entry/TP/SL filter can reference one the same way it references a bare catalog signal.
export function useCustomSignals(): CustomSignal[] {
  const [list, setList] = useState<CustomSignal[]>([])
  useEffect(() => { listCustomSignals().then(setList).catch(() => setList([])) }, [])
  return list
}

// ─── useAllowedSignalIds ────────────────────────────────────────────────────

export function useAllowedSignalIds(): { ids: Set<string> | null; loading: boolean } {
  const [ids, setIds] = useState<Set<string> | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    apiClient.get<{ id: string; status: string }[]>('/admin/signal-types', { signal })
      .then(res => new Set(res.data.filter(item => item.status !== 'disabled').map(item => item.id)))
      .catch(async () => {
        if (signal.aborted) return null
        const res = await apiClient.get<{ id: string }[]>('/signal-types', { signal })
        return new Set(res.data.map(item => item.id))
      })
      .then(result => { if (!signal.aborted) setIds(result) })
      .catch(() => { if (!signal.aborted) setIds(null) })
      .finally(() => { if (!signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [])

  return { ids, loading }
}

// ─── Toggle ─────────────────────────────────────────────────────────────────

export function Toggle({ options, value, onChange, optionColors, className, btnClassName }: {
  options: { label: string; value: string }[]
  value: string
  onChange: (v: string) => void
  optionColors?: Record<string, string>
  className?: string
  btnClassName?: string
}) {
  return (
    <div className={`flex gap-1 ${className ?? ''}`}>
      {options.map(o => (
        <button
          key={o.value}
          onClick={() => onChange(o.value)}
          className={`flex-1 text-center rounded-md py-1.5 text-xs transition-colors ${
            value === o.value
              ? (optionColors?.[o.value] ?? 'bg-blue-700 text-white')
              : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
          } ${btnClassName ?? ''}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

// ─── Tip ────────────────────────────────────────────────────────────────────

export function Tip({ text }: { text: string }) {
  const [visible, setVisible] = useState(false)
  const [coords, setCoords] = useState({ top: 0, left: 0 })
  const badgeRef = useRef<HTMLSpanElement>(null)

  function show() {
    if (badgeRef.current) {
      const r = badgeRef.current.getBoundingClientRect()
      setCoords({ top: r.top, left: r.left + r.width / 2 })
    }
    setVisible(true)
  }

  return (
    <span
      ref={badgeRef}
      className="ml-1 inline-flex items-center cursor-default"
      onMouseEnter={show}
      onMouseLeave={() => setVisible(false)}
    >
      <span className="w-3.5 h-3.5 rounded-full bg-white/[.06] border border-white/[.10] text-[9px] text-slate-400 inline-flex items-center justify-center font-bold leading-none select-none">?</span>
      {visible && ReactDOM.createPortal(
        <span
          className="fixed w-60 rounded-[9px] px-3 py-2.5 text-[11px] leading-relaxed shadow-2xl font-medium pointer-events-none whitespace-normal"
          style={{
            background: '#2d2500',
            border: '1px solid rgba(247,166,0,.35)',
            color: '#f5d97a',
            zIndex: 9999,
            top: coords.top,
            left: coords.left,
            transform: 'translate(-50%, calc(-100% - 8px))',
          }}
        >
          {text}
        </span>,
        document.body
      )}
    </span>
  )
}

/** Human-readable labels for segmented param option values. */
const SEGMENTED_LABELS: Record<string, string> = {
  notional: 'Номинал',
  risk:     'Риск',
  trend:    'Тренд',
  flat:     'Боковик',
  bull:     'Лонг',
  bear:     'Шорт',
  both:     'Оба',
  вверх:    'Вверх',
  вниз:     'Вниз',
}

// ─── SignalPickerField ───────────────────────────────────────────────────────

const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1D'] as const

function inferSignalDir(sc: { name: string; params?: Record<string, unknown> }): 'buy' | 'sell' | 'neutral' {
  if (sc.name === STRUCTURE_BREAK_SHORT_ID) return 'sell'
  const dir = sc.params?.dir as string | undefined
  if (dir === 'вверх' || dir === 'up' || dir === 'bull' || dir === 'лонг') return 'buy'
  if (dir === 'вниз' || dir === 'down' || dir === 'bear' || dir === 'short') return 'sell'
  if (dir === 'оба') return 'neutral'
  const sig = SIGNALS.find(s => s.id === sc.name)
  return (sig?.state as 'buy' | 'sell' | 'neutral' | undefined) ?? 'neutral'
}

function mapParamDir(val: string): string {
  if (val === 'bull') return 'лонг'
  if (val === 'bear') return 'short'
  return val
}

interface LiveSignalState {
  signal_state: string
  signal_values: Record<string, number>
}

/** Unique priority key for a signal config: "name" or "name:tf" */
export function sigPriorityKey(sc: SignalConfig): string {
  if (sc.custom_signal_id) return `custom:${sc.custom_signal_id}`
  const tf = sc.params?.tf as string | undefined
  return tf ? `${sc.name}:${tf}` : sc.name
}

export function SignalPickerField({ configs, onChange, onAutoSave, direction, liveSignal, priorityKey, onPriorityChange, allowBotEntryOnly = false }: {
  configs: SignalConfig[]
  onChange: (configs: SignalConfig[]) => void
  onAutoSave?: (configs: SignalConfig[]) => void
  direction?: string
  liveSignal?: LiveSignalState
  /** Currently selected priority signal key ("name" or "name:tf") */
  priorityKey?: string
  /** Called when user clicks the priority star; passes undefined to clear */
  onPriorityChange?: (key: string | undefined) => void
  allowBotEntryOnly?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [step, setStep] = useState<'list' | 'config' | 'edit'>('list')
  const [picked, setPicked] = useState<typeof SIGNALS[0] | typeof INDICATORS[0] | null>(null)
  const [params, setParams] = useState<Record<string, unknown>>({})
  const [editingIdx, setEditingIdx] = useState<number | null>(null)
  const [dropStyle, setDropStyle] = useState<React.CSSProperties>({})
  const ref = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const dropRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => {
      const t = e.target as Node
      if (
        ref.current && !ref.current.contains(t) &&
        dropRef.current && !dropRef.current.contains(t)
      ) {
        setOpen(false); setStep('list'); setPicked(null); setEditingIdx(null)
      }
    }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])

  function computeDropStyle(anchor = buttonRef.current as HTMLElement | null) {
    if (!anchor) return
    const r = anchor.getBoundingClientRect()
    const dropW = 288 // w-72
    const spaceBelow = window.innerHeight - r.bottom
    const above = spaceBelow < 320 && r.top > 320
    setDropStyle({
      position: 'fixed',
      zIndex: 9999,
      width: dropW,
      left: Math.min(r.left, window.innerWidth - dropW - 8),
      ...(above
        ? { bottom: window.innerHeight - r.top + 4 }
        : { top: r.bottom + 4 }),
    })
  }

  function selectSignal(sig: typeof SIGNALS[0] | typeof INDICATORS[0]) {
    setPicked(sig)
    setParams({ ...sig.defaults })
    setStep('config')
  }

  function selectCustomSignal(cs: CustomSignal) {
    onChange([...configs, { name: cs.name, custom_signal_id: cs.id, params: {} }])
    setOpen(false); setStep('list'); setPicked(null); setEditingIdx(null)
  }

  function openEdit(sc: SignalConfig, idx: number, anchor: HTMLElement) {
    if (sc.custom_signal_id) return // combo legs have nothing to configure at this level
    const allPickable = [...SIGNALS, ...(INDICATORS as unknown as typeof SIGNALS)]
    const sig = allPickable.find(s => s.id === sc.name)
    if (!sig || (sig.botEntryOnly && !allowBotEntryOnly)) return
    setPicked(sig)
    setParams(sig.botEntryOnly ? { ...sig.defaults, ...sc.params } : { ...(sc.params ?? {}) })
    setEditingIdx(idx)
    setStep('edit')
    computeDropStyle(anchor)
    setOpen(true)
  }

  function handleAdd() {
    if (!picked || entrySettingsInvalid) return
    const next = { name: picked.id, params }
    onChange(picked.id === STRUCTURE_BREAK_SHORT_ID ? [next] : [...configs, next])
    setOpen(false); setStep('list'); setPicked(null); setEditingIdx(null)
  }

  function handleApplyEdit() {
    if (editingIdx == null || entrySettingsInvalid) return
    const newConfigs = configs.map((c, i) => i === editingIdx ? { ...c, params } : c)
    onChange(newConfigs)
    onAutoSave?.(newConfigs)
    setOpen(false); setStep('list'); setPicked(null); setEditingIdx(null)
  }

  function remove(idx: number) {
    onChange(configs.filter((_, i) => i !== idx))
  }

  const { ids: allowedIds, loading: allowedLoading } = useAllowedSignalIds()
  const customSignals = useCustomSignals()
  const allPickable = [...SIGNALS, ...(INDICATORS as unknown as typeof SIGNALS)]
  const available = allowedLoading
    ? []
    : allPickable.filter(s =>
        (allowedIds === null || allowedIds.has(s.id)) && (!s.botEntryOnly || allowBotEntryOnly)
      )

  const hasBotEntrySignal = configs.some(signal => signal.name === STRUCTURE_BREAK_SHORT_ID)
  const isBotEntryConfig = picked?.id === STRUCTURE_BREAK_SHORT_ID
  const entrySettingsInvalid = isBotEntryConfig && (
    !STRUCTURE_BREAK_TIMEFRAMES.some(timeframe => timeframe.value === params.tf) ||
    !picked.params.every(param => {
      const value = params[param.key]
      if (param.kind === 'segmented') return typeof value === 'string' && param.options.includes(value)
      if (typeof value !== 'number' || !Number.isFinite(value)) return false
      if (param.key === 'size_usdt') return value > 0
      return (param.key === 'min_trend_growth_pct' || Number.isInteger(value)) && value >= (param.min ?? 0) && value <= (param.max ?? Infinity)
    })
  )

  return (
    <div className="flex flex-col gap-1.5">
      {configs.map((sc, idx) => {
        const sig = sc.custom_signal_id ? undefined : SIGNALS.find(s => s.id === sc.name) ?? (INDICATORS as any[]).find(i => i.id === sc.name)
        const rawTf = sc.params?.tf as string | undefined
        const tf = sc.name === STRUCTURE_BREAK_SHORT_ID
          ? STRUCTURE_BREAK_TIMEFRAMES.find(timeframe => timeframe.value === rawTf)?.label ?? rawTf
          : rawTf
        const statusKey = inferSignalDir(sc)
        const CARD_STYLE = {
          buy:     { bg: 'rgba(65,210,139,.07)',  border: 'rgba(65,210,139,.22)',  name: '#a7f3d0' },
          sell:    { bg: 'rgba(248,113,113,.07)', border: 'rgba(248,113,113,.22)', name: '#fca5a5' },
          neutral: { bg: 'rgba(91,140,255,.06)',  border: 'rgba(91,140,255,.13)',  name: '#c4d2ff' },
        }
        const cs = CARD_STYLE[statusKey]
        const matchedCustom = sc.custom_signal_id ? customSignals.find(c => c.id === sc.custom_signal_id) : undefined
        const rawParamBadge = (sc.params?.dir ?? sc.params?.kind) as string | undefined
        const paramBadge = rawParamBadge ? mapParamDir(rawParamBadge) : undefined

        // Live signal state badge
        const liveStateRaw = liveSignal?.signal_state
        const ttl = sc.params?.ttl as number | undefined
        const liveSignalValue = liveSignal?.signal_values?.[sc.name]
        // TTL check: if signal has ttl > 0 and no fresh value, treat as neutral
        const effectiveLive = (ttl != null && ttl > 0 && liveSignalValue == null)
          ? 'neutral'
          : (liveStateRaw === 'buy' || liveStateRaw === 'sell' || liveStateRaw === 'neutral' ? liveStateRaw : null)
        const liveLabel = effectiveLive === 'buy' ? 'лонг' : effectiveLive === 'sell' ? 'шорт' : effectiveLive === 'neutral' ? 'нейтрал' : null
        const stratDir = direction === 'long' ? 'buy' : direction === 'short' ? 'sell' : null
        const liveMatches = effectiveLive != null && stratDir != null && effectiveLive === stratDir

        return (
          <div key={idx} className="flex items-center gap-2 min-w-0">
            <div
              className="flex-1 flex items-center gap-3 px-3 py-2.5 rounded-[9px] min-w-0"
              style={{ background: cs.bg, border: `1px solid ${cs.border}` }}
            >
              <span className="shrink-0 text-[15px] font-semibold" style={{ color: cs.name }}>
                {sig?.name ?? sc.name}
              </span>
              {matchedCustom && (
                <span
                  className="shrink-0 rounded-full bg-[#e879f9]/[.15] px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-[#f0abfc]"
                  title="Комбинированный сигнал"
                >
                  {matchedCustom.badge}
                </span>
              )}
              {sig?.desc
                ? <span className="flex-1 min-w-0 text-[12px] text-[#8b9ab8] truncate">{sig.desc}</span>
                : <span className="flex-1" />
              }
              {tf && (
                <span className="shrink-0 inline-flex items-center gap-[3px] text-[12px] font-mono">
                  <span className="text-[#5b6479]">TF</span>
                  <span className="text-[#8babff] font-semibold">{tf}</span>
                </span>
              )}
              {paramBadge && (
                <span className="shrink-0 px-2 py-[3px] rounded-[5px] text-[10px] font-mono text-[#8b9ab8] bg-black/20 border border-white/[.07]">
                  {paramBadge}
                </span>
              )}
              {liveLabel && (
                <span
                  className="shrink-0 px-2 py-[3px] rounded-[5px] text-[10px] font-mono font-semibold border"
                  style={liveMatches
                    ? { color: effectiveLive === 'buy' ? '#4ade80' : '#f87171', background: effectiveLive === 'buy' ? 'rgba(74,222,128,.12)' : 'rgba(248,113,113,.12)', borderColor: effectiveLive === 'buy' ? 'rgba(74,222,128,.3)' : 'rgba(248,113,113,.3)' }
                    : { color: '#8b9ab8', background: 'rgba(0,0,0,.2)', borderColor: 'rgba(255,255,255,.07)' }
                  }
                >
                  {liveLabel}
                </span>
              )}
              {onPriorityChange && (() => {
                const pKey = sigPriorityKey(sc)
                const isP = priorityKey === pKey
                return (
                  <button
                    onClick={() => onPriorityChange(isP ? undefined : pKey)}
                    className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-[6px] transition-colors"
                    style={isP
                      ? { color: '#f59e0b' }
                      : { color: 'var(--sl-500, #64748b)' }
                    }
                    title={isP ? 'Снять приоритет' : 'Сделать приоритетным'}
                  >
                    {isP
                      ? <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>
                      : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>
                    }
                  </button>
                )
              })()}
              {!sc.custom_signal_id && (
                <button
                  onClick={event => openEdit(sc, idx, event.currentTarget)}
                  className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-[6px] text-slate-500 hover:text-[#8babff] hover:bg-black/20 transition-colors"
                  title="Редактировать"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                  </svg>
                </button>
              )}
            </div>
            <button
              onClick={() => remove(idx)}
              className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-[6px] text-slate-500 hover:text-rose-300 hover:bg-rose-400/[.10] transition-colors"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/>
              </svg>
            </button>
          </div>
        )
      })}

      <div ref={ref} className="relative">
        {!hasBotEntrySignal && <button
          ref={buttonRef}
          onClick={() => {
            if (!open) { computeDropStyle(); setStep('list'); setPicked(null) }
            setOpen(v => !v)
          }}
          className="w-full border border-dashed border-blue-800 text-blue-500 rounded-md py-1.5 text-[11px] hover:border-blue-600 hover:text-blue-400 transition-colors"
        >
          + Добавить сигнал
        </button>}

        {open && ReactDOM.createPortal(
          <div ref={dropRef} style={dropStyle} className="bg-[#0d1628] border border-white/[.10] rounded-xl shadow-2xl overflow-hidden">
            {step === 'list' ? (
              <div className="max-h-64 overflow-y-auto p-1">
                {allowedLoading ? (
                  <div className="py-5 text-center text-[11px] text-slate-500">Загрузка...</div>
                ) : available.length === 0 && customSignals.length === 0 ? (
                  <div className="py-5 text-center text-[11px] text-slate-500">Нет доступных сигналов</div>
                ) : (
                  <>
                    {customSignals.length > 0 && (
                      <>
                        <div className="px-2.5 py-1 text-[9px] font-bold uppercase tracking-wide text-slate-600">Мои сигналы</div>
                        {customSignals.map(cs => (
                          <button key={cs.id} onClick={() => selectCustomSignal(cs)}
                            className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-white/[.05] flex items-start gap-2.5 transition-colors">
                            <span className="shrink-0 mt-px rounded-[4px] bg-[#e879f9]/[.15] px-1.5 py-1 text-[9px] font-bold uppercase tracking-wide text-[#f0abfc]" title="Комбинированный сигнал">
                              {cs.badge}
                            </span>
                            <div className="min-w-0">
                              <div className="text-[12px] font-semibold text-[#e6ebf5] leading-none mb-0.5">{cs.name}</div>
                              <div className="text-[10px] text-slate-500 leading-snug truncate">{cs.components.map(c => c.signal_name).join(' + ')}</div>
                            </div>
                          </button>
                        ))}
                        <div className="my-1 h-px bg-white/[.06]" />
                      </>
                    )}
                    {available.map(sig => (
                      <button key={sig.id} onClick={() => selectSignal(sig)}
                        className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-white/[.05] flex items-start gap-2.5 transition-colors">
                        <span className="shrink-0 mt-px w-8 h-6 rounded-[4px] bg-[#1a2545] border border-[rgba(91,140,255,.3)] text-[#8babff] font-bold text-[9px] flex items-center justify-center tracking-[.3px]">
                          {sig.abbr}
                        </span>
                        <div className="min-w-0">
                          <div className="text-[12px] font-semibold text-[#e6ebf5] leading-none mb-0.5">{sig.name}</div>
                          <div className="text-[10px] text-slate-500 leading-snug">{sig.desc}</div>
                        </div>
                      </button>
                    ))}
                  </>
                )}
              </div>
            ) : (step === 'config' || step === 'edit') && picked ? (
              <div className={isBotEntryConfig ? 'max-h-[min(60vh,28rem)] overflow-y-auto p-3 space-y-3' : 'p-3 space-y-3'}>
                <div className="flex items-center gap-2">
                  <span className="w-8 h-6 shrink-0 rounded-[4px] bg-[#1a2545] border border-[rgba(91,140,255,.3)] text-[#8babff] font-bold text-[9px] flex items-center justify-center">
                    {picked.abbr}
                  </span>
                  <span className="text-[12px] font-semibold text-[#e6ebf5]">{picked.name}</span>
                  <button
                    onClick={() => step === 'edit'
                      ? (setOpen(false), setStep('list'), setPicked(null), setEditingIdx(null))
                      : setStep('list')
                    }
                    className="ml-auto text-[11px] text-slate-500 hover:text-slate-300 transition-colors"
                  >
                    {step === 'edit' ? '✕' : '← назад'}
                  </button>
                </div>

                {isBotEntryConfig && step === 'config' && configs.length > 0 && (
                  <p className="text-[11px] text-slate-400">Этот сигнал заменит остальные сигналы активации.</p>
                )}

                {'tf' in (picked.defaults ?? {}) && (
                <div>
                  <div className="text-[10px] text-slate-500 mb-1.5">Таймфрейм</div>
                  <div className="flex gap-1 flex-wrap">
                    {(isBotEntryConfig ? STRUCTURE_BREAK_TIMEFRAMES : TIMEFRAMES.map(value => ({ value, label: value }))).map(t => (
                      <button key={t.value} type="button" aria-pressed={(params.tf ?? picked.defaults?.tf) === t.value}
                        onClick={() => setParams(p => ({ ...p, tf: t.value }))}
                        className={`px-2 py-1 rounded-[5px] text-[10px] font-semibold transition-colors ${
                          (params.tf ?? picked.defaults?.tf) === t.value
                            ? 'bg-blue-700 text-white'
                            : 'bg-[#0e1525] text-slate-400 hover:bg-white/[.06]'
                        }`}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>
                )}

                {picked.params.filter(p => p.key !== 'tf').map(p => {
                  const val = params[p.key]
                  return (
                    <div key={p.key}>
                      <div className="text-[10px] text-slate-500 mb-1.5">{p.label}</div>
                      {p.kind === 'number' ? (
                        <input
                          type="number" step={p.step ?? 1} min={p.min} max={p.max} aria-label={p.label}
                          value={typeof val === 'number' ? val : 0}
                          onChange={e => setParams(pr => ({ ...pr, [p.key]: Number(e.target.value) }))}
                          className="w-full bg-[#0e1525] border border-white/10 rounded-md px-2.5 py-1.5 text-sm text-gray-100 focus:outline-none focus:border-blue-500"
                        />
                      ) : p.kind === 'segmented' && p.options ? (
                        <div className="flex gap-1 flex-wrap">
                          {p.options.map(opt => (
                            <button key={opt}
                              onClick={() => setParams(pr => ({ ...pr, [p.key]: opt }))}
                              className={`px-2.5 py-1 rounded-[5px] text-[11px] font-medium transition-colors ${
                                val === opt ? 'bg-blue-700 text-white' : 'bg-[#0e1525] text-slate-400 hover:bg-white/[.06]'
                              }`}
                            >
                              {SEGMENTED_LABELS[opt] ?? opt}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )
                })}

                <button type="button" disabled={entrySettingsInvalid}
                  onClick={step === 'edit' ? handleApplyEdit : handleAdd}
                  className="w-full py-2 bg-blue-600 hover:bg-blue-500 text-white text-[12px] font-semibold rounded-lg transition-colors disabled:opacity-40"
                >
                  {step === 'edit' ? 'Применить' : 'Добавить сигнал'}
                </button>
              </div>
            ) : null}
          </div>,
          document.body
        )}
      </div>
    </div>
  )
}

// ─── SignalGateField ──────────────────────────────────────────────────────────
// Multi-signal gate for TP/SL. Supports multiple signals (AND logic) with
// per-signal param editing, and a shared direction selector (Buy/Sell/Авто).
// Follows the same UX pattern as SignalPickerField.

export function SignalGateField({
  configs,
  dir,
  onChange,
  buttonLabel,
}: {
  configs: SignalConfig[]
  dir: 'buy' | 'sell' | null
  onChange: (configs: SignalConfig[], dir: 'buy' | 'sell' | null) => void
  buttonLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const [step, setStep] = useState<'list' | 'config' | 'edit'>('list')
  const [picked, setPicked] = useState<typeof SIGNALS[0] | typeof INDICATORS[0] | null>(null)
  const [params, setParams] = useState<Record<string, unknown>>({})
  const [editingIdx, setEditingIdx] = useState<number | null>(null)
  const [dropStyle, setDropStyle] = useState<React.CSSProperties>({})
  const ref = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const dropRef = useRef<HTMLDivElement>(null)

  const { ids: allowedIds, loading: allowedLoading } = useAllowedSignalIds()
  const customSignals = useCustomSignals()
  const allPickable = [...SIGNALS, ...(INDICATORS as unknown as typeof SIGNALS)]
  const available = allowedLoading
    ? []
    : allPickable.filter(s => (allowedIds === null || allowedIds.has(s.id)) && !s.botEntryOnly)

  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => {
      const t = e.target as Node
      if (
        ref.current && !ref.current.contains(t) &&
        dropRef.current && !dropRef.current.contains(t)
      ) {
        setOpen(false); setStep('list'); setPicked(null); setEditingIdx(null)
      }
    }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])

  function computeDropStyle() {
    if (!buttonRef.current) return
    const r = buttonRef.current.getBoundingClientRect()
    const dropW = 288
    const spaceBelow = window.innerHeight - r.bottom
    const above = spaceBelow < 320 && r.top > 320
    setDropStyle({
      position: 'fixed', zIndex: 9999, width: dropW,
      left: Math.min(r.left, window.innerWidth - dropW - 8),
      ...(above ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }),
    })
  }

  function selectSignal(sig: typeof SIGNALS[0] | typeof INDICATORS[0]) {
    setPicked(sig)
    setParams({ ...(sig.defaults ?? {}) })
    setStep('config')
  }

  function selectCustomSignal(cs: CustomSignal) {
    onChange([...configs, { name: cs.name, custom_signal_id: cs.id, params: {} }], dir)
    setOpen(false); setStep('list'); setPicked(null); setEditingIdx(null)
  }

  function openEdit(sc: SignalConfig, idx: number) {
    if (sc.custom_signal_id) return // combo legs have nothing to configure at this level
    const sig = allPickable.find(s => s.id === sc.name)
    if (!sig) return
    setPicked(sig)
    setParams({ ...(sc.params ?? {}) })
    setEditingIdx(idx)
    setStep('edit')
    computeDropStyle()
    setOpen(true)
  }

  function handleAdd() {
    if (!picked) return
    onChange([...configs, { name: picked.id, params }], dir)
    setOpen(false); setStep('list'); setPicked(null); setEditingIdx(null)
  }

  function handleApplyEdit() {
    if (editingIdx == null) return
    const newConfigs = configs.map((c, i) => i === editingIdx ? { ...c, params } : c)
    onChange(newConfigs, dir)
    setOpen(false); setStep('list'); setPicked(null); setEditingIdx(null)
  }

  function remove(idx: number) {
    onChange(configs.filter((_, i) => i !== idx), dir)
  }

  return (
    <div className="flex flex-col gap-1.5">
      {/* Direction selector — shown only when at least one signal is configured */}
      {configs.length > 0 && (
        <div className="flex items-center gap-1.5 mb-0.5">
          <span className="text-[10px] text-slate-500 shrink-0">Направление:</span>
          <div className="flex gap-0.5">
            <button
              type="button"
              onClick={() => onChange(configs, 'buy')}
              title="Срабатывает на Buy-сигнал"
              className={`px-2.5 py-0.5 rounded-l-[4px] text-[10px] font-semibold transition-colors border-y border-l ${
                dir === 'buy'
                  ? 'bg-emerald-700 text-white border-emerald-600'
                  : 'bg-black/20 text-slate-500 hover:text-slate-300 border-white/[.08]'
              }`}
            >Buy</button>
            <button
              type="button"
              onClick={() => onChange(configs, 'sell')}
              title="Срабатывает на Sell-сигнал"
              className={`px-2.5 py-0.5 text-[10px] font-semibold transition-colors border-y ${
                dir === 'sell'
                  ? 'bg-rose-700 text-white border-rose-600'
                  : 'bg-black/20 text-slate-500 hover:text-slate-300 border-white/[.08]'
              }`}
            >Sell</button>
            <button
              type="button"
              onClick={() => onChange(configs, null)}
              title="Авто: для лонга — Sell, для шорта — Buy"
              className={`px-2.5 py-0.5 rounded-r-[4px] text-[10px] font-semibold transition-colors border-y border-r ${
                dir === null
                  ? 'bg-[#5b8cff]/70 text-white border-[#5b8cff]/50'
                  : 'bg-black/20 text-slate-500 hover:text-slate-300 border-white/[.08]'
              }`}
            >Авто</button>
          </div>
        </div>
      )}

      {/* Signal cards */}
      {configs.map((sc, idx) => {
        const sig = sc.custom_signal_id ? undefined : SIGNALS.find(s => s.id === sc.name) ?? (INDICATORS as any[]).find(s => s.id === sc.name)
        const tf = sc.params?.tf as string | undefined
        const matchedCustom = sc.custom_signal_id ? customSignals.find(c => c.id === sc.custom_signal_id) : undefined
        return (
          <div key={idx} className="flex items-center gap-2 min-w-0">
            <div
              className="flex-1 flex items-center gap-2.5 px-3 py-2 rounded-[9px] min-w-0"
              style={{ background: 'rgba(91,140,255,.06)', border: '1px solid rgba(91,140,255,.18)' }}
            >
              {sig && (
                <span className="shrink-0 w-8 h-5 rounded-[4px] bg-[#1a2545] border border-[rgba(91,140,255,.3)] text-[#8babff] font-bold text-[9px] flex items-center justify-center tracking-[.3px]">
                  {sig.abbr}
                </span>
              )}
              {matchedCustom && (
                <span
                  className="shrink-0 rounded-full bg-[#e879f9]/[.15] px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-[#f0abfc]"
                  title="Комбинированный сигнал"
                >
                  {matchedCustom.badge}
                </span>
              )}
              <span className="text-[12px] font-semibold text-[#c4d2ff] min-w-0 truncate flex-1">
                {sig?.name ?? sc.name}
              </span>
              {tf && (
                <span className="shrink-0 inline-flex items-center gap-[3px] text-[11px] font-mono">
                  <span className="text-[#5b6479]">TF</span>
                  <span className="text-[#8babff] font-semibold">{tf}</span>
                </span>
              )}
              {!sc.custom_signal_id && (
                <button
                  type="button"
                  onClick={() => openEdit(sc, idx)}
                  className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-[6px] text-slate-500 hover:text-[#8babff] hover:bg-black/20 transition-colors"
                  title="Редактировать параметры"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                  </svg>
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => remove(idx)}
              className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-[6px] text-slate-500 hover:text-rose-300 hover:bg-rose-400/[.10] transition-colors"
              title="Убрать сигнал"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/>
              </svg>
            </button>
          </div>
        )
      })}

      {/* Add button + picker dropdown */}
      <div ref={ref} className="relative">
        <button
          ref={buttonRef}
          type="button"
          onClick={() => {
            if (!open) { computeDropStyle(); setStep('list'); setPicked(null) }
            setOpen(v => !v)
          }}
          className="w-full border border-dashed border-blue-800 text-blue-500 rounded-md py-1.5 text-[11px] hover:border-blue-600 hover:text-blue-400 transition-colors"
        >
          + {buttonLabel ?? 'Добавить сигнал'}
        </button>

        {open && ReactDOM.createPortal(
          <div ref={dropRef} style={dropStyle} className="bg-[#0d1628] border border-white/[.10] rounded-xl shadow-2xl overflow-hidden">
            {step === 'list' ? (
              <div className="max-h-64 overflow-y-auto p-1">
                {allowedLoading ? (
                  <div className="py-5 text-center text-[11px] text-slate-500">Загрузка...</div>
                ) : available.length === 0 && customSignals.length === 0 ? (
                  <div className="py-5 text-center text-[11px] text-slate-500">Нет доступных сигналов</div>
                ) : (
                  <>
                    {customSignals.length > 0 && (
                      <>
                        <div className="px-2.5 py-1 text-[9px] font-bold uppercase tracking-wide text-slate-600">Мои сигналы</div>
                        {customSignals.map(cs => (
                          <button key={cs.id} type="button" onClick={() => selectCustomSignal(cs)}
                            className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-white/[.05] flex items-start gap-2.5 transition-colors">
                            <span className="shrink-0 mt-px rounded-[4px] bg-[#e879f9]/[.15] px-1.5 py-1 text-[9px] font-bold uppercase tracking-wide text-[#f0abfc]" title="Комбинированный сигнал">
                              {cs.badge}
                            </span>
                            <div className="min-w-0">
                              <div className="text-[12px] font-semibold text-[#e6ebf5] leading-none mb-0.5">{cs.name}</div>
                              <div className="text-[10px] text-slate-500 leading-snug truncate">{cs.components.map(c => c.signal_name).join(' + ')}</div>
                            </div>
                          </button>
                        ))}
                        <div className="my-1 h-px bg-white/[.06]" />
                      </>
                    )}
                    {available.map(sig => (
                      <button key={sig.id} type="button" onClick={() => selectSignal(sig)}
                        className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-white/[.05] flex items-start gap-2.5 transition-colors">
                        <span className="shrink-0 mt-px w-8 h-6 rounded-[4px] bg-[#1a2545] border border-[rgba(91,140,255,.3)] text-[#8babff] font-bold text-[9px] flex items-center justify-center tracking-[.3px]">
                          {sig.abbr}
                        </span>
                        <div className="min-w-0">
                          <div className="text-[12px] font-semibold text-[#e6ebf5] leading-none mb-0.5">{sig.name}</div>
                          <div className="text-[10px] text-slate-500 leading-snug">{sig.desc}</div>
                        </div>
                      </button>
                    ))}
                  </>
                )}
              </div>
            ) : (step === 'config' || step === 'edit') && picked ? (
              <div className="p-3 space-y-3">
                <div className="flex items-center gap-2">
                  <span className="w-8 h-6 shrink-0 rounded-[4px] bg-[#1a2545] border border-[rgba(91,140,255,.3)] text-[#8babff] font-bold text-[9px] flex items-center justify-center">
                    {picked.abbr}
                  </span>
                  <span className="text-[12px] font-semibold text-[#e6ebf5]">{picked.name}</span>
                  <button
                    type="button"
                    onClick={() => step === 'edit'
                      ? (setOpen(false), setStep('list'), setPicked(null), setEditingIdx(null))
                      : setStep('list')
                    }
                    className="ml-auto text-[11px] text-slate-500 hover:text-slate-300 transition-colors"
                  >
                    {step === 'edit' ? '✕' : '← назад'}
                  </button>
                </div>

                {'tf' in (picked.defaults ?? {}) && (
                  <div>
                    <div className="text-[10px] text-slate-500 mb-1.5">Таймфрейм</div>
                    <div className="flex gap-1 flex-wrap">
                      {(['1m','5m','15m','1h','4h','1D'] as const).map(t => (
                        <button key={t} type="button"
                          onClick={() => setParams(p => ({ ...p, tf: t }))}
                          className={`px-2 py-1 rounded-[5px] text-[10px] font-semibold transition-colors ${
                            (params.tf ?? picked.defaults?.tf) === t
                              ? 'bg-blue-700 text-white'
                              : 'bg-[#0e1525] text-slate-400 hover:bg-white/[.06]'
                          }`}
                        >
                          {t}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {picked.params.filter((p: { key: string }) => p.key !== 'tf').map((p: { key: string; label: string; kind: string; step?: number; options?: string[] }) => {
                  const val = params[p.key]
                  return (
                    <div key={p.key}>
                      <div className="text-[10px] text-slate-500 mb-1.5">{p.label}</div>
                      {p.kind === 'number' ? (
                        <input
                          type="number" step={p.step ?? 1}
                          value={typeof val === 'number' ? val : 0}
                          onChange={e => setParams(pr => ({ ...pr, [p.key]: Number(e.target.value) }))}
                          className="w-full bg-[#0e1525] border border-white/10 rounded-md px-2.5 py-1.5 text-sm text-gray-100 focus:outline-none focus:border-blue-500"
                        />
                      ) : p.kind === 'segmented' && p.options ? (
                        <div className="flex gap-1 flex-wrap">
                          {p.options.map((opt: string) => (
                            <button key={opt} type="button"
                              onClick={() => setParams(pr => ({ ...pr, [p.key]: opt }))}
                              className={`px-2.5 py-1 rounded-[5px] text-[11px] font-medium transition-colors ${
                                val === opt ? 'bg-blue-700 text-white' : 'bg-[#0e1525] text-slate-400 hover:bg-white/[.06]'
                              }`}
                            >
                              {({ trend:'Тренд', flat:'Боковик', bull:'Лонг', bear:'Шорт', both:'Оба' } as Record<string,string>)[opt] ?? opt}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )
                })}

                <button
                  type="button"
                  onClick={step === 'edit' ? handleApplyEdit : handleAdd}
                  className="w-full py-2 bg-blue-600 hover:bg-blue-500 text-white text-[12px] font-semibold rounded-lg transition-colors"
                >
                  {step === 'edit' ? 'Применить' : 'Добавить сигнал'}
                </button>
              </div>
            ) : null}
          </div>,
          document.body
        )}
      </div>
    </div>
  )
}
