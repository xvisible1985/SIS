import { useEffect, useMemo, useRef, useState } from 'react'
import { createChart, CandlestickSeries, createSeriesMarkers, type IChartApi, type ISeriesApi, ColorType } from 'lightweight-charts'
import type { Candle } from '../../hooks/terminal/useCandles'
import type { Position, ActiveOrder, ChartExecution, Strategy, StrategyLevel, MatrixRelativePreview } from '../../types'

export interface ChartOverlaySettings {
  showPositions: boolean
  showPlacedOrders: boolean
  showTakenOrders: boolean
  showTakeProfit: boolean
  showStopLoss: boolean
  bothDirections: boolean
  showSafeZone: boolean
  showSLMarkers: boolean
}

interface Props {
  candles: Candle[]
  candleSymbol: string | null
  positions: Position[]
  orders: ActiveOrder[]
  executions?: ChartExecution[]
  symbol: string
  lastPrice: string | null
  onLoadMore: (before: number) => Promise<void>
  overlaySettings?: ChartOverlaySettings
  strategyDir?: 'long' | 'short' | null
  stratIdShort?: string | null
  currentCycleNum?: number | null
  strategyLevels?: StrategyLevel[]
  legacyImportedLevels?: boolean
  relativeSlots?: boolean
  relativePreviewAccum?: MatrixRelativePreview | null
  relativePreviewCounter?: MatrixRelativePreview | null
  tickerPrices?: Map<string, number>
  safeZone?: { low: number; high: number } | null
  hedgePairTarget?: number | null
  structureTrades?: Strategy[]
}

export function parseOrderLabel(linkId: string, side?: string): string {
  if (!linkId) return ''
  // Per-level matrix SL orders: SIS_STR-{stratId8}-msl-{slotEncoded}-{seq}
  // Slot encoding: positive/zero → plain digits, negative → "n{abs}" (e.g. slot -1 → "n1")
  if (linkId.includes('-msl-')) {
    const parts = linkId.split('-')
    const raw = parts.length > 3 ? parts[3] : '?'
    const display = raw.startsWith('n') ? `-${raw.slice(1)}` : raw
    return `SL_L(${display})`
  }
  // TP orders: optional slot suffix "l{N}" or "ln{N}" (negative slot) directly after "tp".
  // Old format: SIS_STR-{id}-tp-{cycle}-{seq}
  // New format: SIS_STR-{id}-tpl{slotStr}-{cycle}-{seq}
  const tpMatch = linkId.match(/^(?:SIS_STR|STP)-[a-f0-9]+-tp(l[n\d]+)?(-\d+)+$/)
  if (tpMatch) {
    const slotRaw = tpMatch[1]  // e.g. "l2", "ln1", or undefined
    let slotLabel = ''
    if (slotRaw) {
      const enc = slotRaw.slice(1)  // remove leading "l"
      const num = enc.startsWith('n') ? -parseInt(enc.slice(1)) : parseInt(enc)
      if (!isNaN(num)) slotLabel = ` L(${num})`
    }
    const dir = side === 'Sell' ? 'TP_LONG' : side === 'Buy' ? 'TP_SHORT' : 'TP'
    return `${dir}${slotLabel}`
  }
  if (/^(SIS_STR|STP)-[a-f0-9]+-sl(-\d+)+$/.test(linkId))
    return side === 'Sell' ? 'SL_LONG' : side === 'Buy' ? 'SL_SHORT' : 'SL'
  // ALS per-level stops — fresh: SIS_STR-{stratId8}-alssl-{cycle}-{levelIdx};
  // restored from als_stop_memory: SIS_STR-{stratId8}-alsrestore-{levelIdx}.
  // Must be checked before the plain '-als-' branch below (both contain it as a substring).
  // -alssl-{cycle}-{levelIdx}[-stamp]: the optional trailing stamp makes each placement unique.
  const alssl = linkId.match(/-alssl-\d+-(\d+)(?:-[0-9a-z]+)?$/)
  if (alssl) return `SL_L(${alssl[1]})`
  if (linkId.includes('-alsrestore-')) {
    const parts = linkId.split('-')
    return `SL_L(${parts[parts.length - 1]})`
  }
  // ALS entry/top-up level orders: SIS_STR-{stratId8}-als-{cycle}-{levelIdx}; resting
  // conditional (als_exchange_orders) top-ups use -alsx- instead.
  // The generic grid/matrix regex below requires a purely-numeric segment right after the
  // strategy id (cycle), so the literal "als" there always failed to match — these orders
  // got label='' and never rendered as chart lines/price markers at all.
  const alsEntry = linkId.match(/-als-\d+-(\d+)(?:-[0-9a-z]+)?$/)
  if (alsEntry) return `L${alsEntry[1]}`
  // -alsx-{cycle}-{levelIdx}-{stamp}: the trailing stamp makes every (re)placement unique.
  const alsx = linkId.match(/-alsx-\d+-(\d+)-[0-9a-z]+$/)
  if (alsx) return `L${alsx[1]}`
  // Grid virtual: -{repriceGen}-v  Matrix virtual: -v{repriceGen}
  const m = linkId.match(/^(SIS_STR|STR)-[a-f0-9]+-\d+-(\d+)(?:-(?:v\d+|\d+(?:-v)?))?$/)
  return m ? `L${m[2]}` : ''
}

// ALS level-order link IDs: -als-/-alsx-{cycle}-{level}[-stamp] are entries, -alssl-{cycle}-{level}
// and -alsrestore-{level} are the level's protective stop (a closing order).
export function alsExecLevel(linkId?: string): { levelIdx: number; closing: boolean } | null {
  if (!linkId) return null
  let m = linkId.match(/-als(?:x)?-\d+-(\d+)(?:-[0-9a-z]+)?$/)
  if (m) return { levelIdx: parseInt(m[1]), closing: false }
  m = linkId.match(/-alssl-\d+-(\d+)(?:-[0-9a-z]+)?$/) || linkId.match(/-alsrestore-(\d+)$/)
  if (m) return { levelIdx: parseInt(m[1]), closing: true }
  return null
}

function isTPLinkId(linkId?: string): boolean {
  return !!linkId && /^(SIS_STR|STP)-[a-f0-9]+-tp(l[n\d]+)?(-\d+)+$/.test(linkId)
}

// Extracts cycle number from SIS order link IDs. Returns null for unknown formats.
export function extractCycleNum(linkId?: string): number | null {
  if (!linkId) return null
  // SIS_STR-{id}-tp[l{slot}]-{cycle}[-{seq}] or SIS_STR-{id}-sl-{cycle}[-{seq}]
  let m = linkId.match(/^(?:SIS_STR|STP)-[a-f0-9]+-(?:tp(?:l[n\d]+)?|sl)-(\d+)/)
  if (m) return parseInt(m[1])
  // ALS entry/top-up and per-level-stop orders: -als-{cycle}-{levelIdx} / -alssl-{cycle}-{levelIdx}.
  // (-alsrestore-{levelIdx} has no embedded cycle number at all — falls through to null.)
  m = linkId.match(/^(?:SIS_STR|STR)-[a-f0-9]+-als(?:sl)?-(\d+)-\d+(?:-[0-9a-z]+)?$/)
  if (m) return parseInt(m[1])
  m = linkId.match(/^(?:SIS_STR|STR)-[a-f0-9]+-alsx-(\d+)-\d+-[0-9a-z]+$/)
  if (m) return parseInt(m[1])
  // Grid virtual: -{repriceGen}-v  Matrix virtual: -v{repriceGen}
  m = linkId.match(/^(?:SIS_STR|STR)-[a-f0-9]+-(\d+)-\d+(?:-(?:v\d+|\d+(?:-v)?))?$/)
  if (m) return parseInt(m[1])
  return null
}

