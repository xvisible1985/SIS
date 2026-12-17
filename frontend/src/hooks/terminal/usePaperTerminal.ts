import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiClient } from '../../api/client'
import type { ClosedPnlItem, PlaceOrderParams } from '../../api/trader'
import type { ActiveOrder, ChartExecution, Position, TraderExecution } from '../../types'
import type { Candle } from './useCandles'

type PaperPosition = Position & { source?: string }
type PaperEvent = { id: number; created_at: string; message: string; symbol?: string; category?: string }
interface PaperFill {
  id: string
  symbol: string
  side: 'Buy' | 'Sell'
  executed_at: string
  quantity: number
  price: number
  fee: number
  realized_pnl: number
  net_pnl?: number | null
}
interface Snapshot {
  exchange: string
  deposit: number
  realized: number
  positions: { symbol: string; position_idx: number; quantity: number; entry_price: number; source?: string }[]
  orders: {
    id: string
    status: string
    request: { symbol: string; side: 'Buy' | 'Sell'; orderType: string; qty: string; price?: string; triggerPrice?: string }
  }[]
  fills: PaperFill[]
}

const frames: Record<string, string> = { '1': '1m', '5': '5m', '15': '15m', '60': '1h', '240': '4h', D: '1d' }

export function usePaperTerminal(accountId: string, symbol: string, frame: string, showLog: boolean, requireQuote: boolean) {
  const path = accountId ? `/paper-accounts/${encodeURIComponent(accountId)}` : ''
  const [snapshot, setSnapshot] = useState<{ path: string; data: Snapshot }>()
  const [events, setEvents] = useState<{ path: string; data: PaperEvent[] }>()
  const [error, setError] = useState<{ path: string; message: string }>()
  const [page, setPage] = useState<{ key: string; candles: Candle[] }>()
  const [markBook, setMarkBook] = useState<{ key: string; candles: Candle[] }>()
  const timeframe = frames[frame] ?? '15m'
  const chartKey = `${path}:${symbol}:${frame}`
  const data = snapshot?.path === path ? snapshot.data : undefined
  const visibleEvents = events?.path === path ? events.data : []
  const candles = page?.key === chartKey ? page.candles : []
  const latest = candles[candles.length - 1]
  const previous = candles[candles.length - 2]
  const quoteKey = path + ':' + symbol
  const needsQuote = requireQuote || (data?.positions.some(position => position.symbol === symbol) ?? false)
  const separateQuote = needsQuote && frame !== '1'
  const minuteCandles = frame === '1' ? candles : markBook?.key === quoteKey ? markBook.candles : []
  const now = Math.floor(Date.now() / 1000)
  const markPrice = minuteCandles.slice(-3).reverse().find(candle =>
    candle.time >= now - 180 && candle.time <= now - 60 && candle.close > 0,
  )?.close

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!path) return
    try {
      const { data: response } = await apiClient.get<Snapshot>(path + '/trading', { signal })
      if (!signal?.aborted) {
        setSnapshot({ path, data: response })
        setError(current => current?.path === path ? undefined : current)
      }
    } catch {
      if (!signal?.aborted) setError({ path, message: 'Не удалось загрузить данные аккаунта' })
    }
  }, [path])

  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    void refresh(controller.signal)
    const timer = window.setInterval(() => void refresh(controller.signal), 5000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [path, refresh])

  useEffect(() => {
    if (!path || !showLog) return
    const controller = new AbortController()
    const load = () => apiClient.get<PaperEvent[]>(path + '/events', { signal: controller.signal })
      .then(({ data: response }) => { if (!controller.signal.aborted) setEvents({ path, data: response }) })
      .catch(() => {})
    void load()
    const timer = window.setInterval(load, 10_000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [path, showLog])

  useEffect(() => {
    if (!path || !/^[A-Z0-9]{2,24}USDT$/.test(symbol)) return
    const controller = new AbortController()
    const load = () => apiClient.get<Candle[]>(path + '/candles', {
      params: { symbol, tf: timeframe }, signal: controller.signal,
    }).then(({ data: response }) => {
      if (controller.signal.aborted || !response.length) return
      setPage(current => ({
        key: chartKey,
        candles: current?.key === chartKey
          ? [...current.candles.filter(candle => candle.time < response[0].time), ...response]
          : response,
      }))
    }).catch(() => {})
    void load()
    const timer = window.setInterval(load, 60_000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [path, symbol, timeframe, chartKey])

  useEffect(() => {
    if (!path || !separateQuote || !/^[A-Z0-9]{2,24}USDT$/.test(symbol)) return
    const controller = new AbortController()
    const load = () => apiClient.get<Candle[]>(path + '/candles', {
      params: { symbol, tf: '1m' }, signal: controller.signal,
    }).then(({ data: response }) => {
      if (!controller.signal.aborted) setMarkBook({ key: quoteKey, candles: response.slice(-3) })
    }).catch(() => {})
    void load()
    const timer = window.setInterval(load, 60_000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [path, symbol, quoteKey, separateQuote])

  const loadMore = useCallback(async (before: number) => {
    if (!path) return
    try {
      const { data: response } = await apiClient.get<Candle[]>(path + '/candles', { params: { symbol, tf: timeframe, before } })
      setPage(current => current?.key === chartKey && current.candles.length ? {
        key: chartKey, candles: [...response.filter(candle => candle.time < current.candles[0].time), ...current.candles],
      } : current)
    } catch { /* Keep current chart history. */ }
  }, [path, symbol, timeframe, chartKey])

  const place = useCallback(async (params: PlaceOrderParams) => {
    try {
      const { data: result } = await apiClient.post<{ id: string; status: string }>(path + '/orders', {
        symbol: params.symbol, side: params.side, category: params.category, orderType: params.order_type,
        qty: params.qty, price: params.price, triggerPrice: params.trigger_price,
        triggerDirection: params.trigger_direction, positionIdx: params.position_idx, reduceOnly: params.reduce_only,
        orderLinkId: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      })
      await refresh()
      return { ok: result.status !== 'Rejected', order_id: result.id, message: result.status === 'Rejected' ? 'Ордер отклонён симулятором' : undefined }
    } catch {
      return { ok: false, message: 'Не удалось разместить ордер' }
    }
  }, [path, refresh])

  const cancel = useCallback(async ({ order_id }: { order_id: string }) => {
    try {
      await apiClient.delete(path + '/orders/' + encodeURIComponent(order_id))
      await refresh()
      return { ok: true }
    } catch {
      setError({ path, message: 'Не удалось отменить ордер' })
      return { ok: false }
    }
  }, [path, refresh])

  const positions = useMemo<PaperPosition[]>(() => (data?.positions ?? []).map(position => {
    const quote = position.symbol === symbol ? markPrice : undefined
    const mark = quote ?? position.entry_price
    const size = Math.abs(position.quantity)
    const pnl = (mark - position.entry_price) * position.quantity
    return {
      symbol: position.symbol, side: position.quantity > 0 ? 'Buy' : 'Sell',
      size: String(size), sizeUsdt: size * mark, entryPrice: String(position.entry_price), markPrice: String(mark),
      liqPrice: '', unrealisedPnl: quote == null ? '' : String(pnl),
      unrealisedPnlPct: quote == null ? '' : String(100 * pnl / (position.entry_price * size)),
      positionIdx: position.position_idx, category: 'linear', leverage: '1', source: position.source,
    }
  }), [data, symbol, markPrice])

  const orders = useMemo<ActiveOrder[]>(() => (data?.orders ?? []).filter(o => o.status === 'New' || o.status === 'Untriggered').map(o => ({
    orderId: o.id, orderLinkId: '', symbol: o.request.symbol, side: o.request.side,
    orderType: o.request.orderType, qty: o.request.qty, price: o.request.price ?? '',
    triggerPrice: o.request.triggerPrice ?? '', cumExecQty: '0', orderStatus: o.status,
    category: 'linear', orderFilter: o.request.triggerPrice ? 'StopOrder' : 'Order',
  })), [data])

  const { executions, fills, closed } = useMemo(() => {
    const executions: ChartExecution[] = []
    const fills: TraderExecution[] = []
    const closed: ClosedPnlItem[] = []
    for (const f of data?.fills ?? []) {
      const value = String(f.price * f.quantity)
      const timeMs = Date.parse(f.executed_at)
      executions.push({ execId: f.id, symbol: f.symbol, side: f.side, price: f.price, qty: String(f.quantity), timeMs })
      fills.push({
        id: f.id, exec_id: f.id, order_id: null, order_link_id: null, symbol: f.symbol,
        category: 'linear', side: f.side, exec_type: 'Trade', qty: String(f.quantity), price: String(f.price),
        exec_value: value, exec_fee: String(f.fee), fee_rate: null, is_maker: null, exec_time: f.executed_at,
      })
      if (f.net_pnl != null || f.realized_pnl !== 0) {
        closed.push({
          symbol: f.symbol, side: f.side, qty: String(f.quantity), avgEntryPrice: '', avgExitPrice: String(f.price),
          cumEntryValue: '', cumExitValue: value, closedPnl: String(f.net_pnl ?? f.realized_pnl - f.fee),
          leverage: '', createdTime: String(timeMs), updatedTime: String(timeMs), category: 'linear', fee: String(f.fee),
        })
      }
    }
    return { executions, fills, closed }
  }, [data])

  const closePosition = useCallback(async (position: Position) => {
    const result = await place({
      account_id: accountId, symbol: position.symbol, category: position.category,
      side: position.side === 'Buy' ? 'Sell' : 'Buy', order_type: 'Market', qty: position.size,
      reduce_only: true, position_idx: position.positionIdx,
    })
    if (!result.ok) setError({ path, message: result.message ?? 'Не удалось закрыть позицию' })
  }, [accountId, path, place])

  return {
    exchange: data?.exchange ?? 'bybit', loading: path !== '' && !data && error?.path !== path,
    error: error?.path === path ? error.message : undefined, markPrice, data, log: visibleEvents.map(event => ({
      time: new Date(event.created_at).toLocaleTimeString('ru-RU'), message: event.message, error: false,
    })), events: visibleEvents, orders, positions, executions, fills, closed, refresh, place, cancel, closePosition,
    chart: { candles, candleSymbol: latest ? `${symbol}:${frame}` : null, lastPrice: latest ? String(latest.close) : null,
      priceChange: latest && previous?.close ? 100 * (latest.close / previous.close - 1) : 0, turnover24h: null, loadMore },
  }
}
