import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { BotsPage } from '../pages/BotsPage'
import { useBots } from '../features/bots/api'
import { apiClient } from '../api/client'

vi.mock('../contexts/AccountContext', () => ({ useSelectedAccount: () => ({ selectedPaperId: 'virtual' }) }))
vi.mock('../features/bots/api', () => ({ useBots: vi.fn() }))

vi.mock('../api/client', () => ({
  apiClient: { get: vi.fn(), patch: vi.fn(), put: vi.fn() },
}))

it('uses the shared bots page and routes virtual bot actions to the selected paper account', async () => {
  const account = {
    id: 'virtual', label: 'Virtual', exchange: 'binance', initial_balance: 100,
    bot_name: 'Test AI', bot_settings: { name: 'Test AI' }, bot_enabled: false,
    bot_state: { symbol: '', decision: '', realized: 0, unrealized: 0, drawdown: 0, trades: 0, wins: 0 },
  }
  vi.mocked(apiClient.get).mockResolvedValue({ data: [account] })
  vi.mocked(apiClient.patch).mockResolvedValue({ data: null })
  vi.mocked(apiClient.put).mockResolvedValue({ data: null })

  render(<BotsPage />)
  expect(useBots).not.toHaveBeenCalled()
  expect(screen.getByRole('heading', { name: 'Боты', level: 1 })).toBeInTheDocument()
  expect(await screen.findByText('Test AI')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /запустить/i }))
  await waitFor(() => expect(apiClient.patch).toHaveBeenCalledWith('/paper-accounts/virtual/bot', { enabled: true }))
  fireEvent.click(screen.getByRole('button', { name: /настройки/i }))
  fireEvent.change(screen.getByLabelText('Название'), { target: { value: 'Updated AI' } })
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  await waitFor(() => expect(apiClient.put).toHaveBeenCalledWith('/paper-accounts/virtual/bot', expect.objectContaining({ name: 'Updated AI' })))
})

it('offers only the supported AI bot type when creating a virtual bot', async () => {
  vi.mocked(apiClient.get).mockResolvedValue({ data: [{
    id: 'virtual', label: 'Virtual', exchange: 'bybit', initial_balance: 100,
    bot_name: null, bot_settings: {}, bot_enabled: false,
    bot_state: { symbol: '', decision: '', realized: 0, unrealized: 0, drawdown: 0, trades: 0, wins: 0 },
  }] })
  render(<BotsPage />)
  fireEvent.click(await screen.findByRole('button', { name: 'Создать своего бота' }))
  expect(screen.getByRole('dialog', { name: 'Выберите тип бота' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /SignalBot|HedgeBot|MatrixBot/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /Выбрать AI-Bot/ }))
  expect(screen.getByRole('dialog', { name: 'Настройки AI-Bot' })).toBeInTheDocument()
})