function pctFromPrice(orderPrice: number, currentPrice: number, positionIsLong = false): string {
  // For long positions: positive = current above level (profitable), negative = below (not yet reached)
  // For short positions (default): positive = level above current, negative = below current
  const pct = positionIsLong
    ? (currentPrice - orderPrice) / orderPrice * 100
    : (orderPrice - currentPrice) / currentPrice * 100
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`
}

function autoPrecision(price: number): { precision: number; minMove: number } {
  if (price >= 1000) return { precision: 2, minMove: 0.01 }
  if (price >= 10)   return { precision: 3, minMove: 0.001 }
  if (price >= 1)    return { precision: 4, minMove: 0.0001 }
  if (price >= 0.1)  return { precision: 5, minMove: 0.00001 }
  if (price >= 0.01) return { precision: 6, minMove: 0.000001 }
  if (price >= 0.001)return { precision: 7, minMove: 0.0000001 }
  return { precision: 8, minMove: 0.00000001 }
}

// Returns true when a link ID belongs to a different SIS strategy (not the current one).
// Used to hide ghost orders/executions from deleted strategies that share the same symbol.
export function isOtherStrategyLinkId(linkId: string | undefined, stratIdShort: string | null | undefined): boolean {
  if (!linkId || !stratIdShort) return false
  return /^(?:SIS_STR|STP|STR)-[a-f0-9]/.test(linkId) && !linkId.includes(stratIdShort)
}

// Resolves the cycle number to filter chart price lines/markers by. `currentCycleNum`
// comes from an async per-strategy fetch (TerminalPage.tsx) that is briefly null right
// after switching strategy cards (or before the initial fetch resolves). During that
// gap, falling back to "no cycle filter" would let orders/executions from an already-
// reset old cycle leak through as stale lines. Instead, derive the effective cycle from
// the max cycle number seen among this strategy's own orders — the same live data the
// chart is about to render — so stale-cycle data never renders even during that window.
export function deriveEffectiveCycleNum(
  currentCycleNum: number | null | undefined,
  stratIdShort: string | null | undefined,
  orders: { orderLinkId?: string }[],
): number | null {
  let effective: number | null = currentCycleNum ?? null
  if (effective === null && stratIdShort) {
    for (const o of orders) {
      if (!o.orderLinkId?.includes(stratIdShort)) continue
      const n = extractCycleNum(o.orderLinkId)
      if (n !== null && (effective === null || n > effective)) effective = n
    }
  }
  return effective
}

// Reports whether this strategy currently has a live (not-ended) cycle. Once a cycle
// ends, GetStrategyState deliberately returns an empty strategyLevels array (see its own
// backend comment) — but leftover exchange orders from that now-dead cycle can still pass
// the orderLinkId cycle-number check, since nothing bumps the cycle number until a NEW
// cycle actually starts. A live cycle always has at least L(0), so "we know the cycle
// number but got zero levels" reliably means "cycle just ended, nothing from it belongs
// on the chart anymore" — found live (2026-07-17) as ghost L1/L4/L5 lines lingering on a
// 0/8 ended-cycle card. When no strategy is selected (stratIdShort is null) or the cycle
// number hasn't loaded yet, there's nothing to gate — default to "live" (unfiltered).
export function isCycleLive(
  currentCycleNum: number | null | undefined,
  stratIdShort: string | null | undefined,
  strategyLevels: { level_idx: number }[] | null | undefined,
): boolean {
  if (!stratIdShort || currentCycleNum == null) return true
  return (strategyLevels?.length ?? 0) > 0
}

export function selectStructureChartTrades(strategies: Strategy[], accountId: string | null, symbol: string, selected: Strategy | null): Strategy[] {
  if (!accountId) return []
  const matching = strategies.filter(strategy => strategy.strategy_type === 'structure' &&
    strategy.symbol === symbol && strategy.account_id === accountId &&
    (strategy.status === 'active' || strategy.status === 'finishing'))
  if (selected?.symbol !== symbol || selected.account_id !== accountId) return matching
  if (selected.strategy_type !== 'structure') return []
  const selectedTrade = matching.find(trade => trade.id === selected.id)
  return selectedTrade ? [selectedTrade] : matching
}

function protectionLabel(order: ActiveOrder, positions: Position[], trades: Strategy[]): string {
  const price = Number(order.triggerPrice)
  if (!(price > 0) || order.orderLinkId) return ''
  const long = order.side === 'Sell'
  const suffix = long ? '_LONG' : '_SHORT'
  if (['StopLoss', 'PartialStopLoss'].includes(order.stopOrderType ?? '')) return 'SL' + suffix
  if (['TakeProfit', 'PartialTakeProfit'].includes(order.stopOrderType ?? '')) return 'TP' + suffix
  const pos = positions.find(p => p.symbol === order.symbol && p.side === (long ? 'Buy' : 'Sell') &&
    Number(p.size) > 0 && (!order.category || !p.category || p.category === order.category))
  if (pos && Number(pos.stopLoss) === price && !(Number(pos.trailingStop) > 0)) return 'SL' + suffix
  if (pos && Number(pos.takeProfit) === price) return 'TP' + suffix
  for (const trade of trades) {
    if (trade.symbol !== order.symbol || trade.strategy_type !== 'structure' ||
        trade.direction !== (long ? 'long' : 'short') || !['active', 'finishing'].includes(trade.status)) continue
    if (Number(trade.structure?.stop_price) === price) return 'SL' + suffix
    if (Number(trade.structure?.take_profit_price) === price) return 'TP' + suffix
  }
  return ''
}

export function Chart({ candles, candleSymbol, positions, orders, executions, symbol, lastPrice, onLoadMore, overlaySettings, strategyDir, stratIdShort, currentCycleNum, strategyLevels, relativeSlots, relativePreviewAccum, relativePreviewCounter, tickerPrices, safeZone, hedgePairTarget, structureTrades }: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  // Width of the right price axis (px). Used on phones to lay a scroll-through overlay over it.
  const [priceAxisW, setPriceAxisW] = useState(0)
  const overlayRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const markersPluginRef = useRef<any>(null)
  const priceLines = useRef<any[]>([])
  const currentPriceLineRef = useRef<any>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hedgePairTargetLineRef = useRef<any>(null)
  const safeZoneOverlayRef = useRef<HTMLDivElement>(null)
  const priceLabelOverlayRef = useRef<HTMLDivElement>(null)
  const priceLineTitlesRef = useRef<{ price: number; color: string; text: string; filled: boolean; isEntry?: boolean; leftOffset?: number }[]>([])
  const loadedSymbolRef = useRef<string | null>(null)
  const prevFirstTimeRef = useRef<number | null>(null)
  const tickerRef = useRef<Map<string, number> | undefined>(tickerPrices)
  useEffect(() => { tickerRef.current = tickerPrices }, [tickerPrices])
  const onLoadMoreRef = useRef(onLoadMore)
  const oldestTimeRef = useRef<number | null>(null)
  const loadingMoreRef = useRef(false)
  const lastLoadMoreRef = useRef(0)
  const lastPrecisionRef = useRef(-1)
  const [afterSetData, setAfterSetData] = useState(0)
  const [timeBadge, setTimeBadge] = useState<{ x: number; label: string } | null>(null)

  // Infer direction from live orders or open positions when strategyDir hasn't loaded yet (page refresh).
  const effectiveDir = useMemo(() => {
    if (strategyDir) return strategyDir
    for (const o of orders) {
      if (o.symbol !== symbol) continue  // only current symbol's orders
      const lbl = parseOrderLabel(o.orderLinkId, o.side)
      if (lbl?.includes('_LONG')) return 'long'
      if (lbl?.includes('_SHORT')) return 'short'
    }
    for (const p of positions) {
      if (p.symbol !== symbol) continue
      if (p.side === 'Buy') return 'long'
      if (p.side === 'Sell') return 'short'
    }
    return null
  }, [strategyDir, orders, positions, symbol])

  useEffect(() => { onLoadMoreRef.current = onLoadMore }, [onLoadMore])

  useEffect(() => {
    oldestTimeRef.current = candles[0]?.time ?? null
  }, [candles])

  // Init chart once
  useEffect(() => {
    if (!containerRef.current) return

    const themeColors = (dark: boolean) => ({
      layout: {
        background: { type: ColorType.Solid, color: dark ? '#0a0a0f' : '#ffffff' },
        textColor: dark ? '#9ca3af' : '#374151',
      },
      grid: {
        vertLines: { color: dark ? '#1a1a2e' : '#e5e7eb' },
        horzLines: { color: dark ? '#1a1a2e' : '#e5e7eb' },
      },
      rightPriceScale: { borderColor: dark ? '#2d2d3d' : '#d1d5db' },
      timeScale: { borderColor: dark ? '#2d2d3d' : '#d1d5db', timeVisible: true },
    })

    const dark = document.documentElement.classList.contains('dark')
    // tickMarkFormatter: type 0=Year 1=Month 2=DayOfMonth 3=Time 4=TimeWithSeconds
    const tzTickMarkFormatter = (time: number, type: number) => {
      const d = new Date(time * 1000) // local timezone via Date
      if (type === 0) return String(d.getFullYear())
      if (type === 1) return d.toLocaleDateString('ru-RU', { month: 'short' })
      if (type === 2) return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
      if (type === 3) return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    }
    const chart = createChart(containerRef.current, {
      width: containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
      ...themeColors(dark),
      crosshair: { mode: 1 },
      timeScale: {
        borderColor: dark ? '#2d2d3d' : '#d1d5db',
        timeVisible: true,
        tickMarkFormatter: tzTickMarkFormatter,
      },
      localization: {
        locale: 'ru-RU',
        timeFormatter: (time: number) => {
          const d = new Date(time * 1000)
          return d.toLocaleString('ru-RU', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })
        },
      },
    })
    chartRef.current = chart
    const syncAxisWidth = () => {
      const w = chart.priceScale('right').width()
      setPriceAxisW(prev => (prev === w ? prev : w))
    }

    // Phones: a vertical one-finger drag on the chart body changes the time scale (zoom, anchored
    // at the latest candle) instead of LWC's default vertical price-pan; horizontal drag still
    // pans and two-finger pinch still zooms. Swipe up = zoom in.
    const isPhone = window.matchMedia('(max-width: 767px)').matches
    let touchCleanup: (() => void) | null = null
    if (isPhone && containerRef.current) {
      chart.applyOptions({ handleScroll: { vertTouchDrag: false } })
      const el = containerRef.current
      let mode: 'none' | 'v' | 'h' = 'none'
      let sx = 0, sy = 0, ly = 0
      const onStart = (e: TouchEvent) => {
        if (e.touches.length !== 1) { mode = 'none'; return }
        sx = e.touches[0].clientX; sy = ly = e.touches[0].clientY; mode = 'none'
      }
      const onMove = (e: TouchEvent) => {
        if (e.touches.length !== 1) return
        const x = e.touches[0].clientX, y = e.touches[0].clientY
        if (mode === 'none') {
          const dx = Math.abs(x - sx), dy = Math.abs(y - sy)
          if (dx < 6 && dy < 6) return
          mode = dy > dx ? 'v' : 'h'
        }
        if (mode !== 'v') return
        const range = chart.timeScale().getVisibleLogicalRange()
        if (range) {
          const span = range.to - range.from
          const nextSpan = Math.min(2000, Math.max(8, span * Math.exp(-(ly - y) * 0.01)))
          chart.timeScale().setVisibleLogicalRange({ from: range.to - nextSpan, to: range.to })
        }
        ly = y
      }
      el.addEventListener('touchstart', onStart, { passive: true })
      el.addEventListener('touchmove', onMove, { passive: true })
      touchCleanup = () => { el.removeEventListener('touchstart', onStart); el.removeEventListener('touchmove', onMove) }
    }

    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#00DC82', downColor: '#ef4444',
      borderUpColor: '#00DC82', borderDownColor: '#ef4444',
      wickUpColor: '#00DC82', wickDownColor: '#ef4444',
      lastValueVisible: false,
      priceLineVisible: false,
    })
    seriesRef.current = series
    markersPluginRef.current = createSeriesMarkers(series)

    // Subscribe to visible range changes to load historical data
    chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      syncAxisWidth()
      if (!range || loadingMoreRef.current) return
      if (Date.now() - lastLoadMoreRef.current < 1500) return
      if (range.from < 10 && oldestTimeRef.current) {
        lastLoadMoreRef.current = Date.now()
        loadingMoreRef.current = true
        onLoadMoreRef.current(oldestTimeRef.current).finally(() => {
          loadingMoreRef.current = false
        })
      }
    })

    chart.subscribeCrosshairMove(param => {
      if (!param.point || param.time == null) {
        setTimeBadge(null)
        return
      }
      const d = new Date((param.time as number) * 1000)
      const label = d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' })
      const w = containerRef.current?.clientWidth ?? 999
      const clampedX = Math.max(36, Math.min(w - 36, param.point.x))
      setTimeBadge({ x: clampedX, label })
    })

    const themeObserver = new MutationObserver(() => {
      chart.applyOptions(themeColors(document.documentElement.classList.contains('dark')))
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })

    const ro = new ResizeObserver(() => {
      if (containerRef.current) {
        chart.applyOptions({
          width: containerRef.current.clientWidth,
          height: containerRef.current.clientHeight,
        })
        syncAxisWidth()
      }
    })
    ro.observe(containerRef.current)

    return () => {
      touchCleanup?.()
      ro.disconnect()
      themeObserver.disconnect()
      markersPluginRef.current = null
      chart.remove()
      loadedSymbolRef.current = null
      prevFirstTimeRef.current = null
    }
  }, [])

  // Clear stale candles immediately when symbol changes (before new candles arrive)
  useEffect(() => {
    if (!seriesRef.current) return
    if (loadedSymbolRef.current && loadedSymbolRef.current.split(':')[0] !== symbol) {
      seriesRef.current.setData([])
      loadedSymbolRef.current = null
      prevFirstTimeRef.current = null
    }
  }, [symbol])

  // Candles: full setData on symbol change, prepend for history, live update() for ticks
  useEffect(() => {
    if (!seriesRef.current || !candles.length || !candleSymbol || candleSymbol.split(':')[0] !== symbol) return

    const isNewSymbol = loadedSymbolRef.current !== candleSymbol
    const isPrepend = !isNewSymbol
      && prevFirstTimeRef.current !== null
      && candles[0].time < prevFirstTimeRef.current

    prevFirstTimeRef.current = candles[0].time

    if (isNewSymbol) {
      seriesRef.current.setData(candles as any)
      // Apply precision immediately from candle data (before lastPrice WebSocket tick arrives)
      const lastClose = candles[candles.length - 1]?.close
      if (lastClose && lastClose > 0) {
        const { precision, minMove } = autoPrecision(lastClose)
        lastPrecisionRef.current = precision
        seriesRef.current.applyOptions({ priceFormat: { type: 'custom', formatter: (p: number) => p.toFixed(precision), minMove } })
      }
      chartRef.current?.priceScale('right').applyOptions({ autoScale: true })
      chartRef.current?.timeScale().fitContent()
      chartRef.current?.timeScale().applyOptions({ rightOffset: Math.round(candles.length * 0.2) })
      loadedSymbolRef.current = candleSymbol
      lastLoadMoreRef.current = Date.now() + 2000  // suppress auto-load right after initial load
      setAfterSetData(n => n + 1)
    } else if (isPrepend) {
      // Preserve viewport when prepending historical candles
      const visibleRange = chartRef.current?.timeScale().getVisibleRange()
      seriesRef.current.setData(candles as any)
      setAfterSetData(n => n + 1)
      if (visibleRange) {
        requestAnimationFrame(() => {
          chartRef.current?.timeScale().setVisibleRange(visibleRange as any)
        })
      }
    } else {
      // Live tick
      const last = candles[candles.length - 1]
      if (last) seriesRef.current.update(last as any)
    }
  }, [candles, candleSymbol, symbol])

  // Current price line — updates on every tick
  useEffect(() => {
    const series = seriesRef.current
    if (!series) return
    if (currentPriceLineRef.current) {
      try { series.removePriceLine(currentPriceLineRef.current) } catch {}
      currentPriceLineRef.current = null
    }
    const price = lastPrice ? parseFloat(lastPrice) : 0
    if (price > 0) {
      currentPriceLineRef.current = series.createPriceLine({
        price,
        color: '#64748b',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: false,
        title: '',
      })
    }
  }, [lastPrice, afterSetData])

  // Hedge pair target — dashed amber line at planned paired-close level
  useEffect(() => {
    const series = seriesRef.current
    if (!series) return
    if (hedgePairTargetLineRef.current) {
      try { series.removePriceLine(hedgePairTargetLineRef.current) } catch {}
      hedgePairTargetLineRef.current = null
    }
    if (hedgePairTarget && hedgePairTarget > 0) {
      hedgePairTargetLineRef.current = series.createPriceLine({
        price: hedgePairTarget,
        color: 'rgba(245,158,11,.75)',
        lineWidth: 1,
        lineStyle: 3, // LargeDashed
        axisLabelVisible: true,
        title: '⇌',
      })
    }
  }, [hedgePairTarget, afterSetData])

  // Auto price precision — updates series priceFormat when the price magnitude changes
  useEffect(() => {
    const series = seriesRef.current
    if (!series || !lastPrice) return
    const price = parseFloat(lastPrice)
    if (!price || price <= 0) return
    const { precision, minMove } = autoPrecision(price)
    if (precision === lastPrecisionRef.current) return
    lastPrecisionRef.current = precision
    series.applyOptions({ priceFormat: { type: 'custom', formatter: (p: number) => p.toFixed(precision), minMove } })
  }, [lastPrice])

  // Price lines — positions and orders
  useEffect(() => {
    const series = seriesRef.current
    if (!series) return

    for (const line of priceLines.current) {
      try { series.removePriceLine(line) } catch {}
    }
    priceLines.current = []
    priceLineTitlesRef.current = []

    const currentPrice = lastPrice ? parseFloat(lastPrice) : 0
    const dirFilter = overlaySettings && !overlaySettings.bothDirections && effectiveDir ? effectiveDir : null

    const effectiveCycleNum = deriveEffectiveCycleNum(currentCycleNum, stratIdShort, orders)

    const cycleIsLive = isCycleLive(currentCycleNum, stratIdShort, strategyLevels)

    const structureLevels: { kind: 'entry' | 'tp' | 'sl'; price: number; isLong: boolean }[] = []
    const validPrice = (price: number | undefined): price is number => price !== undefined && Number.isFinite(price) && price > 0
    const tradesOnChart = candleSymbol?.split(':')[0] === symbol ? structureTrades ?? [] : []
    for (const trade of tradesOnChart) {
      if (trade.symbol !== symbol || (trade.status !== 'active' && trade.status !== 'finishing')) continue
      const plan = trade.structure
      if (!plan || !validPrice(plan.fill_price)) continue
      const isLong = trade.direction === 'long'
      if (dirFilter && isLong !== (dirFilter === 'long')) continue
      structureLevels.push({ kind: 'entry', price: plan.fill_price, isLong })
      if (validPrice(plan.stop_price)) structureLevels.push({ kind: 'sl', price: plan.stop_price, isLong })
      if (validPrice(plan.take_profit_price)) structureLevels.push({ kind: 'tp', price: plan.take_profit_price, isLong })
    }
    for (const level of structureLevels) {
      const { kind, price, isLong } = level
      const enabled = kind === 'entry' ? overlaySettings?.showPositions : kind === 'tp' ? overlaySettings?.showTakeProfit : overlaySettings?.showStopLoss
      if (enabled === false) continue
      const color = kind === 'entry' ? '#9ca3af' : kind === 'tp' ? '#5b8cff' : '#f59e0b'
      const label = kind === 'entry' ? 'ТВХ' : `${kind.toUpperCase()}_${isLong ? 'LONG' : 'SHORT'}`
      const pct = currentPrice > 0 ? ` ${pctFromPrice(price, currentPrice, isLong)}` : ''
      priceLineTitlesRef.current.push({ price, color, text: label + pct, filled: false, isEntry: true, leftOffset: 28 })
      priceLines.current.push(series.createPriceLine({
        price, color, lineWidth: kind === 'entry' ? 2 : 1, lineStyle: kind === 'entry' ? 0 : 1,
        axisLabelVisible: false, title: '',
      }))
    }

    for (const pos of positions.filter(p => {
      if (p.symbol !== symbol) return false
      if (overlaySettings && !overlaySettings.showPositions) return false
      if (dirFilter) return dirFilter === 'long' ? p.side === 'Buy' : p.side === 'Sell'
      return true
    })) {
      const price = parseFloat(pos.entryPrice)
      if (!price) continue
      const pct = currentPrice > 0 ? ` ${pctFromPrice(price, currentPrice, pos.side === 'Buy')}` : ''
      if (!structureLevels.some(level => level.kind === 'entry' && level.price === price && level.isLong === (pos.side === 'Buy'))) {
        if (!stratIdShort) priceLineTitlesRef.current.push({ price, color: '#9ca3af', text: `ТВХ${pct}`, filled: false, isEntry: true, leftOffset: 28 })
        priceLines.current.push(series.createPriceLine({
          price,
          color: '#9ca3af',
          lineWidth: 2,
          lineStyle: 0,
          axisLabelVisible: false,
          title: '',
        }))
      }

      // Trailing stop lines — drawn when Bybit reports trailingStop on the position.
      const tsCallback = parseFloat(pos.trailingStop ?? '0')
      const tsActive  = parseFloat(pos.activePrice  ?? '0')
      const tsStop    = parseFloat(pos.stopLoss      ?? '0')
      if (tsCallback > 0) {
        // Once activated Bybit populates stopLoss with the current trailing level.
        if (tsStop > 0) {
          const tsPct = currentPrice > 0 ? ` ${pctFromPrice(tsStop, currentPrice)}` : ''
          priceLineTitlesRef.current.push({ price: tsStop, color: '#f59e0b', text: `TS${tsPct}`, filled: false })
          priceLines.current.push(series.createPriceLine({
            price: tsStop,
            color: '#f59e0b',
            lineWidth: 1,
            lineStyle: 1,
            axisLabelVisible: false,
            title: '',
          }))
        } else if (tsActive > 0) {
          const taPct = currentPrice > 0 ? ` ${pctFromPrice(tsActive, currentPrice)}` : ''
          priceLineTitlesRef.current.push({ price: tsActive, color: 'rgba(245,158,11,0.5)', text: `TS↑${taPct}`, filled: false })
          priceLines.current.push(series.createPriceLine({
            price: tsActive,
            color: 'rgba(245,158,11,0.5)',
            lineWidth: 1,
            lineStyle: 3,
            axisLabelVisible: false,
            title: '',
          }))
        }
      }
    }

    const virtualLevelIdxs = new Set(
      (strategyLevels ?? [])
        .filter(l => (l.status === 'pending' || l.force_virtual) && l.status !== 'cancelled' && l.status !== 'filled' && l.status !== 'sl_closed')
        .map(l => l.level_idx)
    )
    const levelSlotMap = new Map<number, number>(
      (strategyLevels ?? [])
        .filter(l => l.slot != null)
        .map(l => [l.level_idx, l.slot as number])
    )
    // Relative-slots (Novabot) mode: label by the renumbered relative_slot instead of
    // the absolute slot. Falls back to the absolute slot when a relative number is absent.
    const levelRelSlotMap = new Map<number, number>(
      (strategyLevels ?? [])
        .filter(l => l.relative_slot != null && l.relative_slot !== 0)
        .map(l => [l.level_idx, l.relative_slot as number])
    )
    const resolveLabel = (lbl: string): string => {
      const m = lbl.match(/^L(\d+)$/)
      if (!m) return lbl
      const idx = parseInt(m[1])
      if (relativeSlots) {
        const rel = levelRelSlotMap.get(idx)
        if (rel != null) return `L(${rel})`
      }
      const slot = levelSlotMap.get(idx)
      return slot != null ? `L(${slot})` : lbl
    }

    for (const ord of orders.filter(o => {
      if (o.symbol !== symbol) return false
      // Exchange-created position protection has no client link. The structure
      // line already represents the same closing-side trigger and uses TP/SL visibility.
      if (!o.orderLinkId && Number(o.triggerPrice) > 0 && structureLevels.some(level =>
        level.kind !== 'entry' && level.price === Number(o.triggerPrice) && level.isLong === (o.side === 'Sell'),
      )) return false
      // Hide orders belonging to a different strategy (ghost orders from deleted strategies).
      if (isOtherStrategyLinkId(o.orderLinkId, stratIdShort)) return false
      if (stratIdShort && o.orderLinkId?.includes(stratIdShort)) {
        // Cycle has ended — leftover exchange orders from it don't belong on the chart
        // even though their embedded cycle number still matches (see cycleIsLive above).
        if (!cycleIsLive) return false
        // Show only orders from the current cycle — hide any other cycle (old or phantom).
        if (effectiveCycleNum != null) {
          const ordCycle = extractCycleNum(o.orderLinkId)
          if (ordCycle !== null && ordCycle !== effectiveCycleNum) return false
        }
      }
      const lbl = protectionLabel(o, positions, tradesOnChart) || parseOrderLabel(o.orderLinkId, o.side)
      // Skip exchange orders whose level is tracked as virtual in strategyLevels
      const lvMatch = lbl.match(/^L(\d+)/)
      if (lvMatch && virtualLevelIdxs.has(parseInt(lvMatch[1]))) return false
      const isTP = lbl.startsWith('TP')
      const isSL = lbl.startsWith('SL')
      if (overlaySettings) {
        if (isTP && !overlaySettings.showTakeProfit) return false
        if (isSL && !overlaySettings.showStopLoss) return false
        if (!isTP && !isSL && !overlaySettings.showPlacedOrders) return false
      }
      if (dirFilter) {
        if (lbl.includes('_LONG')) return dirFilter === 'long'
        if (lbl.includes('_SHORT')) return dirFilter === 'short'
        // Matrix per-level SL (SL_L(N)): closing order — side is opposite to position direction
        if (/^SL_L\(/.test(lbl)) return dirFilter === 'long' ? o.side === 'Sell' : o.side === 'Buy'
        return dirFilter === 'long' ? o.side === 'Buy' : o.side === 'Sell'
      }
      return true
    })) {
      const isLong = ord.side === 'Buy'
      const label = protectionLabel(ord, positions, tradesOnChart) || resolveLabel(parseOrderLabel(ord.orderLinkId, ord.side))
      const color = label.startsWith('TP') ? '#5b8cff' : label.startsWith('SL_L') ? '#facc15' : label.startsWith('SL') ? '#f59e0b' : (isLong ? '#34d399' : '#f87171')
      const isTpSl = label.startsWith('TP') || label.startsWith('SL')
      // TP_LONG/SL_LONG close a long position (side=Sell); use long-perspective sign: +=above level, -=below
      const posIsLong = label.startsWith('TP_LONG') || label.startsWith('SL_LONG')
      if (ord.triggerPrice && parseFloat(ord.triggerPrice) > 0) {
        const p = parseFloat(ord.triggerPrice)
        const usdt = (parseFloat(ord.qty) * p).toFixed(0)
        const pct = currentPrice > 0 ? ` ${pctFromPrice(p, currentPrice, posIsLong)}` : ''
        const prefix = label || (isLong ? 'Buy' : 'Sell')
        priceLineTitlesRef.current.push({ price: p, color, text: `${prefix}${pct} ${usdt}$`, filled: false, isEntry: isTpSl, leftOffset: isTpSl ? 28 : undefined })
        priceLines.current.push(series.createPriceLine({
          price: p,
          color,
          lineWidth: 1,
          lineStyle: 1,
          axisLabelVisible: false,
          title: '',
        }))
      }
      if (ord.price && parseFloat(ord.price) > 0) {
        const p = parseFloat(ord.price)
        const pct = currentPrice > 0 ? ` ${pctFromPrice(p, currentPrice, posIsLong)}` : ''
        const prefix = label || (isLong ? 'Buy' : 'Sell')
        const usdt = (parseFloat(ord.qty) * p).toFixed(0)
        priceLineTitlesRef.current.push({ price: p, color, text: `${prefix}${pct} ${usdt}$`, filled: false, isEntry: isTpSl, leftOffset: isTpSl ? 28 : undefined })
        priceLines.current.push(series.createPriceLine({
          price: p,
          color,
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: false,
          title: '',
        }))
      }
    }
    // Virtual levels — pending (matrix) or force_virtual (regular strategies)
    if (!overlaySettings || overlaySettings.showPlacedOrders) {
      for (const lv of (strategyLevels ?? []).filter(l => (l.status === 'pending' || l.force_virtual) && l.status !== 'cancelled' && l.status !== 'filled' && l.status !== 'sl_closed' && l.target_price > 0)) {
        if (dirFilter) {
          const lvLong = lv.side === 'Buy'
          if (dirFilter === 'long' && !lvLong) continue
          if (dirFilter === 'short' && lvLong) continue
        }
        const p = lv.target_price
        const isLong = lv.side === 'Buy'
        const pct = currentPrice > 0 ? ` ${pctFromPrice(p, currentPrice, isLong)}` : ''
        const usdt = lv.size_usdt > 0 ? ` ${lv.size_usdt.toFixed(0)}$` : ''
        const color = isLong ? '#6ee7b7' : '#fca5a5'
        const vText = `${lv.slot != null ? `L(${lv.slot})` : `L${lv.level_idx}`}${pct}${usdt} [V]`
        priceLineTitlesRef.current.push({ price: p, color, text: vText, filled: false })
        priceLines.current.push(series.createPriceLine({
          price: p,
          color,
          lineWidth: 1,
          lineStyle: 3,
          axisLabelVisible: false,
          title: '',
        }))
      }
    }

    // Relative-slots preview — the next upcoming accumulation/counter slot for a
    // relative_slots matrix strategy, computed live by the backend and NOT yet an actual
    // strategy_levels row (unlike the virtual-pending block above). Shown so the next
    // target is visible before price reaches it, same idea as absolute-mode virtual
    // levels — both accum and counter previews use the same order side as the strategy's
    // own direction (matrixLevelSide is direction-only, not side-specific on the backend).
    if ((!overlaySettings || overlaySettings.showPlacedOrders) && stratIdShort) {
      const isLong = effectiveDir === 'long'
      if (!dirFilter || (dirFilter === 'long') === isLong) {
        for (const preview of [relativePreviewAccum, relativePreviewCounter]) {
          if (!preview || preview.price <= 0) continue
          const p = preview.price
          const pct = currentPrice > 0 ? ` ${pctFromPrice(p, currentPrice, isLong)}` : ''
          const color = isLong ? '#6ee7b7' : '#fca5a5'
          const vText = `L(${preview.slot})${pct}${preview.virtual ? ' [V]' : ''}`
          priceLineTitlesRef.current.push({ price: p, color, text: vText, filled: false })
          priceLines.current.push(series.createPriceLine({
            price: p,
            color,
            lineWidth: 1,
            lineStyle: 3,
            axisLabelVisible: false,
            title: '',
          }))
        }
      }
    }

    // Execution price lines — thin solid lines for filled orders
    if (!overlaySettings || overlaySettings.showTakenOrders) {
      const relevantExecs = (executions ?? []).filter(e => {
        if (e.symbol !== symbol || e.timeMs <= 0) return false
        const isTP = isTPLinkId(e.orderLinkId)
        if (overlaySettings && isTP && !overlaySettings.showTakeProfit) return false
        if (dirFilter) {
          const lbl = parseOrderLabel(e.orderLinkId ?? '', e.side)
          if (lbl.includes('_LONG')) return dirFilter === 'long'
          if (lbl.includes('_SHORT')) return dirFilter === 'short'
          if (/^SL_L\(/.test(lbl)) return dirFilter === 'long' ? e.side === 'Sell' : e.side === 'Buy'
          return dirFilter === 'long' ? e.side === 'Buy' : e.side === 'Sell'
        }
        return true
      })

      // Only show executions whose cycle still has active orders on the exchange.
      // When a cycle finishes its orders are cancelled/removed, so old executions
      // disappear automatically. Executions with an unrecognised linkId (e.g. empty
      // orderLinkId from Bybit) are treated as stale and hidden.
      // Only current-cycle orders form the active set; all other cycles are excluded.
      const activeCycles = new Set<number>()
      for (const o of orders) {
        // When in strategy view, only count orders from THIS strategy.
        // Other strategies on the same symbol must not leak their cycle numbers here,
        // or their cycle numbers would keep old executions visible after cycle close.
        if (stratIdShort && !o.orderLinkId?.includes(stratIdShort)) continue
        const n = extractCycleNum(o.orderLinkId)
        if (n === null) continue
        if (stratIdShort && effectiveCycleNum != null && n !== effectiveCycleNum) continue
        activeCycles.add(n)
      }
      // ALS hedges have no whole-position TP sitting open on the exchange (only per-level
      // protective stops, placed reactively and often absent entirely — see
      // alsPlaceLevelStop/als_stop_cond_pct), so once every crossed threshold has filled
      // there can be zero open orders for a perfectly live cycle, unlike grid/matrix which
      // always keep their TP order open. The open-orders-only activeCycles above then stays
      // empty and the execution-fallback fill lines below never render. Same fix as the
      // execution-markers effect: strategyLevels is only ever non-empty for a cycle the
      // backend confirms hasn't ended, so treat that as an equally valid "cycle is live" signal.
      if (effectiveCycleNum != null && strategyLevels && strategyLevels.length > 0) {
        activeCycles.add(effectiveCycleNum)
      }

      // If a TP order is currently active (placed on exchange), hide TP executions to
      // avoid showing both the [B] placed-order line and a stale execution line simultaneously.
      // This handles the replace-TP race (old TP filled while new one was being placed)
      // and partial-fill cases where both the execution and the remaining order would show.
      const hasActiveTP = orders.some(o => o.symbol === symbol && isTPLinkId(o.orderLinkId))

      // For matrix slot fills: only show fills whose level_idx is currently 'filled'.
      // This prevents:
      //   - old fill lines from SL'd levels showing alongside new placed/pending re-entries
      //   - doubled volume (merged fills from original + re-entry of the same slot)
      // Rule: execution from level_idx N is shown iff strategy_levels has a row with
      //        level_idx=N and status='filled'.
      const filledLevelIdxs = new Set(
        (strategyLevels ?? [])
          .filter(l => l.status === 'filled')
          .map(l => l.level_idx)
      )

      // Group executions before drawing: matrix entry levels (L(N)) are merged by slot
      // so multiple re-entries of the same slot appear as one price line.
      type ExecAgg = { totalQty: number; totalValue: number; side: string; isTP: boolean; label: string }
      const execGroups = new Map<string, ExecAgg>()
      for (const e of relevantExecs) {
        if (isOtherStrategyLinkId(e.orderLinkId, stratIdShort)) continue
        const cycleNum = extractCycleNum(e.orderLinkId)
        if (cycleNum === null || !activeCycles.has(cycleNum)) continue
        if (stratIdShort && effectiveCycleNum != null && e.orderLinkId?.includes(stratIdShort) && cycleNum !== effectiveCycleNum) continue
        if (!e.price || e.price <= 0) continue
        const isTP = isTPLinkId(e.orderLinkId)
        if (isTP && hasActiveTP) continue
        // ALS: an entry fill line stays only while its level is still 'filled' (open position);
        // once the level's stop closed it (sl_closed) both the entry and the stop-fill lines are
        // stale, even though the cycle itself keeps running for the remaining thresholds.
        if (strategyLevels && strategyLevels.length > 0) {
          const als = alsExecLevel(e.orderLinkId)
          if (als && (als.closing || !filledLevelIdxs.has(als.levelIdx))) continue
        }
        const isBuy = e.side === 'Buy'
        const label = resolveLabel(parseOrderLabel(e.orderLinkId ?? '', e.side))
        const levelLabel = label || (isBuy ? 'Buy' : 'Sell')
        // Matrix slot entries (L(N) label): merge fills of the same slot into one line.
        const isMatrixSlot = /^L\(-?\d+\)$/.test(label)
        if (isMatrixSlot) {
          // When strategyLevels is loaded, matrix fill lines are rendered directly from
          // strategyLevels below — skip them here to avoid duplicates and cycle mismatches.
          if (strategyLevels && strategyLevels.length > 0) continue
          // Fallback when strategyLevels not yet loaded: filter by filledLevelIdxs.
          const linkMatch = (e.orderLinkId ?? '').match(/^(?:SIS_STR|STR)-[a-f0-9]+-\d+-(\d+)/)
          const execLevelIdx = linkMatch ? parseInt(linkMatch[1]) : null
          if (execLevelIdx === null || !filledLevelIdxs.has(execLevelIdx)) continue
        }
        const groupKey = isMatrixSlot ? `${label}|${e.side}` : (e.orderLinkId || e.execId)
        const qty = parseFloat(e.qty || '0')
        const existing = execGroups.get(groupKey)
        if (existing) {
          existing.totalQty += qty
          existing.totalValue += e.price * qty
        } else {
          execGroups.set(groupKey, { totalQty: qty, totalValue: e.price * qty, side: e.side, isTP, label: levelLabel })
        }
      }
      // Fills of different levels at the same price (e.g. ALS fires several market levels on
      // one tick) would draw identical overlapping lines and stack their labels, hiding all
      // but one — merge them into a single "L1+L2" line.
      const mergedFills = new Map<string, ExecAgg>()
      for (const [, g] of execGroups) {
        if (g.isTP) continue
        const px = g.totalQty > 0 ? g.totalValue / g.totalQty : 0
        if (px <= 0) continue
        const key = `${g.side}|${px.toFixed(8)}`
        const ex = mergedFills.get(key)
        if (ex) {
          ex.totalQty += g.totalQty
          ex.totalValue += g.totalValue
          ex.label = `${ex.label}+${g.label}`
        } else {
          mergedFills.set(key, { ...g })
        }
      }
      for (const [, g] of mergedFills) {
        const avgPrice = g.totalQty > 0 ? g.totalValue / g.totalQty : 0
        if (avgPrice <= 0) continue
        const isBuy = g.side === 'Buy'
        const color = isBuy ? '#059669' : '#dc2626'
        const pct = currentPrice > 0 ? ` ${pctFromPrice(avgPrice, currentPrice, isBuy)}` : ''
        const gText = `${g.label} ${g.totalValue.toFixed(0)}$${pct}`
        priceLineTitlesRef.current.push({ price: avgPrice, color, text: gText, filled: true })
        priceLines.current.push(series.createPriceLine({
          price: avgPrice,
          color,
          lineWidth: 1,
          lineStyle: 0,
          axisLabelVisible: false,
          title: '',
        }))
      }

      // Matrix fills: render directly from strategyLevels so stripes always reflect
      // the current cycle regardless of activeCycles / historicalExecs / reprice history.
      for (const l of (strategyLevels ?? [])) {
        if (l.status !== 'filled' || l.slot == null || !l.filled_price || l.filled_price <= 0) continue
        const isBuy = l.side === 'Buy'
        const color = isBuy ? '#059669' : '#dc2626'
        const pct = currentPrice > 0 ? ` ${pctFromPrice(l.filled_price, currentPrice, isBuy)}` : ''
        priceLineTitlesRef.current.push({
          price: l.filled_price,
          color,
          text: `L(${l.slot}) ${l.size_usdt.toFixed(0)}$${pct}`,
          filled: true,
        })
        priceLines.current.push(series.createPriceLine({
          price: l.filled_price,
          color,
          lineWidth: 1,
          lineStyle: 0,
          axisLabelVisible: false,
          title: '',
        }))
      }

      // Imported Grid fills have no SIS-format executions to draw their taken-order
      // lines from. Render their verified legacy levels directly while the backend
      // marks the paused cutover cycle as display-only.
      if (legacyImportedLevels && !(strategyLevels ?? []).some(l => l.slot != null)) {
        for (const l of (strategyLevels ?? [])) {
          if (l.status !== 'filled' || !l.filled_price || l.filled_price <= 0) continue
          const isBuy = l.side === 'Buy'
          const color = isBuy ? '#059669' : '#dc2626'
          const pct = currentPrice > 0 ? ` ${pctFromPrice(l.filled_price, currentPrice, isBuy)}` : ''
          priceLineTitlesRef.current.push({
            price: l.filled_price,
            color,
            text: `L${l.level_idx} ${l.size_usdt.toFixed(0)}$${pct}`,
            filled: true,
          })
          priceLines.current.push(series.createPriceLine({
            price: l.filled_price,
            color,
            lineWidth: 1,
            lineStyle: 0,
            axisLabelVisible: false,
            title: '',
          }))
        }
      }

      // L(0) ghost marker: once the entry level's own stop has fired, nothing renumbers
      // into slot 0 (it's the fixed reference matrixEntryPrice() measures every other slot
      // from — see the 2026-10-11 design discussion) — it just disappears from the fill
      // loop above (status moved to 'sl_closed', excluded by the 'filled' check). Rather
      // than losing the line entirely, show where it was: muted color, dotted (matching the
      // existing virtual/pending convention), size shown as the real current $0 — it no
      // longer holds any position — not its original size_usdt.
      for (const l of (strategyLevels ?? [])) {
        if (l.status !== 'sl_closed' || l.slot !== 0 || !l.filled_price || l.filled_price <= 0) continue
        const isBuy = l.side === 'Buy'
        const color = isBuy ? '#05966955' : '#dc262655'
        const pct = currentPrice > 0 ? ` ${pctFromPrice(l.filled_price, currentPrice, isBuy)}` : ''
        priceLineTitlesRef.current.push({
          price: l.filled_price,
          color,
          text: `L(0) 0$${pct}`,
          filled: true,
        })
        priceLines.current.push(series.createPriceLine({
          price: l.filled_price,
          color,
          lineWidth: 1,
          lineStyle: 3,
          axisLabelVisible: false,
          title: '',
        }))
      }
    }
  }, [positions, orders, executions, symbol, lastPrice, afterSetData, overlaySettings, effectiveDir, stratIdShort, currentCycleNum, strategyLevels, relativePreviewAccum, relativePreviewCounter, structureTrades, candleSymbol])

  // Price line title labels overlay — custom HTML, since v5 couples title with axisLabelVisible
  useEffect(() => {
    const container = priceLabelOverlayRef.current
    const series = seriesRef.current
    const chart = chartRef.current
    if (!container || !series || !chart) return
    container.innerHTML = ''
    const titles = priceLineTitlesRef.current
    if (titles.length === 0) return
    const scaleW = chart.priceScale('right').width()
    const rightOffset = (scaleW > 0 ? scaleW : 68) + 4
    const els: HTMLDivElement[] = []
    for (const t of titles) {
      const el = document.createElement('div')
      el.style.position = 'absolute'
      el.style.transform = 'translateY(-50%)'
      el.style.padding = '2px 7px'
      el.style.borderRadius = '4px'
      el.style.fontFamily = 'monospace'
      el.style.fontWeight = '600'
      el.style.whiteSpace = 'nowrap'
      el.style.pointerEvents = 'none'
      el.style.userSelect = 'none'
      if (t.isEntry) {
        el.style.left = `${t.leftOffset ?? 6}px`
        el.style.fontSize = '12px'
        el.style.backgroundColor = 'rgba(10, 10, 15, 1)'
        el.style.color = '#ffffff'
        el.style.border = `1px solid ${t.color}`
      } else if (t.filled) {
        el.style.right = `${rightOffset}px`
        el.style.fontSize = '11px'
        el.style.backgroundColor = t.color
        el.style.color = '#ffffff'
        el.style.border = 'none'
      } else {
        el.style.right = `${rightOffset}px`
        el.style.fontSize = '11px'
        el.style.backgroundColor = 'rgba(10, 10, 15, 0.55)'
        el.style.color = t.color
        el.style.border = `1px solid ${t.color}90`
      }
      el.textContent = t.text
      container.appendChild(el)
      els.push(el)
    }
    const update = () => {
      for (let i = 0; i < titles.length; i++) {
        const y = series.priceToCoordinate(titles[i].price)
        if (y === null) { els[i].style.display = 'none' } else { els[i].style.display = 'block'; els[i].style.top = `${y}px` }
      }
    }
    update()
    let rafId = requestAnimationFrame(function loop() { update(); rafId = requestAnimationFrame(loop) })
    return () => { cancelAnimationFrame(rafId); container.innerHTML = '' }
  }, [positions, orders, executions, symbol, lastPrice, afterSetData, overlaySettings, effectiveDir, stratIdShort, currentCycleNum, strategyLevels, relativePreviewAccum, relativePreviewCounter, structureTrades, candleSymbol])

  // Execution markers
  useEffect(() => {
    const plugin = markersPluginRef.current
    if (!plugin || !candles.length) return
    const markerSlotMap = new Map<number, number>(
      (strategyLevels ?? [])
        .filter(l => l.slot != null)
        .map(l => [l.level_idx, l.slot as number])
    )
    const resolveMarkerLabel = (lbl: string): string => {
      const m = lbl.match(/^L(\d+)$/)
      if (!m) return lbl
      const slot = markerSlotMap.get(parseInt(m[1]))
      return slot != null ? `L(${slot})` : lbl
    }
    // For matrix slot markers: only show fills whose level_idx is currently 'filled'.
    // Prevents old fills from SL'd/re-entered levels from doubling the displayed volume.
    const markerFilledIdxs = new Set(
      (strategyLevels ?? [])
        .filter(l => l.status === 'filled')
        .map(l => l.level_idx)
    )
    // MSL fills (per-level SL) have no cycle number embedded in the linkId.
    // Filter them by checking if their slot appears as sl_closed in the CURRENT cycle's
    // strategyLevels — if not, the fill belongs to an old cycle and must be hidden.
    const slClosedSlots = new Set(
      (strategyLevels ?? [])
        .filter(l => l.status === 'sl_closed' && l.slot != null)
        .map(l => l.slot as number)
    )
    const dirFilter = overlaySettings && !overlaySettings.bothDirections && effectiveDir ? effectiveDir : null
    const relevant = (executions ?? []).filter(e => {
      if (e.symbol !== symbol || e.timeMs <= 0) return false
      const lbl = parseOrderLabel(e.orderLinkId ?? '', e.side)
      const isSLLevelFill = /^SL_L\(/.test(lbl)
      // Per-level SL fills controlled by their own toggle; other fills by showTakenOrders
      if (isSLLevelFill) {
        if (overlaySettings && !overlaySettings.showSLMarkers) return false
      } else {
        if (overlaySettings && !overlaySettings.showTakenOrders) return false
      }
      const isTP = isTPLinkId(e.orderLinkId)
      if (overlaySettings && isTP && !overlaySettings.showTakeProfit) return false
      if (dirFilter) {
        if (lbl.includes('_LONG')) return dirFilter === 'long'
        if (lbl.includes('_SHORT')) return dirFilter === 'short'
        if (isSLLevelFill) return dirFilter === 'long' ? e.side === 'Sell' : e.side === 'Buy'
        return dirFilter === 'long' ? e.side === 'Buy' : e.side === 'Sell'
      }
      return true
    })
    if (!relevant.length) { plugin.setMarkers([]); return }

    // Only show markers for executions whose cycle still has active orders.
    // Manual executions (no cycle number) always show.
    // Build active cycles only from current-cycle orders; exclude all other cycles.
    const effectiveCycleNum = deriveEffectiveCycleNum(currentCycleNum, stratIdShort, orders)
    const activeCycles = new Set<number>()
    for (const o of orders) {
      // Only count THIS strategy's orders — other strategies on the same symbol must not
      // leak their cycle numbers and keep old execution markers visible after cycle close.
      if (stratIdShort && !o.orderLinkId?.includes(stratIdShort)) continue
      const n = extractCycleNum(o.orderLinkId)
      if (n === null) continue
      if (stratIdShort && effectiveCycleNum != null && n !== effectiveCycleNum) continue
      activeCycles.add(n)
    }
    // ALS hedges never sit on the order book waiting for their thresholds — alsPriceTick
    // reacts with a market order only once a threshold is actually crossed, so once every
    // crossed level has filled there can be zero open orders for a perfectly live cycle
    // (no pending L4+ the way grid/matrix always have). The open-orders-only activeCycles
    // above then stays empty and the line-1018-equivalent filter below drops every one of
    // this cycle's fill markers. strategyLevels is only ever non-empty for a cycle the
    // backend confirms hasn't ended (GetStrategyState's `!cycleEnded` guard), so treat that
    // as an equally valid "this cycle is live" signal.
    if (effectiveCycleNum != null && strategyLevels && strategyLevels.length > 0) {
      activeCycles.add(effectiveCycleNum)
    }

    // Strategy closed: no active position and no open orders → cycle finished, clear all markers.
    if (stratIdShort && activeCycles.size === 0 && !positions.some(p => p.symbol === symbol)) {
      plugin.setMarkers([])
      return
    }

    const hasActiveTP = orders.some(o => o.symbol === symbol && isTPLinkId(o.orderLinkId))

    // Group executions by orderLinkId to merge partial fills, or by slot label for matrix
    // re-entries so multiple fills of the same slot appear as one candle marker.
    type M = { time: number; position: string; shape: string; color: string; size: number; text: string }
    type ExecGroup = { execs: typeof relevant; candleTime: number; label: string }
    const groupMap = new Map<string, ExecGroup>()
    for (const e of relevant) {
      const execSec = Math.floor(e.timeMs / 1000)
      let lo = 0, hi = candles.length - 1, candleTime = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if ((candles[mid].time as number) <= execSec) { candleTime = candles[mid].time as number; lo = mid + 1 }
        else hi = mid - 1
      }
      if (candleTime === -1) continue

      if (isOtherStrategyLinkId(e.orderLinkId, stratIdShort)) continue
      const cycleNum = extractCycleNum(e.orderLinkId)
      // Per-level SL orders (MSL linkId) have no embedded cycle number but ARE tracked orders.
      const isMSLLinkId = (e.orderLinkId ?? '').includes('-msl-')
      // In strategy view, skip executions with no cycle number (untracked / manual orders),
      // but allow MSL fills through — they belong to the strategy even without a cycle num.
      if (cycleNum === null && stratIdShort && !isMSLLinkId) continue
      if (cycleNum !== null && !activeCycles.has(cycleNum)) continue
      if (stratIdShort && effectiveCycleNum != null && e.orderLinkId?.includes(stratIdShort) && cycleNum !== null && cycleNum !== effectiveCycleNum) continue
      // MSL fills: only show if the slot is sl_closed in the current cycle's levels.
      // Without this guard, SL markers from old cycles leak through (they have no cycle num).
      if (isMSLLinkId && strategyLevels && strategyLevels.length > 0) {
        const mslParts = (e.orderLinkId ?? '').split('-')
        const rawSlot = mslParts.length > 3 ? mslParts[3] : null
        if (rawSlot !== null) {
          const mslSlot = rawSlot.startsWith('n') ? -parseInt(rawSlot.slice(1)) : parseInt(rawSlot)
          if (!isNaN(mslSlot) && !slClosedSlots.has(mslSlot)) continue
        }
      }
      if (isTPLinkId(e.orderLinkId) && hasActiveTP) continue

      const resolvedLabel = resolveMarkerLabel(parseOrderLabel(e.orderLinkId ?? '', e.side))
      const isMatrixSlot = /^L\(-?\d+\)$/.test(resolvedLabel)
      const isSLLevel = /^SL_L\(/.test(resolvedLabel)
      // For matrix slot markers: only include fills from currently-filled levels.
      // SL_L fills are historical (sl_closed) — they bypass this filter intentionally.
      if (isMatrixSlot && !isSLLevel) {
        const linkMatch = (e.orderLinkId ?? '').match(/^(?:SIS_STR|STR)-[a-f0-9]+-\d+-(\d+)/)
        const execLevelIdx = linkMatch ? parseInt(linkMatch[1]) : null
        if (execLevelIdx === null || !markerFilledIdxs.has(execLevelIdx)) continue
      }
      // Matrix slot entries: merge all fills of the same slot into one marker.
      // SL_L fills: group by orderLinkId so each SL event (seq) is its own marker —
      // same slot can be SL'd multiple times across re-entries and must not be summed.
      const key = isMatrixSlot ? `${resolvedLabel}|${e.side}` : (e.orderLinkId || e.execId)
      if (!groupMap.has(key)) {
        groupMap.set(key, { execs: [], candleTime, label: resolvedLabel })
      }
      const g = groupMap.get(key)!
      g.execs.push(e)
      if (candleTime > g.candleTime) g.candleTime = candleTime
    }

    const markers: M[] = []
    for (const [, g] of groupMap) {
      const first = g.execs[0]
      const isTP = isTPLinkId(first.orderLinkId)
      const isSLLevel = /^SL_L\(/.test(g.label)
      const isBuy = first.side === 'Buy'
      // Yellow for per-level SL fills, blue for TP, green/red for regular fills.
      const color = isSLLevel ? '#facc15' : isTP ? '#5b8cff' : isBuy ? '#00DC82' : '#ef4444'
      const totalUsdt = g.execs.reduce((sum, e) => sum + e.price * parseFloat(e.qty || '0'), 0)
      // Strip _LONG / _SHORT suffix (direction is already visible from arrow/color).
      // For SL_L(N), format as "SL L(N) 20$" (replace underscore with space).
      // TP label: "TP_SHORT L(2)" → "TP L(2)" (strip direction, keep slot).
      // SL label: "SL_L(2)" → "SL L(2)".
      // Other: strip _LONG/_SHORT suffix.
      let levelLabel: string
      if (isTP) {
        // "TP_SHORT L(2)" → keep "TP L(2)", strip direction part
        levelLabel = g.label.replace(/^TP_(LONG|SHORT)/, 'TP')
      } else if (isSLLevel) {
        levelLabel = g.label.replace('_', ' ')
      } else {
        levelLabel = g.label.replace(/_(LONG|SHORT)$/, '')
      }
      const markerText = levelLabel ? `${levelLabel} ${totalUsdt.toFixed(0)}$` : `${totalUsdt.toFixed(0)}$`
      markers.push({
        time: g.candleTime,
        position: isBuy ? 'belowBar' : 'aboveBar',
        shape: isBuy ? 'arrowUp' : 'arrowDown',
        color,
        size: 1,
        text: markerText,
      })
    }
    plugin.setMarkers(markers.sort((a: M, b: M) => a.time - b.time))
  }, [executions, candles, symbol, overlaySettings, effectiveDir, orders, positions, stratIdShort, currentCycleNum, strategyLevels])

  // Position overlays (Bybit-style rectangles with P&L)
  useEffect(() => {
    const container = overlayRef.current
    const series = seriesRef.current
    if (!container || !series) return

    container.innerHTML = ''

    const dirFilter = overlaySettings && !overlaySettings.bothDirections && effectiveDir ? effectiveDir : null
    const filtered = positions.filter(p => {
      if (p.symbol !== symbol) return false
      if (overlaySettings && !overlaySettings.showPositions) return false
      if (dirFilter) return dirFilter === 'long' ? p.side === 'Buy' : p.side === 'Sell'
      return true
    })

    if (filtered.length === 0) return

    // Determine current cycle to know if a position consists of a single fill.
    let currentCycle: number | null = null
    for (const o of orders) {
      const n = extractCycleNum(o.orderLinkId)
      if (n !== null && (currentCycle === null || n > currentCycle)) currentCycle = n
    }
    const execCountBySide: Record<string, number> = {}
    if (currentCycle !== null) {
      for (const e of (executions ?? [])) {
        if (e.symbol !== symbol) continue
        const cycleNum = extractCycleNum(e.orderLinkId)
        if (cycleNum === currentCycle) {
          execCountBySide[e.side] = (execCountBySide[e.side] || 0) + 1
        }
      }
    }

    const els: HTMLDivElement[] = []
    const pnlSpans: HTMLSpanElement[] = []
    const pctSpans: HTMLSpanElement[] = []

    for (const pos of filtered) {
      const el = document.createElement('div')
      const isLong = pos.side === 'Buy'
      const dirColor = isLong ? '#00DC82' : '#ef4444'
      el.className = 'absolute flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono font-bold pointer-events-auto'
      el.style.backgroundColor = 'rgba(10, 10, 15, 0.92)'
      el.style.color = '#e5e7eb'
      el.style.border = `1px solid ${dirColor}`
      el.style.transition = 'top 0.05s linear'
      el.style.zIndex = '11'
      el.style.whiteSpace = 'nowrap'
      el.style.boxShadow = `0 2px 8px ${dirColor}25`
      el.style.left = '10%'
      el.style.transform = 'translateY(-50%)'

      const pnlSpan = document.createElement('span')
      const pctSpan = document.createElement('span')
      pctSpan.style.opacity = '0.75'
      const sepSpan = document.createElement('span')
      sepSpan.style.opacity = '0.4'
      sepSpan.textContent = '|'
      const sizeSpan = document.createElement('span')
      sizeSpan.style.opacity = '0.75'
      sizeSpan.textContent = `${pos.sizeUsdt.toFixed(0)}$`
      el.appendChild(pnlSpan)
      el.appendChild(pctSpan)
      el.appendChild(sepSpan)
      el.appendChild(sizeSpan)
      container.appendChild(el)
      els.push(el)
      pnlSpans.push(pnlSpan)
      pctSpans.push(pctSpan)
    }

    const update = () => {
      for (let i = 0; i < filtered.length; i++) {
        const pos = filtered[i]
        const price = parseFloat(pos.entryPrice)
        if (isNaN(price)) {
          els[i].style.display = 'none'
          continue
        }
        const y = series.priceToCoordinate(price)
        if (y === null) {
          els[i].style.display = 'none'
        } else {
          els[i].style.display = 'flex'
          els[i].style.top = `${y}px`
        }

        const entry = parseFloat(pos.entryPrice)
        const size = parseFloat(pos.size)
        const livePrice = tickerRef.current?.get(pos.symbol)
        const mark = livePrice ?? parseFloat(pos.markPrice)
        const pnl = livePrice != null
          ? (pos.side === 'Buy' ? (mark - entry) : (entry - mark)) * size
          : parseFloat(pos.unrealisedPnl)
        const pnlPct = entry > 0 && size > 0 ? (pnl / (size * entry)) * 100 : parseFloat(pos.unrealisedPnlPct)
        pnlSpans[i].style.color = pnl >= 0 ? '#00DC82' : '#ef4444'
        pnlSpans[i].textContent = `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}$`
        pctSpans[i].textContent = `(${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%)`
      }
    }

    update()

    let rafId = requestAnimationFrame(function loop() {
      update()
      rafId = requestAnimationFrame(loop)
    })

    return () => {
      cancelAnimationFrame(rafId)
      container.innerHTML = ''
    }
  }, [positions, orders, executions, symbol, overlaySettings, effectiveDir])

  // SafeZone overlay — semi-transparent rectangle + upper-left corner label
  useEffect(() => {
    const container = safeZoneOverlayRef.current
    const series = seriesRef.current
    if (!container) return
    container.innerHTML = ''
    const visible = overlaySettings?.showSafeZone !== false
    if (!safeZone || !series || !visible) return

    // Zone rectangle
    const rectEl = document.createElement('div')
    rectEl.style.position = 'absolute'
    rectEl.style.left = '0'
    rectEl.style.right = '0'
    rectEl.style.background = 'rgba(251, 191, 36, 0.07)'
    rectEl.style.borderTop = '1px dashed rgba(251, 191, 36, 0.45)'
    rectEl.style.borderBottom = '1px dashed rgba(251, 191, 36, 0.45)'
    rectEl.style.pointerEvents = 'none'
    container.appendChild(rectEl)

    // Label in the upper-right corner of the zone rectangle itself
    const labelEl = document.createElement('div')
    labelEl.style.position = 'absolute'
    labelEl.style.top = '4px'
    labelEl.style.left = '8px'
    labelEl.style.color = 'rgba(251, 191, 36, 0.85)'
    labelEl.style.fontSize = '13px'
    labelEl.style.fontWeight = '600'
    labelEl.style.letterSpacing = '0.05em'
    labelEl.style.pointerEvents = 'none'
    labelEl.style.textShadow = '0 1px 4px rgba(0,0,0,0.6)'
    labelEl.textContent = '⚠ SafeZone'
    rectEl.appendChild(labelEl)

    const update = () => {
      const yTop = series.priceToCoordinate(safeZone.high)
      const yBot = series.priceToCoordinate(safeZone.low)
      if (yTop === null || yBot === null) { rectEl.style.display = 'none'; return }
      const top = Math.min(yTop, yBot)
      const height = Math.abs(yBot - yTop)
      rectEl.style.display = 'block'
      rectEl.style.top = `${top}px`
      rectEl.style.height = `${Math.max(height, 4)}px`
    }

    update()
    let rafId = requestAnimationFrame(function loop() { update(); rafId = requestAnimationFrame(loop) })
    return () => { cancelAnimationFrame(rafId); container.innerHTML = '' }
  }, [safeZone, afterSetData, overlaySettings])

  return (
    <div className="relative w-full h-full">
      <style>{`@media (max-width: 767px) { .sis-chart-touch, .sis-chart-touch * { touch-action: none !important } }`}</style>
      <div ref={containerRef} className="absolute inset-0 sis-chart-touch" style={{ zIndex: 1 }} />
      <div ref={safeZoneOverlayRef} className="absolute inset-0 overflow-hidden pointer-events-none" style={{ zIndex: 8 }} />
      <div ref={priceLabelOverlayRef} className="absolute inset-0 overflow-hidden pointer-events-none" style={{ zIndex: 9 }} />
      <div ref={overlayRef} className="absolute inset-0 overflow-hidden pointer-events-none" style={{ zIndex: 10 }} />
      {/* Phones: a gesture that starts on the price axis scrolls the page instead of rescaling
          the chart; the chart itself (left of the axis) keeps pan/zoom. */}
      {priceAxisW > 0 && window.matchMedia('(max-width: 767px)').matches && (
        <div
          className="absolute"
          style={{ top: 0, right: 0, bottom: 28, width: priceAxisW, zIndex: 12, touchAction: 'pan-y' }}
        />
      )}
      {timeBadge && (
        <div
          className="absolute pointer-events-none"
          style={{ bottom: 2, left: timeBadge.x, transform: 'translateX(-50%)', zIndex: 20 }}
        >
          <div
            className="px-2 py-[3px] rounded text-[11px] font-mono font-semibold text-white whitespace-nowrap"
            style={{ background: 'rgba(15,20,35,0.96)', border: '1px solid rgba(91,140,255,0.45)', boxShadow: '0 2px 8px rgba(0,0,0,0.5)' }}
          >
            {timeBadge.label}
          </div>
        </div>
      )}
    </div>
  )
}
