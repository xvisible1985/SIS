import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { vi } from 'vitest'
import { RecentTradesPage } from '../pages/RecentTradesPage'
import { DashboardPage } from '../pages/DashboardPage'
import { TradeHistoryPage } from '../pages/TradeHistoryPage'
import * as dashboardApi from '../api/dashboard'
import * as accountsApi from '../api/accounts'
import * as tradeHistoryApi from '../api/tradeHistory'
import { getDashboardRecentTrades } from '../api/dashboard'
import { apiClient } from '../api/client'

vi.mock('../api/dashboard')
vi.mock('../api/accounts')
vi.mock('../api/tradeHistory')
vi.mock('../api/strategies')
vi.mock('../api/client', () => ({ apiClient: { get: vi.fn() } }))
vi.mock('../contexts/AccountContext', () => ({
  useSelectedAccount: () => ({ selectedPaperId: 'simulator', selectedAccountId: 'live-exchange' }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  const executedAt = new Date().toISOString()
  vi.mocked(apiClient.get).mockImplementation(async url => {
    if (url === '/paper-accounts') return { data: [{ id: 'simulator', label: 'Simulation', bot_name: 'AI-Bot', bot_enabled: true }] }
    if (url === '/paper-accounts/simulator/trading') return { data: {
      deposit: 100, realized: 4, positions: [],
      fills: [
        { id: 'ai-2', symbol: 'ETHUSDT', side: 'Sell', quantity: 1, price: 40, fee: 0.1, realized_pnl: 0, net_pnl: 4, executed_at: executedAt, source: 'AI-Bot' },
        { id: 'ai-1', symbol: 'BTCUSDT', side: 'Buy', quantity: 1, price: 50, fee: 0.1, realized_pnl: 0, net_pnl: null, executed_at: executedAt, source: 'AI-Bot' },
      ],
    }}
    throw new Error('Unexpected route ' + url)
  })
  vi.mocked(getDashboardRecentTrades).mockResolvedValue({ trades: [], has_more: false })
})

test('shows the selected virtual account trades through the same dashboard history without requesting exchange data', async () => {
  render(<MemoryRouter><RecentTradesPage /></MemoryRouter>)
  expect(await screen.findByText('ETHUSDT')).toBeInTheDocument()
  expect(screen.queryByText('BTCUSDT')).not.toBeInTheDocument()
  expect(getDashboardRecentTrades).not.toHaveBeenCalled()
})

test('loads virtual equity and deposit through the regular dashboard without reading the live account', async () => {
  render(<MemoryRouter><DashboardPage /></MemoryRouter>)
  expect((await screen.findAllByText('Simulation', { exact: true })).length).toBeGreaterThan(0)
  expect(await screen.findByText('ETHUSDT')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /очистить статистику/i })).toBeDisabled()
  expect(dashboardApi.getDashboard).not.toHaveBeenCalled()
  expect(dashboardApi.getDashboardDeposit).not.toHaveBeenCalled()
  expect(accountsApi.getAccountBalance).not.toHaveBeenCalled()
  expect(accountsApi.getAccountPositions).not.toHaveBeenCalled()
})

test('lists completed virtual trades in the regular history without querying live filters', async () => {
  render(<MemoryRouter><TradeHistoryPage /></MemoryRouter>)
  expect((await screen.findAllByText('ETHUSDT')).length).toBeGreaterThan(0)
  expect(screen.queryByText('BTCUSDT')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: /очистить статистику/i })).toBeDisabled()
  expect(tradeHistoryApi.getTradeHistory).not.toHaveBeenCalled()
  expect(tradeHistoryApi.getTradeHistorySymbols).not.toHaveBeenCalled()
  expect(accountsApi.listAccounts).not.toHaveBeenCalled()
})
