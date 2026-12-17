import { describe, expect, it } from 'vitest'
import type { ActiveOrder, Position } from '../types'
import { protectionLabel } from '../components/terminal/Chart'

function order(overrides: Partial<ActiveOrder> = {}): ActiveOrder {
  return {
    orderId: 'order-1',
    orderLinkId: '',
    symbol: 'BTCUSDT',
    side: 'Sell',
    orderType: 'Market',
    price: '0',
    qty: '1',
    cumExecQty: '0',
    orderStatus: 'Untriggered',
    triggerPrice: '110',
    category: 'linear',
    orderFilter: 'StopOrder',
    ...overrides,
  }
}

function position(overrides: Partial<Position> = {}): Position {
  return {
    symbol: 'BTCUSDT',
    side: 'Buy',
    size: '1',
    sizeUsdt: 100,
    entryPrice: '100',
    markPrice: '100',
    liqPrice: '0',
    unrealisedPnl: '0',
    unrealisedPnlPct: '0',
    leverage: '1',
    positionIdx: 0,
    category: 'linear',
    ...overrides,
  }
}

describe('protectionLabel', () => {
  it('labels exchange-native TP/SL from stopOrderType and position direction', () => {
    expect(protectionLabel(order({ stopOrderType: 'TakeProfit' }), [])).toBe('TP_LONG')
    expect(protectionLabel(order({ side: 'Buy', stopOrderType: 'StopLoss' }), [])).toBe('SL_SHORT')
    expect(protectionLabel(order({ stopOrderType: 'PartialTakeProfit' }), [])).toBe('TP_LONG')
  })

  it('matches position TP/SL when the order type is absent', () => {
    expect(protectionLabel(order(), [position({ takeProfit: '110' })])).toBe('TP_LONG')
    expect(protectionLabel(order({ triggerPrice: '90' }), [position({ stopLoss: '90' })])).toBe('SL_LONG')
  })

  it('does not treat a trailing stop as a fixed SL or match another position', () => {
    expect(protectionLabel(order({ triggerPrice: '90' }), [position({ stopLoss: '90', trailingStop: '2' })])).toBe('')
    expect(protectionLabel(order({ symbol: 'ETHUSDT' }), [position({ takeProfit: '110' })])).toBe('')
    expect(protectionLabel(order({ triggerPrice: '120' }), [position({ takeProfit: '110' })])).toBe('')
  })
})
