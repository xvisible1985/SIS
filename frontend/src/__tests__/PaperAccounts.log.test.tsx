import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { PaperAccounts } from '../components/PaperAccounts'
import { apiClient } from '../api/client'

vi.mock('../api/client', () => ({
  apiClient: { get: vi.fn((path: string) => Promise.resolve({
    data: path.endsWith('/events') ? [{
      id: 1, created_at: '2026-11-24T10:00:00Z', symbol: 'BTCUSDT', kind: 'decision', message: 'Вход MAIN',
    }] : path.endsWith('/executions') ? [] : [{
      id: 'test', label: 'Virtual', exchange: 'bybit', initial_balance: 100,
      bot_name: 'Test AI', bot_settings: {}, bot_enabled: true,
      bot_state: { symbol: '', decision: '', realized: 0, unrealized: 0, drawdown: 0, trades: 0, wins: 0 },
    }],
  })) },
}))

it('only loads the AI log when its button is opened', async () => {
  render(<PaperAccounts botAccountId="test" />)
  const button = await screen.findByRole('button', { name: 'Лог работы' })
  expect(button).toHaveAttribute('aria-expanded', 'false')
  expect(vi.mocked(apiClient.get)).toHaveBeenCalledTimes(1)
  fireEvent.click(button)
  expect(await screen.findByText('Вход MAIN', { exact: false })).toBeInTheDocument()
  expect(button).toHaveAttribute('aria-expanded', 'true')
  fireEvent.click(button)
  expect(screen.queryByRole('region', { name: 'Лог работы AI-Bot' })).not.toBeInTheDocument()
})