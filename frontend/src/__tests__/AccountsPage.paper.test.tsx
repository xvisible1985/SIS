import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { apiClient } from '../api/client'
import { createAccount, getAccountBalance, listAccounts } from '../api/accounts'
import { AccountsPage } from '../pages/AccountsPage'

vi.mock('../api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn() },
}))
vi.mock('../api/accounts', async importOriginal => ({
  ...await importOriginal<typeof import('../api/accounts')>(),
  listAccounts: vi.fn(),
  createAccount: vi.fn(),
  getAccountBalance: vi.fn(),
}))

const real = {
  id: 'live-1', label: 'Торговый', exchange: 'binance', is_active: true, created_at: '2026-01-01',
  risk_guard_enabled: false, margin_warn_pct: 50, margin_pause_pct: 60, max_symbol_notional_pct: 100,
}
const paper = {
  id: 'paper-1', label: 'Симулятор', exchange: 'bybit', initial_balance: 1000, bot_name: null,
  bot_state: { realized: 0, unrealized: 5 },
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(listAccounts).mockResolvedValue([real])
  vi.mocked(getAccountBalance).mockResolvedValue({ ok: true, equity: 250 })
  vi.mocked(apiClient.get).mockImplementation(async path => ({ data: path === '/paper-accounts' ? [paper] : { deposit: 1000, realized: 5 } }))
})

it('shows real and virtual accounts in the same list and opens virtual details without using the live API', async () => {
  render(<AccountsPage />)
  const list = await screen.findByRole('list', { name: 'Торговые аккаунты' })
  expect(within(list).getByText(real.label)).toBeVisible()
  expect(within(list).getByText(paper.label)).toBeVisible()
  expect(within(list).getByText('$1,005.00')).toBeVisible()
  fireEvent.click(within(list).getByText(paper.label))
  expect(within(list).getByText('Стартовый депозит')).toBeVisible()
  expect(within(list).queryByRole('button', { name: 'Тест подключения' })).not.toBeInTheDocument()
  expect(getAccountBalance).toHaveBeenCalledTimes(1)
  expect(getAccountBalance).toHaveBeenCalledWith(real.id)
})

it('creates a virtual account from the shared form without submitting exchange credentials', async () => {
  vi.mocked(listAccounts).mockResolvedValue([])
  vi.mocked(apiClient.get).mockResolvedValue({ data: [] })
  vi.mocked(apiClient.post).mockResolvedValue({ data: { ...paper, label: 'Новый', initial_balance: 500 } })
  render(<AccountsPage />)
  fireEvent.click(await screen.findByRole('button', { name: 'Создать аккаунт' }))
  fireEvent.click(screen.getByRole('button', { name: 'Виртуальный' }))
  fireEvent.change(screen.getByPlaceholderText(/напр/), { target: { value: 'Новый' } })
  fireEvent.change(screen.getByLabelText('Стартовый депозит, USDT'), { target: { value: '500' } })
  fireEvent.click(screen.getByRole('button', { name: 'Создать виртуальный аккаунт' }))
  expect(await screen.findByText('Новый')).toBeInTheDocument()
  expect(apiClient.post).toHaveBeenCalledWith('/paper-accounts', { exchange: 'bybit', label: 'Новый', initial_balance: 500 })
  expect(createAccount).not.toHaveBeenCalled()
})