import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { TerminalPage } from '../pages/TerminalPage'
import { apiClient } from '../api/client'
import { placeOrder } from '../api/trader'

vi.mock('../contexts/AccountContext', () => ({
  useSelectedAccount: () => ({ selectedPaperId: 'virtual-test', selectedAccountId: 'real-test' }),
}))
vi.mock('../components/terminal/Chart', async (importOriginal) => ({
  ...await importOriginal<typeof import('../components/terminal/Chart')>(),
  Chart: () => <div>Свечной график</div>,
}))
vi.mock('../components/common/CoinPicker', () => ({ CoinPicker: () => null }))
vi.mock('../components/terminal/GridForm', () => ({ GridForm: () => null }))
vi.mock('../components/terminal/OrderForm', () => ({
  OrderForm: ({ paper, accountId }: { accountId: string; paper: { place: typeof placeOrder } }) => (
    <button type="button" onClick={() => void paper.place({
      account_id: accountId, symbol: 'BTCUSDT', category: 'linear', side: 'Buy', order_type: 'Market', qty: '1',
    })}>Открыть позицию</button>
  ),
}))
vi.mock('../hooks/terminal/useOrderbook', () => ({ useOrderbook: () => ({ bids: [], asks: [], spread: 0 }) }))
vi.mock('../hooks/terminal/useTickerPrices', () => ({ useTickerPrices: () => new Map() }))
vi.mock('../components/PaperAccounts', () => ({
  PaperAccounts: ({ botAccountId }: { botAccountId: string }) => <div>AI-Bot аккаунта {botAccountId}</div>,
}))
vi.mock('../api/client', () => ({
  apiClient: {
    get: vi.fn((path: string) => Promise.resolve({
      data: path.endsWith('/candles') || path.endsWith('/events') ? [] : {
        exchange: 'bybit', deposit: 100, realized: 0, positions: [], orders: [], fills: [],
      },
    })),
    post: vi.fn(() => Promise.resolve({ data: { id: 'paper-order', status: 'Filled' } })),
  },
}))
vi.mock('../api/trader', async importOriginal => ({
  ...await importOriginal<typeof import('../api/trader')>(), placeOrder: vi.fn(), listExecutions: vi.fn(),
}))

it('reuses the terminal layout while sending virtual orders to the selected simulator account', async () => {
  localStorage.setItem('t_row', '65')
  localStorage.setItem('t_right', 'manual')
  const { container } = render(<MemoryRouter initialEntries={['/terminal?tf=240']}><TerminalPage /></MemoryRouter>)
  const desktop = within(container.querySelector<HTMLElement>('.hidden.md\\:flex.w-full')!)
  const separator = desktop.getByRole('separator', { name: 'Высота графика' })
  expect(separator).toHaveAttribute('aria-valuenow', '65')
  fireEvent.keyDown(separator, { key: 'ArrowDown' })
  expect(localStorage.getItem('t_row')).toBe('67')
  fireEvent.click(desktop.getByRole('button', { name: 'Открыть позицию' }))
  await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith('/paper-accounts/virtual-test/orders', expect.objectContaining({ symbol: 'BTCUSDT' })))
  expect(placeOrder).not.toHaveBeenCalled()
  fireEvent.click(desktop.getByRole('button', { name: 'Стратегии' }))
  expect(screen.getAllByText('Нет стратегий').length).toBeGreaterThan(0)
  fireEvent.click(desktop.getByRole('button', { name: 'Боты' }))
  expect(desktop.getByText('AI-Bot аккаунта virtual-test')).toBeInTheDocument()
  expect(vi.mocked(apiClient.get).mock.calls.every(([path]) => path.startsWith('/paper-accounts/virtual-test/'))).toBe(true)
  localStorage.clear()
})
