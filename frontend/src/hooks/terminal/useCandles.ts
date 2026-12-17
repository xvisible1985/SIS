import { useEffect, useRef, useState, useCallback, useMemo } from 'react'

export interface Candle {
  time: number
  open: number
  high: number
  low: number
  close: number
}

type ChartExchange = 'bybit' | 'binance'
const cache = new Map<string, { candles: Candle[]; ts: number }>()
const CACHE_TTL = 60_000
const PAGE_SIZE = 200
const binanceIntervals: Record<string, string> = {
  '1': '1m', '5': '5m', '15': '15m', '30': '30m', '60': '1h',
  '120': '2h', '240': '4h', '360': '6h', '720': '12h', D: '1d', W: '1w', M: '1M',
}

export function terminalCandleFeed(exchange: ChartExchange, symbol: string, timeframe: string) {
  const binance = exchange === 'binance'
  const interval = binance ? (binanceIntervals[timeframe] ?? timeframe) : timeframe
  const rest = binance ? 'https://fapi.binance.com/fapi/v1' : 'https://api.bybit.com/v5/market'
  const history = (beforeMs?: number) => {
    const params = new URLSearchParams({ symbol, interval, limit: String(PAGE_SIZE) })
    if (!binance) params.set('category', 'linear')
    if (beforeMs !== undefined) params.set(binance ? 'endTime' : 'end', String(beforeMs - 1))
    return `${rest}/${binance ? 'klines' : 'kline'}?${params}`
  }
  const tickerParams = new URLSearchParams({ symbol })
  if (!binance) tickerParams.set('category', 'linear')
  return {
    history,
    ticker: `${rest}/${binance ? 'ticker/24hr' : 'tickers'}?${tickerParams}`,
    socket: binance
      ? `wss://fstream.binance.com/market/stream?streams=${symbol.toLowerCase()}@kline_${interval}`
      : 'wss://stream.bybit.com/v5/public/linear',
    subscription: binance ? null : { op: 'subscribe', args: [`kline.${interval}.${symbol}`] },
  }
}

function toCandle(time: unknown, open: unknown, high: unknown, low: unknown, close: unknown): Candle | null {
  const values = [time, open, high, low, close].map(Number)
  if (values.some(value => !Number.isFinite(value) || value <= 0)) return null
  return { time: Math.floor(values[0] / 1000), open: values[1], high: values[2], low: values[3], close: values[4] }
}

type KlinePayload = {
  topic?: string
  e?: string
  k?: { t?: number; o?: string; h?: string; l?: string; c?: string }
}

export function readTerminalCandleUpdate(exchange: ChartExchange, raw: unknown): Candle | null {
  if (exchange === 'binance') {
    const message = raw as KlinePayload & { data?: KlinePayload }
    const payload = message.data ?? message
    const bar = payload.k
    if (payload.e !== 'kline' || !bar) return null
    return toCandle(bar.t, bar.o, bar.h, bar.l, bar.c)
  }
  const message = raw as { topic?: string; data?: { start: number; open: string; high: string; low: string; close: string }[] }
  const bar = message.data?.[0]
  if (!message.topic?.startsWith('kline.') || !bar) return null
  return toCandle(bar.start, bar.open, bar.high, bar.low, bar.close)
}

async function fetchCandles(url: string, exchange: ChartExchange, signal: AbortSignal) {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`Candles request failed: ${response.status}`)
  const body = await response.json()
  const rows = exchange === 'binance' ? body : body.result?.list
  if (!Array.isArray(rows)) throw new Error('Invalid candles response')
  const candles: Candle[] = []
  for (const row of rows) {
    if (!Array.isArray(row)) continue
    const candle = toCandle(row[0], row[1], row[2], row[3], row[4])
    if (candle) candles.push(candle)
  }
  return candles.sort((a, b) => a.time - b.time)
}

function mergeCandles(older: Candle[], newer: Candle[]) {
  const byTime = new Map(older.map(bar => [bar.time, bar]))
  for (const bar of newer) byTime.set(bar.time, bar)
  return [...byTime.values()].sort((a, b) => a.time - b.time)
}

interface ChartSnapshot {
  key: string
  candles: Candle[]
  turnover24h: string | null
}

