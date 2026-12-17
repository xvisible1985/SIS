import { describe, expect, it } from 'vitest'
import { terminalCandleFeed, readTerminalCandleUpdate } from '../hooks/terminal/useCandles'

describe('terminal chart candle source', () => {
  it('uses Binance for REST history, pagination and the live futures stream', () => {
    const source = terminalCandleFeed('binance', 'BTCUSDT', '240')
    const page = new URL(source.history(123456000))
    expect(page.hostname).toBe('fapi.binance.com')
    expect(page.searchParams.get('interval')).toBe('4h')
    expect(page.searchParams.get('endTime')).toBe('123455999')
    expect(source.socket).toBe('wss://fstream.binance.com/market/stream?streams=btcusdt@kline_4h')
    expect(readTerminalCandleUpdate('binance', { data: { e: 'kline', k: { t: 120000, o: '3', h: '5', l: '2', c: '4' } } }))
      .toEqual({ time: 120, open: 3, high: 5, low: 2, close: 4 })
  })

  it('preserves the Bybit feed and maps the daily interval for Binance', () => {
    expect(new URL(terminalCandleFeed('bybit', 'BTCUSDT', 'D').history()).searchParams.get('interval')).toBe('D')
    expect(new URL(terminalCandleFeed('binance', 'BTCUSDT', 'D').history()).searchParams.get('interval')).toBe('1d')
    expect(readTerminalCandleUpdate('bybit', { topic: 'kline.1.BTCUSDT', data: [{ start: 60000, open: '1', high: '2', low: '1', close: '2' }] }))
      .toEqual({ time: 60, open: 1, high: 2, low: 1, close: 2 })
  })
})
