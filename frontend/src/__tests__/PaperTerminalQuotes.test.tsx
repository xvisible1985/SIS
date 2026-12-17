import { renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { AxiosRequestConfig } from 'axios'
import { apiClient } from '../api/client'
import { usePaperTerminal } from '../hooks/terminal/usePaperTerminal'

vi.mock('../api/client', () => ({ apiClient: { get: vi.fn() } }))

it('values a virtual position at the latest closed minute even on the daily chart', async () => {
  const now = Math.floor(Date.now() / 1000)
  const bar = (time: number, close: number) => ({ time, close, open: close, high: close, low: close })
  vi.mocked(apiClient.get).mockImplementation((path: string, config?: AxiosRequestConfig) => Promise.resolve({
    data: path.endsWith('/trading') ? {
      exchange: 'binance', deposit: 100, realized: 0, orders: [], fills: [],
      positions: [{ symbol: 'BTCUSDT', position_idx: 1, quantity: 1, entry_price: 100 }],
    } : config?.params?.tf === '1m' ? [bar(now - 90, 98), bar(now - 30, 200)] : [bar(now - 86_400, 70)],
  }))
  const { result } = renderHook(() => usePaperTerminal('paper', 'BTCUSDT', 'D', false, false))
  await waitFor(() => expect(result.current.positions[0]?.markPrice).toBe('98'))
  expect(result.current.chart.lastPrice).toBe('70')
  expect(result.current.positions[0].unrealisedPnl).toBe('-2')
})