interface CandleSession {
  key: string
  signal: AbortSignal
  loadingMore: boolean
  noMore: boolean
}

export function useCandles(symbol: string, timeframe: string, exchange: ChartExchange | null) {
  const key = exchange ? `${exchange}:${symbol}:${timeframe}` : ''
  const feed = useMemo(() => exchange && terminalCandleFeed(exchange, symbol, timeframe), [exchange, symbol, timeframe])
  const [snapshot, setSnapshot] = useState<ChartSnapshot>({ key: '', candles: [], turnover24h: null })
  const sessionRef = useRef<CandleSession | null>(null)

  useEffect(() => {
    if (!exchange || !feed) return
    const abort = new AbortController()
    const session = { key, signal: abort.signal, loadingMore: false, noMore: false }
    sessionRef.current = session
    const cached = cache.get(key)
    setSnapshot({ key, candles: cached && Date.now() - cached.ts < CACHE_TTL ? cached.candles : [], turnover24h: null })
    if (!cached || Date.now() - cached.ts >= CACHE_TTL) {
      void fetchCandles(feed.history(), exchange, session.signal).then(bars => {
        if (session.signal.aborted) return
        cache.set(key, { candles: bars, ts: Date.now() })
        setSnapshot(current => current.key === key ? { ...current, candles: mergeCandles(bars, current.candles) } : current)
      }).catch(() => {})
    }
    void fetch(feed.ticker, { signal: session.signal }).then(response => response.ok ? response.json() : null).then(body => {
      if (!body || session.signal.aborted) return
      const turnover24h = exchange === 'binance' ? body.quoteVolume : body.result?.list?.[0]?.turnover24h
      if (turnover24h != null) {
        setSnapshot(current => current.key === key ? { ...current, turnover24h: String(turnover24h) } : current)
      }
    }).catch(() => {})

    let socket: WebSocket
    let retry: ReturnType<typeof setTimeout> | undefined
    const connect = () => {
      socket = new WebSocket(feed.socket)
      socket.onopen = () => {
        if (feed.subscription) socket.send(JSON.stringify(feed.subscription))
      }
      socket.onmessage = event => {
        if (session.signal.aborted) return
        try {
          const candle = readTerminalCandleUpdate(exchange, JSON.parse(event.data))
          if (candle) {
            setSnapshot(current => {
              if (current.key !== key) return current
              const tail = current.candles[current.candles.length - 1]
              const bars = !tail || candle.time > tail.time
                ? [...current.candles, candle]
                : candle.time === tail.time
                  ? [...current.candles.slice(0, -1), candle]
                  : mergeCandles(current.candles, [candle])
              return { ...current, candles: bars }
            })
          }
        } catch { /* ignore malformed exchange messages */ }
      }
      socket.onclose = () => {
        if (!session.signal.aborted) retry = setTimeout(connect, 3000)
      }
      socket.onerror = () => socket.close()
    }
    connect()
    return () => {
      abort.abort()
      if (retry !== undefined) clearTimeout(retry)
      socket.close()
    }
  }, [exchange, feed, key])

  const loadMore = useCallback(async (before: number) => {
    const session = sessionRef.current
    if (!exchange || !feed || !session || session.key !== key || session.signal.aborted || session.loadingMore || session.noMore) return
    session.loadingMore = true
    try {
      const candles = await fetchCandles(feed.history(before * 1000), exchange, session.signal)
      if (session.signal.aborted) return
      session.noMore = candles.length < PAGE_SIZE
      setSnapshot(current => current.key === key ? { ...current, candles: mergeCandles(candles, current.candles) } : current)
    } catch { /* retry on the next scroll */ } finally {
      session.loadingMore = false
    }
  }, [exchange, feed, key])

  const candles = snapshot.key === key && exchange ? snapshot.candles : []
  const last = candles[candles.length - 1]
  const prev = candles[candles.length - 2]
  return {
    candles,
    candleSymbol: last ? `${symbol}:${timeframe}` : null,
    lastPrice: last ? String(last.close) : null,
    priceChange: last && prev ? ((last.close - prev.close) / prev.close) * 100 : 0,
    turnover24h: snapshot.key === key && exchange ? snapshot.turnover24h : null,
    loadMore,
  }
}
