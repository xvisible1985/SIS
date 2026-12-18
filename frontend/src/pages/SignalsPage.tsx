import { CustomSignalCard, SIGNAL_CARD_STYLES } from '../features/indicators/components/CustomSignalCard'
import { useState, useRef, useCallback, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { setSignalChartIntent } from '../stores/signalChartStore'
import { useMarketIndicators, toBybitInterval } from '../hooks/useMarketIndicators'
import { SignalChartModal } from '../components/signals/SignalChartModal'
import type { IndicatorMarker } from '../hooks/useMarketIndicators'
import { IndicatorCard } from '../features/indicators/components/IndicatorCard'
import { SignalCard }    from '../features/indicators/components/SignalCard'
import { FlyingCardOverlay } from '../features/indicators/components/FlyingCardOverlay'
import { INDICATORS }   from '../features/indicators/indicators'
import { SIGNALS }      from '../features/indicators/signals'
import type { IndicatorDef, BaseParams, SignalDef } from '../features/indicators/types'
import { X } from 'lucide-react'
import { SignalsSectionTabs } from '../components/signals/SignalsSectionTabs'
import { apiClient } from '../api/client'
import { comboPreview, createCustomSignal, deleteCustomSignal, listCustomSignals, setCustomSignalPinned } from '../api/customSignals'
import type { CustomSignal, SignalCardStyle } from '../types'

interface EnabledItem { id: string; panel: string }

function useEnabledContent(userEndpoint: string, adminEndpoint: string) {
  const [items, setItems] = useState<EnabledItem[] | null>(null)
  useEffect(() => {
    // Always try admin endpoint first; if 403 (not admin) fall back to user endpoint.
    // This ensures correct data regardless of stale localStorage isAdmin flag.
    apiClient.get<{ id: string; status: string; panel: string }[]>(adminEndpoint)
      .then(res => setItems(res.data.filter(x => x.status !== 'disabled')))
      .catch(() =>
        apiClient.get<EnabledItem[]>(userEndpoint)
          .then(res => setItems(res.data))
          .catch(() => setItems(null))
      )
  }, [userEndpoint, adminEndpoint])
  return items
}

const COINS = [
  'BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT',
  'ADAUSDT', 'DOGEUSDT', 'AVAXUSDT', 'DOTUSDT', 'MATICUSDT',
  'LTCUSDT', 'LINKUSDT', 'TRXUSDT', 'TONUSDT', 'SUIUSDT',
]

const TIMEFRAMES = [
  { label: '1м', value: '1m' }, { label: '5м', value: '5m' },
  { label: '15м', value: '15m' }, { label: '30м', value: '30m' },
  { label: '1ч', value: '1h' }, { label: '4ч', value: '4h' },
  { label: '1д', value: '1d' },
]

function normalizeComboInterval(interval: string): string {
  return /^\d+$/.test(interval) || /^[DWM]$/.test(interval) ? interval : toBybitInterval(interval)
}

const MA_INDICATORS = new Set(['EMA', 'SMA', 'MACD', 'BB', 'Ichimoku', 'Supertrend'])

interface ChartModal {
  symbol: string
  interval: string
  title: string
  badgeColor: 'green' | 'red' | 'neutral'
  badgeLabel: string
  markers: IndicatorMarker[]
  showMA: boolean
}

interface ConstructorItem { type: 'indicator' | 'signal'; id: string }
interface DraftComponent extends ConstructorItem {
  key: number
  params: Record<string, unknown>
}

const COMBO_INDICATORS = new Set(['rsi', 'macd', 'ema', 'sma', 'bb', 'stoch', 'st', 'adx', 'price-change'])
const LIVE_ONLY_SIGNALS = new Set(['whale', 'leverage', 'timesfm'])

interface FlyingCard {
  item: { type: 'indicator'; def: IndicatorDef<BaseParams> } | { type: 'signal'; def: SignalDef<Record<string, unknown>> };
  sourceRect: DOMRect
  instanceKey?: number
}

const DRAG_KEY = 'application/x-sis-item'
const POOL_DRAG_KEY = 'application/x-sis-custom-signal'

/** Vertical resizer (splits columns) */
function VSplit({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) {
  return (
    <div
      onMouseDown={onMouseDown}
      className="group relative z-10 flex w-3 flex-shrink-0 cursor-col-resize items-center justify-center select-none"
    >
      <div className="flex flex-col gap-[3px] opacity-0 transition-opacity group-hover:opacity-100">
        <span className="h-[3px] w-[3px] rounded-full bg-white/30" />
        <span className="h-[3px] w-[3px] rounded-full bg-white/30" />
        <span className="h-[3px] w-[3px] rounded-full bg-white/30" />
      </div>
    </div>
  )
}

/** Horizontal resizer (splits rows) */
function HSplit({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) {
  return (
    <div
      onMouseDown={onMouseDown}
      className="group relative z-10 flex h-3 flex-shrink-0 cursor-row-resize items-center justify-center select-none"
    >
      <div className="flex flex-row gap-[3px] opacity-0 transition-opacity group-hover:opacity-100">
        <span className="h-[3px] w-[3px] rounded-full bg-white/30" />
        <span className="h-[3px] w-[3px] rounded-full bg-white/30" />
        <span className="h-[3px] w-[3px] rounded-full bg-white/30" />
      </div>
    </div>
  )
}

type MobileTabKey = 'indicators' | 'signals'

export function SignalsPage() {
  const navigate = useNavigate()
  const [mobileTab, setMobileTab] = useState<MobileTabKey>('signals')
  const enabledSignals    = useEnabledContent('/signal-types',    '/admin/signal-types')
  const enabledIndicators = useEnabledContent('/indicator-types', '/admin/indicator-types')

  // Indicators panel: enabled indicators with panel='indicator' + enabled signals with panel='indicator'
  const indicatorPanelInds = enabledIndicators
    ? INDICATORS.filter(i => enabledIndicators.find(x => x.id === i.id && x.panel === 'indicator'))
    : INDICATORS
  const indicatorPanelSigs = enabledSignals
    ? SIGNALS.filter(s => enabledSignals.find(x => x.id === s.id && x.panel === 'indicator'))
    : []

  // Signals panel: enabled signals with panel='signal' + enabled indicators with panel='signal'
  const signalPanelSigs = enabledSignals
    ? SIGNALS.filter(s => enabledSignals.find(x => x.id === s.id && x.panel === 'signal'))
    : SIGNALS
  const signalPanelInds = enabledIndicators
    ? INDICATORS.filter(i => enabledIndicators.find(x => x.id === i.id && x.panel === 'signal'))
    : []

  const [constructorItems, setConstructorItems] = useState<DraftComponent[]>([])
  const nextComponentKey = useRef(0)
  const [savedSignals, setSavedSignals] = useState<CustomSignal[]>([])
  const [name, setName] = useState('')
  const [cardStyle, setCardStyle] = useState<SignalCardStyle>('standard')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [listError, setListError] = useState('')
  const [signalActionError, setSignalActionError] = useState('')
  const [pendingSignals, setPendingSignals] = useState<Set<string>>(new Set())
  const signalActions = useRef(new Set<string>())
  const [isPoolDragOver, setIsPoolDragOver] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const previewRequest = useRef(0)

  useEffect(() => {
    let active = true
    listCustomSignals().then(results => {
      if (active) setSavedSignals(previous => [
        ...previous, ...results.filter(signal => !previous.some(item => item.id === signal.id)),
      ])
    }).catch(() => { if (active) setListError('Не удалось загрузить сохранённые сигналы') })
    return () => { active = false; previewRequest.current++ }
  }, [])

  const pinnedSignals = savedSignals.filter(signal => signal.pinned)

  const availableComponents = [
    ...[...signalPanelSigs, ...indicatorPanelSigs].filter(def => def.id !== 'bybit-news' && !def.botEntryOnly)
      .map(def => ({ type: 'signal' as const, def })),
    ...[...signalPanelInds, ...indicatorPanelInds].filter(def => COMBO_INDICATORS.has(def.id))
      .map(def => ({ type: 'indicator' as const, def })),
  ]


  const mobileTabs: { key: MobileTabKey; label: string; count: number }[] = [
    { key: 'indicators', label: 'Индикаторы', count: indicatorPanelInds.length + indicatorPanelSigs.length },
    { key: 'signals',    label: 'Сигналы',    count: signalPanelSigs.length + signalPanelInds.length + pinnedSignals.length },
  ]

  const [selectedCoin, setSelectedCoin] = useState('BTCUSDT')
  const [selectedTf, setSelectedTf] = useState('1h')
  const { connected, indicatorMarkers, candles } = useMarketIndicators(selectedCoin, selectedTf)

  const [chartModal, setChartModal] = useState<ChartModal | null>(null)
  const [isDragOver, setIsDragOver] = useState(false)
  const [flyingCard, setFlyingCard] = useState<FlyingCard | null>(null)
  const [paramsMap, setParamsMap] = useState<Record<string, Record<string, unknown>>>({})

  function getP(id: string, defaults: Record<string, unknown>): Record<string, unknown> {
    return paramsMap[id] ?? defaults
  }
  function setP(id: string, next: Record<string, unknown>) {
    setParamsMap(prev => ({ ...prev, [id]: next }))
  }

  function openSignalChart(sig: SignalDef<Record<string, unknown>>, params?: Record<string, unknown>) {
    setSignalChartIntent({
      signalId: sig.id,
      signalName: sig.name,
      params: params ?? (sig.defaults as Record<string, unknown>),
      symbol: selectedCoin,
      tf: selectedTf,
    })
    navigate('/signal-chart')
  }

  const containerRef = useRef<HTMLDivElement>(null)
  const [topLeftPct,  setTopLeftPct]  = useState(50)
  const [bottomPx,    setBottomPx]    = useState(280)
  const [botLeftPct,  setBotLeftPct]  = useState(66)

  const onTopSplit = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX; const startPct = topLeftPct
    const onMove = (ev: MouseEvent) => {
      const w = containerRef.current?.clientWidth ?? 1
      setTopLeftPct(Math.min(80, Math.max(20, startPct + ((ev.clientX - startX) / w) * 100)))
    }
    const onUp = () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
    window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp)
  }, [topLeftPct])

  const onHSplit = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const startY = e.clientY; const startPx = bottomPx
    const onMove = (ev: MouseEvent) => setBottomPx(Math.min(520, Math.max(120, startPx - (ev.clientY - startY))))
    const onUp = () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
    window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp)
  }, [bottomPx])

  const onBotSplit = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX; const startPct = botLeftPct
    const onMove = (ev: MouseEvent) => {
      const w = containerRef.current?.clientWidth ?? 1
      setBotLeftPct(Math.min(85, Math.max(15, startPct + ((ev.clientX - startX) / w) * 100)))
    }
    const onUp = () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
    window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp)
  }, [botLeftPct])

  function startDrag(e: React.DragEvent, item: ConstructorItem) {
    e.dataTransfer.setData(DRAG_KEY, JSON.stringify(item))
    e.dataTransfer.effectAllowed = 'copy'
  }
  function onPoolDragOver(event: React.DragEvent) {
    if (!event.dataTransfer.types.includes(POOL_DRAG_KEY)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    setIsPoolDragOver(true)
  }

  function onPoolDragLeave(event: React.DragEvent) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
    setIsPoolDragOver(false)
  }

  function onPoolDrop(event: React.DragEvent) {
    if (!event.dataTransfer.types.includes(POOL_DRAG_KEY)) return
    event.preventDefault()
    setIsPoolDragOver(false)
    const signal = savedSignals.find(item => item.id === event.dataTransfer.getData(POOL_DRAG_KEY))
    if (signal) void updateSavedSignal(signal, true)
  }

  async function updateSavedSignal(signal: CustomSignal, action: boolean | 'delete') {
    if (signalActions.current.has(signal.id)) return
    if (action === 'delete') {
      if (!window.confirm(`Удалить сигнал «${signal.name}»?`)) return
    } else if (Boolean(signal.pinned) === action) {
      return
    }

    signalActions.current.add(signal.id)
    setPendingSignals(new Set(signalActions.current))
    setSignalActionError('')
    try {
      if (action === 'delete') {
        await deleteCustomSignal(signal.id)
        setSavedSignals(previous => previous.filter(item => item.id !== signal.id))
      } else {
        await setCustomSignalPinned(signal.id, action)
        setSavedSignals(previous => previous.map(item => item.id === signal.id ? { ...item, pinned: action } : item))
      }
    } catch (error) {
      const fallback = action === 'delete' ? 'Не удалось удалить сигнал' : 'Не удалось обновить пул сигналов'
      setSignalActionError(error instanceof Error ? error.message : fallback)
    } finally {
      signalActions.current.delete(signal.id)
      setPendingSignals(new Set(signalActions.current))
    }
  }

  function onDropZoneOver(e: React.DragEvent) {
    if (!e.dataTransfer.types.includes(DRAG_KEY)) return
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setIsDragOver(true)
  }
  function onDropZoneLeave(e: React.DragEvent) {
    if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) return
    setIsDragOver(false)
  }
  function addConstructorItem(item: ConstructorItem) {
    if (saving) return
    const component = availableComponents.find(({ type, def }) => type === item.type && def.id === item.id)
    if (!component) {
      setSaveError('Этот сигнал недоступен для комбинирования')
      return
    }
    setSaveError('')
    const key = ++nextComponentKey.current
    const params = { ...getP(item.id, component.def.defaults as Record<string, unknown>), tf: toBybitInterval(selectedTf) }
    setConstructorItems(prev => [...prev, { ...item, key, params }])
  }
  function onDrop(e: React.DragEvent) {
    e.preventDefault(); setIsDragOver(false)
    const raw = e.dataTransfer.getData(DRAG_KEY)
    if (!raw) return
    try {
      addConstructorItem(JSON.parse(raw))
    } catch {}
  }
  function updateComponent(key: number, params: Record<string, unknown>) {
    setConstructorItems(previous => previous.map(item => item.key === key ? { ...item, params } : item))
  }

  function formatTimeframe(interval: string) {
    return TIMEFRAMES.find(tf => toBybitInterval(tf.value) === interval || tf.value === interval)?.label ?? interval
  }

  const draftTitle = name.trim()
  const draftBadge = Array.from(draftTitle.toUpperCase().replace(/\s/g, '')).slice(0, 4).join('')
  const draftComponents = constructorItems.map(item => ({
    signal_id: item.id,
    signal_name: availableComponents.find(({ def }) => def.id === item.id)?.def.name ?? item.id,
    params: item.params,
  }))

  async function saveSignal(event: React.FormEvent) {
    event.preventDefault()
    if (saving || !draftTitle || constructorItems.length < 2) return
    setSaving(true)
    setSaveError('')
    try {
      const { id } = await createCustomSignal(draftTitle, draftBadge, draftComponents.map(({ signal_id, params }) => ({ signal_id, params })), cardStyle)
      setSavedSignals(previous => [{ id, name: draftTitle, badge: draftBadge, components: draftComponents, card_style: cardStyle, created_at: new Date().toISOString() }, ...previous])
      setConstructorItems([])
      setName('')
      setCardStyle('standard')
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Не удалось создать сигнал')
    } finally {
      setSaving(false)
    }
  }

  async function showComboPreview(signal: CustomSignal) {
    const request = ++previewRequest.current
    setPreviewError('')
    const signalInterval = normalizeComboInterval(String(signal.components.find(component => component.params.tf)?.params.tf ?? selectedTf))
    const interval = TIMEFRAMES.find(tf => toBybitInterval(tf.value) === signalInterval)?.value ?? selectedTf
    try {
      const components = signal.components.map(({ signal_id, params }) => ({ signal_id, params }))
      const events = await comboPreview(selectedCoin, signalInterval, components)
      if (request !== previewRequest.current) return
      setChartModal({
        symbol: selectedCoin, interval,
        title: signal.name, badgeColor: 'neutral', badgeLabel: signal.badge, showMA: false,
        markers: events.flatMap(event => event.state === 'neutral' ? [] : [{
          time: event.time, direction: event.state === 'buy' ? 'bullish' : 'bearish', label: signal.badge,
        }]),
      })
    } catch (error) {
      if (request === previewRequest.current) setPreviewError(error instanceof Error ? error.message : 'Не удалось открыть предпросмотр')
    }
  }

  function renderConstructor() {
    return (
      <section aria-label="Конструктор сигналов" className="flex min-h-0 flex-1 flex-col"
        onDragOver={onDropZoneOver} onDragLeave={onDropZoneLeave} onDrop={onDrop}>
        <form onSubmit={saveSignal} className="space-y-2 border-b border-white/[.06] p-3">
          <div className="flex flex-wrap gap-2">
            <select aria-label="Добавить сигнал" value="" disabled={saving}
              onChange={event => {
                const selected = availableComponents.find(({ type, def }) => type + ':' + def.id === event.target.value)
                if (selected) addConstructorItem({ type: selected.type, id: selected.def.id })
              }} className="min-w-0 flex-1 rounded-md border border-white/10 bg-[#151922] px-2 py-1 text-xs">
              <option value="">Добавить сигнал…</option>
              {availableComponents.map(({ type, def }) => <option key={type + ':' + def.id} value={type + ':' + def.id}>{def.name}</option>)}
            </select>
            <input aria-label="Название сигнала" placeholder="Название сигнала" value={name} disabled={saving}
              onChange={event => setName(event.target.value)} maxLength={80}
              className="min-w-0 flex-1 rounded-md border border-white/10 bg-[#151922] px-2 py-1 text-xs" />
            <select aria-label="Оформление карточки" title="Оформление карточки" value={cardStyle}
              disabled={saving} onChange={event => setCardStyle(event.target.value as SignalCardStyle)}
              className="min-w-0 rounded-md border border-white/10 bg-[#151922] px-2 py-1 text-xs">
              {SIGNAL_CARD_STYLES.map(preset => <option key={preset.value} value={preset.value}>{preset.label}</option>)}
            </select>
            <button type="submit" disabled={saving || constructorItems.length < 2 || !name.trim()}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-40">
              {saving ? 'Сохранение…' : 'Создать сигнал'}
            </button>
          </div>
          <p className="text-[11px] text-slate-400">Добавьте минимум два условия. Сигнал сработает, когда все условия совпадут по направлению.</p>
          {saveError && <p role="alert" className="text-xs text-rose-300">{saveError}</p>}
        </form>
        <div className={`flex-1 overflow-auto p-3 ${isDragOver ? 'bg-blue-400/10' : ''}`}>
          {(draftTitle || constructorItems.length > 0) && (
            <section aria-label="Предпросмотр карточки" className="mb-3 max-w-md space-y-1.5">
              <div className="text-[11px] font-medium text-slate-400">Предпросмотр карточки</div>
              <CustomSignalCard name={draftTitle || 'Новый сигнал'} badge={draftBadge}
                components={draftComponents} cardStyle={cardStyle} formatTimeframe={formatTimeframe} />
            </section>
          )}
          {!constructorItems.length && <p className="text-xs text-slate-400">Перетащите карточки сюда или выберите сигнал из списка.</p>}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))] gap-3">
            {constructorItems.map((item, index) => {
              const ind = item.type === 'indicator' ? INDICATORS.find(i => i.id === item.id) : undefined
              const sig = item.type === 'signal' ? SIGNALS.find(i => i.id === item.id) : undefined
              const matchesChart = String(item.params.tf) === toBybitInterval(selectedTf)
              return (
                <div key={item.key} className="min-w-0 space-y-2">
                  {ind && <IndicatorCard indicator={ind} candles={matchesChart ? candles : undefined} hideBadge={!matchesChart} value={item.params as BaseParams}
                    onChange={params => updateComponent(item.key, params)}
                    onSettingsClick={rect => setFlyingCard({ item: { type: 'indicator', def: ind as IndicatorDef<BaseParams> }, sourceRect: rect, instanceKey: item.key })} />}
                  {sig && <SignalCard signal={sig} candles={matchesChart ? candles : undefined} hideBadge={!matchesChart} value={item.params}
                    onChange={params => updateComponent(item.key, params)}
                    onSettingsClick={rect => setFlyingCard({ item: { type: 'signal', def: sig as SignalDef<Record<string, unknown>> }, sourceRect: rect, instanceKey: item.key })} />}
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <label className="flex items-center gap-2 text-slate-400">
                      Таймфрейм
                      <select aria-label={'Таймфрейм компонента ' + (index + 1)} value={String(item.params.tf)} disabled={saving}
                        className="rounded bg-slate-800 px-2 py-1 text-slate-200"
                        onChange={event => updateComponent(item.key, { ...item.params, tf: event.target.value })}>
                        {TIMEFRAMES.map(tf => <option key={tf.value} value={toBybitInterval(tf.value)}>{tf.label}</option>)}
                      </select>
                    </label>
                    <button type="button" aria-label={'Убрать компонент ' + (index + 1)} disabled={saving}
                      className="rounded p-1 text-slate-400 hover:text-rose-300"
                      onClick={() => setConstructorItems(previous => previous.filter(component => component.key !== item.key))}><X size={14} /></button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </section>
    )
  }

  function renderPersonalSignal(signal: CustomSignal, fromSavedPanel = false) {
    const timeframes = new Set(signal.components.map(item => normalizeComboInterval(String(item.params.tf ?? selectedTf))))
    const noPreview = timeframes.size > 1 || signal.components.some(item => LIVE_ONLY_SIGNALS.has(item.signal_id))
    const pending = pendingSignals.has(signal.id)
    return (
      <CustomSignalCard key={signal.id} name={signal.name} badge={signal.badge}
        components={signal.components} cardStyle={signal.card_style} formatTimeframe={formatTimeframe}
        chartUnavailable={noPreview} onChartClick={noPreview ? undefined : () => void showComboPreview(signal)}
        onDragStart={fromSavedPanel && !pending ? event => {
          event.dataTransfer.setData(POOL_DRAG_KEY, signal.id)
          event.dataTransfer.effectAllowed = 'copy'
        } : undefined}
        onDragEnd={fromSavedPanel ? () => setIsPoolDragOver(false) : undefined}
        actions={{
          pinned: Boolean(signal.pinned), pending,
          onTogglePin: () => void updateSavedSignal(signal, !signal.pinned),
          onDelete: () => void updateSavedSignal(signal, 'delete'),
        }} />
    )
  }

  function renderSavedSignals() {
    return (
      <section aria-label="Мои сигналы" className="flex-1 space-y-2 overflow-auto p-3">
        {listError && <p role="alert" className="text-xs text-rose-300">{listError}</p>}
        {!savedSignals.length && !listError && <p className="text-xs text-slate-400">Сохранённых сигналов пока нет.</p>}
        {savedSignals.map(signal => renderPersonalSignal(signal, true))}
      </section>
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[#0a0d14] text-slate-200">
      <SignalsSectionTabs />

      {/* Toolbar */}
      <div className="flex h-auto min-h-11 flex-shrink-0 flex-wrap items-center gap-2 border-b border-white/[.06] px-3 py-1.5 md:h-11 md:flex-nowrap md:gap-3 md:py-0 md:px-5">
        <span className="text-sm font-semibold text-slate-100">Сигналы</span>
        <select value={selectedCoin} onChange={e => setSelectedCoin(e.target.value)}
          className="rounded border border-white/[.08] bg-white/[.04] px-2 py-0.5 text-xs text-slate-200 focus:outline-none">
          {COINS.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <div className="flex max-w-full gap-0.5 overflow-x-auto">
          {TIMEFRAMES.map(tf => (
            <button key={tf.value} onClick={() => setSelectedTf(tf.value)}
              className={`flex-shrink-0 rounded px-2 py-0.5 text-xs transition-colors ${selectedTf === tf.value ? 'bg-[#5b8cff]/30 text-[#b8c8ff]' : 'text-slate-500 hover:text-slate-300'}`}>
              {tf.label}
            </button>
          ))}
        </div>
        <span className={`ml-auto flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${connected ? 'bg-emerald-400/15 text-emerald-300' : 'bg-white/[.04] text-slate-500'}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-emerald-400' : 'animate-pulse bg-slate-500'}`} />
          {connected ? 'Live' : 'Подключение...'}
        </span>
      </div>

      {(signalActionError || previewError) && (
        <p role="alert" className="shrink-0 border-b border-rose-400/20 px-4 py-2 text-xs text-rose-300">
          {signalActionError || previewError}
        </p>
      )}

      {/* Panel layout — desktop (resizable split panes, drag-and-drop) */}
      <div ref={containerRef} className="hidden flex-1 flex-col gap-0 overflow-hidden p-2.5 pb-2.5 md:flex">

        {/* Top row */}
        <div className="flex flex-1 overflow-hidden" style={{ minHeight: 0 }}>

          {/* Indicators panel */}
          <div className="flex flex-col overflow-hidden rounded-xl border border-white/[.07] bg-[#0d1018]" style={{ width: `${topLeftPct}%` }}>
            <div className="rounded-t-xl border-b border-white/[.06] bg-blue-500/[.07] px-5 py-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-blue-300/70">
                Индикаторы <span className="ml-1.5 font-mono text-blue-400/50">{indicatorPanelInds.length + indicatorPanelSigs.length}</span>
              </span>
            </div>
            <div className="flex-1 overflow-auto px-5 py-4">
              <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
                {indicatorPanelInds.map(ind => (
                  <div key={ind.id} draggable
                    onDragStart={e => startDrag(e, { type: 'indicator', id: ind.id })}
                    className="cursor-grab active:cursor-grabbing">
                    <IndicatorCard
                      indicator={ind}
                      candles={candles}
                      value={getP(ind.id, ind.defaults as Record<string, unknown>) as BaseParams}
                      onChange={p => setP(ind.id, p)}
                      onSettingsClick={rect => setFlyingCard({ item: { type: 'indicator', def: ind as IndicatorDef<BaseParams> }, sourceRect: rect })}
                    />
                  </div>
                ))}
                {indicatorPanelSigs.map(sig => (
                  <div key={sig.id} draggable={!sig.botEntryOnly}
                    onDragStart={e => startDrag(e, { type: 'signal', id: sig.id })}
                    className="cursor-grab active:cursor-grabbing">
                    <SignalCard
                      signal={sig}
                      candles={candles}
                      value={getP(sig.id, sig.defaults)}
                      onChange={p => setP(sig.id, p)}
                      onSettingsClick={rect => setFlyingCard({ item: { type: 'signal', def: sig as SignalDef<Record<string, unknown>> }, sourceRect: rect })}
                      onChartClick={sig.botEntryOnly ? undefined : () => openSignalChart(sig as SignalDef<Record<string,unknown>>, getP(sig.id, sig.defaults))}
                    />
                  </div>
                ))}
              </div>
            </div>
          </div>

          <VSplit onMouseDown={onTopSplit} />

          {/* Signals panel */}
          <section aria-label="Пул сигналов" onDragOver={onPoolDragOver} onDragLeave={onPoolDragLeave} onDrop={onPoolDrop}
            className={`flex flex-1 flex-col overflow-hidden rounded-xl border bg-[#0d1018] ${isPoolDragOver ? 'border-violet-400/60' : 'border-white/[.07]'}`}>
            <div className="rounded-t-xl border-b border-white/[.06] bg-violet-500/[.07] px-5 py-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-violet-300/70">
                Сигналы <span className="ml-1.5 font-mono text-violet-400/50">{signalPanelSigs.length + signalPanelInds.length + pinnedSignals.length}</span>
              </span>
            </div>
            <div className="flex-1 overflow-auto px-5 py-4">
              <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
                {pinnedSignals.map(signal => renderPersonalSignal(signal))}
                {signalPanelSigs.map(sig => (
                  <div key={sig.id} draggable={!sig.botEntryOnly}
                    onDragStart={e => startDrag(e, { type: 'signal', id: sig.id })}
                    className="cursor-grab active:cursor-grabbing">
                    <SignalCard
                      signal={sig}
                      candles={candles}
                      value={getP(sig.id, sig.defaults)}
                      onChange={p => setP(sig.id, p)}
                      onSettingsClick={rect => setFlyingCard({ item: { type: 'signal', def: sig as SignalDef<Record<string, unknown>> }, sourceRect: rect })}
                      onChartClick={sig.botEntryOnly ? undefined : () => openSignalChart(sig as SignalDef<Record<string,unknown>>, getP(sig.id, sig.defaults))}
                    />
                  </div>
                ))}
                {signalPanelInds.map(ind => (
                  <div key={ind.id} draggable
                    onDragStart={e => startDrag(e, { type: 'indicator', id: ind.id })}
                    className="cursor-grab active:cursor-grabbing">
                    <IndicatorCard
                      indicator={ind}
                      candles={candles}
                      value={getP(ind.id, ind.defaults as Record<string, unknown>) as BaseParams}
                      onChange={p => setP(ind.id, p)}
                      onSettingsClick={rect => setFlyingCard({ item: { type: 'indicator', def: ind as IndicatorDef<BaseParams> }, sourceRect: rect })}
                    />
                  </div>
                ))}
              </div>
            </div>
          </section>

        </div>

        <HSplit onMouseDown={onHSplit} />

        {/* Bottom row */}
        <div className="flex flex-shrink-0 overflow-hidden" style={{ height: `${bottomPx}px` }}>

          {/* Constructor panel */}
          <div className="flex flex-col overflow-hidden rounded-xl border border-white/[.07] bg-[#0d1018]" style={{ width: `${botLeftPct}%` }}>
            <div className="rounded-t-xl border-b border-white/[.06] bg-emerald-500/[.07] px-5 py-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-emerald-300/70">
                Конструктор сигналов
                {constructorItems.length > 0 && (
                  <span className="ml-2 font-mono text-emerald-400/50">{constructorItems.length}</span>
                )}
              </span>
            </div>
            {renderConstructor()}
          </div>

          <VSplit onMouseDown={onBotSplit} />

          {/* My Signal panel */}
          <div className="flex flex-1 flex-col overflow-hidden rounded-xl border border-white/[.07] bg-[#0d1018]">
            <div className="rounded-t-xl border-b border-white/[.06] bg-sky-500/[.07] px-5 py-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-sky-300/70">
                Мои сигналы
              </span>
            </div>
            {renderSavedSignals()}
          </div>

        </div>

      </div>

      {/* Panel layout — mobile (tabs, single column, tap-to-add instead of drag) */}
      <div className="flex flex-1 flex-col overflow-hidden md:hidden">
        <div className="flex flex-shrink-0 items-center gap-1 overflow-x-auto border-b border-white/[.06] px-2 py-1.5">
          {mobileTabs.map(t => (
            <button key={t.key} type="button" onClick={() => setMobileTab(t.key)}
              className={`flex flex-shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                mobileTab === t.key ? 'bg-[#5b8cff]/20 text-[#b8c8ff]' : 'text-slate-500 hover:text-slate-300'
              }`}>
              {t.label}
              {t.count > 0 && <span className="rounded-full bg-white/[.08] px-1.5 text-[10px]">{t.count}</span>}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-auto px-3 py-3">
          {mobileTab === 'indicators' && (
            <div className="flex flex-col gap-3">
              {indicatorPanelInds.map(ind => (
                <IndicatorCard
                  key={ind.id}
                  indicator={ind}
                  candles={candles}
                  value={getP(ind.id, ind.defaults as Record<string, unknown>) as BaseParams}
                  onChange={p => setP(ind.id, p)}
                  onSettingsClick={rect => setFlyingCard({ item: { type: 'indicator', def: ind as IndicatorDef<BaseParams> }, sourceRect: rect })}
                />
              ))}
              {indicatorPanelSigs.map(sig => (
                <SignalCard
                  key={sig.id}
                  signal={sig}
                  candles={candles}
                  value={getP(sig.id, sig.defaults)}
                  onChange={p => setP(sig.id, p)}
                  onSettingsClick={rect => setFlyingCard({ item: { type: 'signal', def: sig as SignalDef<Record<string, unknown>> }, sourceRect: rect })}
                  onChartClick={sig.botEntryOnly ? undefined : () => openSignalChart(sig as SignalDef<Record<string,unknown>>, getP(sig.id, sig.defaults))}
                />
              ))}
            </div>
          )}

          {mobileTab === 'signals' && (
            <div className="flex flex-col gap-3">
              <details className="rounded-lg border border-white/10 bg-[#0d1018]">
                <summary className="cursor-pointer px-3 py-2 text-xs font-semibold text-emerald-300">Собрать сигнал</summary>
                {renderConstructor()}
                {renderSavedSignals()}
              </details>
              {pinnedSignals.map(signal => renderPersonalSignal(signal))}
              {signalPanelSigs.map(sig => (
                <SignalCard
                  key={sig.id}
                  signal={sig}
                  candles={candles}
                  value={getP(sig.id, sig.defaults)}
                  onChange={p => setP(sig.id, p)}
                  onSettingsClick={rect => setFlyingCard({ item: { type: 'signal', def: sig as SignalDef<Record<string, unknown>> }, sourceRect: rect })}
                  onChartClick={sig.botEntryOnly ? undefined : () => openSignalChart(sig as SignalDef<Record<string,unknown>>, getP(sig.id, sig.defaults))}
                />
              ))}
              {signalPanelInds.map(ind => (
                <IndicatorCard
                  key={ind.id}
                  indicator={ind}
                  candles={candles}
                  value={getP(ind.id, ind.defaults as Record<string, unknown>) as BaseParams}
                  onChange={p => setP(ind.id, p)}
                  onSettingsClick={rect => setFlyingCard({ item: { type: 'indicator', def: ind as IndicatorDef<BaseParams> }, sourceRect: rect })}
                />
              ))}
            </div>
          )}

        </div>
      </div>

      {/* Flying card settings overlay */}
      {flyingCard && (
        <FlyingCardOverlay
          item={flyingCard.item}
          sourceRect={flyingCard.sourceRect}
          candles={candles}
          value={constructorItems.find(item => item.key === flyingCard.instanceKey)?.params
            ?? getP(flyingCard.item.def.id, flyingCard.item.def.defaults as Record<string, unknown>)}
          onChange={params => {
            if (flyingCard.instanceKey === undefined) setP(flyingCard.item.def.id, params)
            else updateComponent(flyingCard.instanceKey, params)
          }}
          onClose={() => setFlyingCard(null)}
        />
      )}

      {/* Chart Modal */}
      {chartModal && (
        <SignalChartModal
          symbol={chartModal.symbol}
          interval={chartModal.interval}
          title={chartModal.title}
          badgeColor={chartModal.badgeColor}
          badgeLabel={chartModal.badgeLabel}
          markers={chartModal.markers}
          showMA={chartModal.showMA}
          onClose={() => setChartModal(null)}
        />
      )}
    </div>
  )
}
