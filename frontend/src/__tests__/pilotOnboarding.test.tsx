import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { vi } from 'vitest'
import { KeyVerificationSummary } from '../components/AccountKeyCheck'
import { getAccountPositions } from '../api/accounts'
import { PilotPairCard, PilotPairOverview } from '../components/strategies/PilotPairOverview'
import { MyBotCard } from '../features/bots/components/MyBotCard'
import type { MyBot } from '../features/bots/ui-types'
import type { Strategy } from '../types'

vi.mock('../api/accounts')

const main = { id: 'm', account_id: 'a', symbol: 'AVAXUSDT', category: 'linear', strategy_type: 'grid', direction: 'long', status: 'paused' } as Strategy
const hedge = { ...main, id: 'h', strategy_type: 'matrix', direction: 'short', hedged_strategy_id: 'm' } as Strategy

test('shows only the selected account pair and distinguishes failed position checks', () => {
  const view = (accountId: string) => <MemoryRouter><PilotPairOverview accountId={accountId} strategies={[main, hedge]} failed onRetry={() => {}} /></MemoryRouter>
  const { rerender } = render(view('b'))
  expect(screen.queryByText('AVAXUSDT')).not.toBeInTheDocument()
  rerender(view('a'))
  expect(screen.getByText('AVAXUSDT')).toBeInTheDocument()
  expect(screen.getByText('Не удалось сверить позиции')).toBeInTheDocument()
  expect(screen.queryByText('Открытых позиций нет')).not.toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'В терминал' })).toHaveAttribute('href', '/terminal?symbol=AVAXUSDT')
})

test('starts a stopped bot only after confirmation', async () => {
  const toggle = vi.fn()
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  const bot = { name: 'Example', status: 'stopped', pair: 'AVAXUSDT', accountLabel: 'Demo · Bybit', tradesTotal: 0, netPnlTotal: 0 } as MyBot
  try {
    render(<MyBotCard bot={bot} onToggle={toggle} onEdit={() => {}} onDelete={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }))
    expect(toggle).not.toHaveBeenCalled()
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/Demo · Bybit.*AVAXUSDT/s))
    fireEvent.click(screen.getByRole('button', { name: 'Запустить' }))
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveBeenCalledWith('running')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Остановить' })).toBeEnabled())
  } finally {
    confirm.mockRestore()
  }
})

test('keeps the last position snapshot visible when a retry fails', async () => {
  vi.mocked(getAccountPositions).mockResolvedValueOnce({ ok: true, positions: null }).mockResolvedValueOnce({ ok: false })
  render(<MemoryRouter><PilotPairCard accountId="a" strategies={[main, hedge]} /></MemoryRouter>)
  expect(await screen.findByText(/Открытых позиций нет/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Сверить позиции' }))
  expect(await screen.findByText('Не удалось сверить позиции')).toBeInTheDocument()
  expect(screen.getByText(/Снимок на/)).toBeInTheDocument()
})

test('reports read-only credentials separately from a successful connection', () => {
  render(<KeyVerificationSummary result={{ ok: true, read_only: true, permissions: { ContractTrade: ['Trade'] } }} />)
  expect(screen.getByText('Подключение подтверждено.')).toBeInTheDocument()
  expect(screen.getByText('Только чтение. Торговля недоступна.')).toBeInTheDocument()
})
test('does not infer trading permission from a position-only permission', () => {
  render(<KeyVerificationSummary result={{ ok: true, read_only: false, permissions: { ContractTrade: ['Position'] } }} />)
  expect(screen.getByText('Права на торговлю деривативами не подтверждены.')).toBeInTheDocument()
})
