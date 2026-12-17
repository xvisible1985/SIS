import { render, screen } from '@testing-library/react'
import { vi } from 'vitest'
import { Chart, selectStructureChartTrades } from '../components/terminal/Chart'
import type { ActiveOrder, Position, Strategy } from '../types'

const { lines } = vi.hoisted(() => ({ lines: new Set<{ price: number }>() }))
vi.mock('lightweight-charts', () => {
  const make = (): any => new Proxy(function () {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined
      if (key === Symbol.toPrimitive) return () => 0
      if (key === 'priceToCoordinate') return () => 100
      if (key === 'createPriceLine') return (options: { price: number }) => { lines.add(options); return options }
      if (key === 'removePriceLine') return (options: { price: number }) => lines.delete(options)
      return make()
    },
    apply: () => make(),
  })
  return { createChart: () => make(), createSeriesMarkers: () => make(), CandlestickSeries: {}, ColorType: { Solid: 'solid' } }
})

const trade = {
  id: 'structure:SIS-SB-entry', account_id: 'primary', symbol: 'ATUSDT', direction: 'short',
  status: 'active', strategy_type: 'structure',
  structure: { fill_price: 99, fill_qty: 1.5, stop_price: 111, take_profit_price: 83 },
} as Strategy
const pos: Position = {
  symbol: trade.symbol, side: 'Sell', size: '1.5', sizeUsdt: 150, entryPrice: '99', markPrice: '100',
  liqPrice: '', unrealisedPnl: '-1.5', unrealisedPnlPct: '-1', leverage: '1', positionIdx: 2, category: 'linear',
}
const stopOrder = (orderId: string, triggerPrice: string): ActiveOrder => ({
  orderId, orderLinkId: '', symbol: trade.symbol, side: 'Buy', orderType: 'Market', price: '', qty: '1.5',
  cumExecQty: '0', orderStatus: 'Untriggered', triggerPrice, category: 'linear', orderFilter: 'StopOrder',
})
const props = {
  symbol: trade.symbol, candleSymbol: "ATUSDT:240", lastPrice: '100', onLoadMore: async () => {},
  candles: [{ time: 1_700_000_000, open: 100, close: 100, high: 101, low: 99 }],
  positions: [], orders: [],
}

test('scopes structure rows by account and symbol, and reconciles stale selection against newer prices', () => {
  const otherAccount = { ...trade, id: 'structure:foreign', account_id: 'foreign' }
  const otherSymbol = { ...trade, id: 'structure:sol', symbol: 'SOLUSDT' }
  const latest = { ...trade, structure: { fill_price: 98, stop_price: 110 } }
  const trades = [otherAccount, latest, otherSymbol]
  expect(selectStructureChartTrades(trades, 'primary', 'ATUSDT', trade)).toEqual([latest])
  expect(selectStructureChartTrades(trades, 'primary', 'SOLUSDT', trade)).toEqual([otherSymbol])
  expect(selectStructureChartTrades(trades, 'foreign', 'ATUSDT', trade)).toEqual([otherAccount])
  expect(selectStructureChartTrades(trades, null, 'ATUSDT', trade)).toEqual([])
})

beforeEach(() => {
  lines.clear()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
})
afterEach(() => vi.unstubAllGlobals())

test('draws the recorded structure entry, stop and target before exchange position snapshots arrive', () => {
  render(<Chart {...props} structureTrades={[trade]} />)
  for (const price of [99, 111, 83]) expect([...lines].filter(line => line.price === price)).toHaveLength(1)
  expect(screen.getByText(/^ТВХ/)).toBeInTheDocument()
  expect(screen.getByText(/^SL_SHORT/)).toBeInTheDocument()
  expect(screen.getByText(/^TP_SHORT/)).toBeInTheDocument()
})

test('coalesces exchange-native protection and entry price with the structure levels', () => {
  render(<Chart {...props} structureTrades={[trade]} positions={[pos]} orders={[stopOrder('sl', '111'), stopOrder('tp', '83'), stopOrder('other', '115')]} />)
  for (const price of [99, 111, 83, 115]) expect([...lines].filter(line => line.price === price)).toHaveLength(1)
  expect(screen.getByText(/^SL_SHORT/)).toBeInTheDocument()
})

test('respects overlay visibility without revealing a duplicate exchange-native stop', () => {
  const overlaySettings = {
    showPositions: false, showPlacedOrders: true, showTakenOrders: true, showTakeProfit: true,
    showStopLoss: false, bothDirections: false, showSafeZone: true, showSLMarkers: true,
  }
  render(<Chart {...props} structureTrades={[trade]} positions={[pos]} orders={[stopOrder('sl', '111'), stopOrder('tp', '83')]} overlaySettings={overlaySettings} />)
  expect([...lines].some(line => [99, 111].includes(line.price))).toBe(false)
  expect([...lines].filter(line => line.price === 83)).toHaveLength(1)
})

test('does not place the selected symbol levels over candles still loaded for the previous symbol', () => {
  render(<Chart {...props} candleSymbol="SOLUSDT:240" structureTrades={[trade]} />)
  expect([...lines].some(line => [99, 111, 83].includes(line.price))).toBe(false)
})

test('never shows the levels of an unfilled, closed or different-symbol structure trade', () => {
  const unfilled = { ...trade, structure: { stop_price: 111 } }
  const stopped = { ...trade, status: 'stopped' as const }
  const differentSymbol = { ...trade, symbol: 'SOLUSDT' }
  render(<Chart {...props} structureTrades={[unfilled, stopped, differentSymbol]} />)
  expect([...lines].some(line => [99, 111, 83].includes(line.price))).toBe(false)
})