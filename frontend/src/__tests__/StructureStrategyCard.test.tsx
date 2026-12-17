import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { requestStructureClose } from '../api/strategies'
import { placeOrder } from '../api/trader'
import { StrategyCard } from '../components/strategies/StrategyCard'
import type { Position, Strategy } from '../types'

vi.mock('../hooks/useStrategyEventsWs', () => ({ useStrategyEventsWs: vi.fn() }))
vi.mock('../api/trader', () => ({ placeOrder: vi.fn() }))
vi.mock('../api/strategies', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/strategies')>(),
  requestStructureClose: vi.fn(),
  getStrategyState: vi.fn().mockResolvedValue({
    levels: [], avg_entry: 0.00012345, start_price: 0.00012345,
    structure: { stop_price: 0.00012789, take_profit_price: 0.00011901, fill_price: 0.00012345, fill_qty: 2000 },
  }),
  getStrategyEvents: vi.fn().mockResolvedValue({ total: 0, events: [] }),
}))

const strategy = {
  id: 'structure:entry', symbol: 'ETHUSDT', account_id: 'one', direction: 'short',
  status: 'active', bot_id: 'bot', bot_name: 'Пробой', grid_levels: 1, active_levels: 1,
  strategy_type: 'structure', tp_pct: 0, sl_pct: 0,
  signal_configs: [{ name: 'structure-break-short' }],
  structure: { stop_price: 0.00012789, fill_price: 0.00012345, fill_qty: 2000 },
} as unknown as Strategy

const position: Position = {
  symbol: 'ETHUSDT', side: 'Sell', size: '2000', sizeUsdt: 0.24,
  entryPrice: '0.00012345', markPrice: '0.00012', liqPrice: '',
  unrealisedPnl: '0.0069', unrealisedPnlPct: '0.2', leverage: '1', positionIdx: 0, category: 'linear',
}

function showCard(card: Strategy, onEdit = vi.fn()) {
  const onToggleOpen = vi.fn()
  render(<MemoryRouter><StrategyCard strategy={card} accounts={[]} orders={[]} positions={[position]}
    isOpen onToggleOpen={onToggleOpen} onEdit={onEdit} onChanged={vi.fn()} /></MemoryRouter>)
  return { onToggleOpen, onEdit }
}

it('shows managed absolute prices and retains the standard inspection controls for a structure trade', async () => {
  const { onToggleOpen } = showCard(strategy)
  expect(await screen.findByText('0.00012789')).toBeInTheDocument()
  expect(screen.getByText('0.00011901')).toBeInTheDocument()
  expect(screen.getByText('0.00012345')).toBeInTheDocument()
  expect(screen.getByText('2000')).toBeInTheDocument()
  expect(screen.getAllByText('Управляется сигналом')).toHaveLength(2)
  expect(screen.getByRole('button', { name: /Лог событий/ })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Настроить' })).toBeInTheDocument()

  fireEvent.click(screen.getByTitle('Меню'))
  for (const label of ['Настройки', 'Удалить', 'Отладка', 'Информация']) {
    expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument()
  }
  fireEvent.click(screen.getByRole('button', { name: 'Свернуть' }))
  expect(onToggleOpen).toHaveBeenCalledOnce()
})

it('opens bot settings from the card action and menu, not by clicking the signal label', () => {
  const edit = vi.fn()
  showCard(strategy, edit)
  expect(screen.queryByRole('button', { name: 'Слом структуры' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Настроить' }))
  fireEvent.click(screen.getByTitle('Меню'))
  fireEvent.click(screen.getByRole('button', { name: 'Настройки' }))
  expect(edit).toHaveBeenCalledTimes(2)
  expect(edit).toHaveBeenLastCalledWith(strategy, 0)
})

it('preserves ordinary grid management and its existing percentage exits', async () => {
  showCard({ ...strategy, strategy_type: 'grid', id: 'grid', structure: undefined, tp_pct: 2, sl_pct: -4 })
  expect(await screen.findByText('+2%')).toBeInTheDocument()
  expect(screen.getByText('-4%')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^Настроить/ })).toBeInTheDocument()
  fireEvent.click(screen.getByTitle('Меню'))
  expect(screen.getByRole('button', { name: 'Настройки' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Закрыть позицию' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Удалить' })).toBeInTheDocument()
})

it('queues the exact strategy close after explicit confirmation and keeps the card visible', async () => {
  vi.mocked(requestStructureClose).mockReset()
  let resolve!: () => void
  vi.mocked(requestStructureClose).mockReturnValueOnce(new Promise<void>(done => { resolve = done }))
  showCard(strategy)

  fireEvent.click(screen.getByRole('button', { name: 'Закрыть позицию' }))
  const dialog = screen.getByRole('dialog', { name: 'Закрыть позицию' })
  expect(within(dialog).getByText(/ETHUSDT/)).toBeInTheDocument()
  expect(within(dialog).getByText(/2000/)).toBeInTheDocument()
  expect(requestStructureClose).not.toHaveBeenCalled()

  fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть' }))
  expect(within(dialog).getByRole('button', { name: 'Отправляем…' })).toBeDisabled()
  expect(requestStructureClose).toHaveBeenCalledOnce()
  expect(requestStructureClose).toHaveBeenCalledWith('structure:entry')
  expect(placeOrder).not.toHaveBeenCalled()

  resolve()
  expect(await screen.findByRole('status')).toHaveTextContent('Запрошено закрытие')
  expect(screen.getByText('ETHUSDT')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Закрыть позицию' })).toBeDisabled()
})

it('restores a pending request from the server and blocks another close', async () => {
  showCard({ ...strategy, structure: { ...strategy.structure!, close_requested: true } })
  expect(await screen.findByRole('status')).toHaveTextContent('Запрошено закрытие')
  expect(screen.getByRole('button', { name: 'Закрыть позицию' })).toBeDisabled()
})

it('keeps the confirmation open after a request error and allows retry', async () => {
  vi.mocked(requestStructureClose).mockReset()
  vi.mocked(requestStructureClose)
    .mockRejectedValueOnce(new Error('Нет доступа к сделке'))
    .mockResolvedValueOnce(undefined)
  showCard(strategy)

  fireEvent.click(screen.getByRole('button', { name: 'Закрыть позицию' }))
  const dialog = screen.getByRole('dialog', { name: 'Закрыть позицию' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Нет доступа к сделке')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Запрошено закрытие')
})
