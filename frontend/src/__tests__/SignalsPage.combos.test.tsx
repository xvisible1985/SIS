import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import { SignalsPage } from '../pages/SignalsPage'
import { createCustomSignal, deleteCustomSignal, listCustomSignals, setCustomSignalPinned } from '../api/customSignals'

vi.mock('../api/client', () => ({ apiClient: { get: vi.fn().mockResolvedValue({ data: [{ id: 'rsi-os', status: 'active', panel: 'signal' }] }) } }))
vi.mock('../api/customSignals', () => ({
  listCustomSignals: vi.fn().mockResolvedValue([]),
  createCustomSignal: vi.fn().mockResolvedValue({ id: 'saved' }),
  comboPreview: vi.fn(),
  setCustomSignalPinned: vi.fn().mockResolvedValue(undefined),
  deleteCustomSignal: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../hooks/useMarketIndicators', async importOriginal => ({
  ...await importOriginal<typeof import('../hooks/useMarketIndicators')>(),
  useMarketIndicators: () => ({ connected: false, candles: [] }),
}))
vi.mock('../features/indicators/components/SignalCard', () => ({ SignalCard: () => null }))

beforeEach(() => vi.clearAllMocks())

it('saves duplicate signal instances with independent timeframes as one private signal', async () => {
  render(<MemoryRouter><SignalsPage /></MemoryRouter>)
  const constructor = within(screen.getAllByRole('region', { name: 'Конструктор сигналов' })[0])
  const component = constructor.getByLabelText('Добавить сигнал')
  fireEvent.change(component, { target: { value: 'signal:rsi-os' } })
  fireEvent.change(component, { target: { value: 'signal:rsi-os' } })
  const timeframes = constructor.getAllByLabelText(/Таймфрейм компонента/)
  fireEvent.change(timeframes[0], { target: { value: '60' } })
  fireEvent.change(timeframes[1], { target: { value: '240' } })
  fireEvent.change(constructor.getByLabelText('Название сигнала'), { target: { value: 'Двойной RSI' } })
  fireEvent.change(constructor.getByLabelText('Оформление карточки'), { target: { value: 'accent' } })
  const preview = within(constructor.getByRole('region', { name: 'Предпросмотр карточки' }))
  expect(preview.getByRole('article')).toHaveAttribute('data-card-style', 'accent')
  expect(preview.getByText('Двойной RSI')).toBeInTheDocument()
  fireEvent.click(constructor.getByRole('button', { name: 'Создать сигнал' }))
  await waitFor(() => expect(createCustomSignal).toHaveBeenCalledWith('Двойной RSI', 'ДВОЙ', [
    { signal_id: 'rsi-os', params: expect.objectContaining({ tf: '60' }) },
    { signal_id: 'rsi-os', params: expect.objectContaining({ tf: '240' }) },
  ], 'accent'))
  const saved = within(screen.getAllByRole('region', { name: 'Мои сигналы' })[0])
  expect(saved.getByRole('article')).toHaveAttribute('data-card-style', 'accent')
  expect(saved.getByText('Двойной RSI')).toBeInTheDocument()
})


it('restores saved styles and uses the standard card for legacy signals', async () => {
  const signal = {
    id: 'legacy', name: 'Старый сигнал', badge: 'СТАР', created_at: '',
    components: [{ signal_id: 'rsi-os', signal_name: 'RSI Oversold', params: { tf: '60' } }],
  }
  vi.mocked(listCustomSignals).mockResolvedValueOnce([
    signal,
    { ...signal, id: 'compact', name: 'Короткий сигнал', card_style: 'compact' },
  ])
  render(<MemoryRouter><SignalsPage /></MemoryRouter>)
  const saved = within(screen.getAllByRole('region', { name: 'Мои сигналы' })[0])
  expect((await saved.findByText('Старый сигнал')).closest('article')).toHaveAttribute('data-card-style', 'standard')
  expect(saved.getByText('Короткий сигнал').closest('article')).toHaveAttribute('data-card-style', 'compact')
})
const poolSignal = {
  id: 'my-signal', name: 'Личная комбинация', badge: 'ЛИЧН', created_at: '',
  components: [{ signal_id: 'rsi-os', signal_name: 'RSI Oversold', params: { tf: '60' } }],
}

it('pins a personal signal by dragging, keeps the original card and avoids duplicate requests', async () => {
  vi.mocked(listCustomSignals).mockResolvedValueOnce([poolSignal])
  render(<MemoryRouter><SignalsPage /></MemoryRouter>)
  const saved = within(screen.getAllByRole('region', { name: 'Мои сигналы' })[0])
  await saved.findByText('Личная комбинация')
  const source = saved.getByRole('article')
  const pool = screen.getByRole('region', { name: 'Пул сигналов' })
  const data = new Map<string, string>()
  const dataTransfer = {
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
    get types() { return [...data.keys()] },
  }
  fireEvent.dragStart(source, { dataTransfer })
  fireEvent.dragOver(pool, { dataTransfer })
  fireEvent.drop(pool, { dataTransfer })
  fireEvent.drop(pool, { dataTransfer })
  expect(await within(pool).findAllByText('Личная комбинация')).toHaveLength(1)
  expect(saved.getByText('Личная комбинация')).toBeInTheDocument()
  expect(setCustomSignalPinned).toHaveBeenCalledTimes(1)
  expect(setCustomSignalPinned).toHaveBeenCalledWith('my-signal', true)

  fireEvent.click(within(pool).getByRole('button', { name: 'Действия с сигналом' }))
  fireEvent.click(within(pool).getByRole('button', { name: 'Убрать из пула' }))
  await waitFor(() => expect(within(pool).queryByText('Личная комбинация')).not.toBeInTheDocument())
  expect(setCustomSignalPinned).toHaveBeenLastCalledWith('my-signal', false)
  expect(saved.getByText('Личная комбинация')).toBeInTheDocument()
})

it('requires confirmation and preserves cards when the server blocks deletion', async () => {
  vi.mocked(listCustomSignals).mockResolvedValueOnce([{ ...poolSignal, pinned: true }])
  vi.mocked(deleteCustomSignal).mockRejectedValueOnce(new Error('Сигнал используется в стратегии'))
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true)
  try {
    render(<MemoryRouter><SignalsPage /></MemoryRouter>)
    const saved = within(screen.getAllByRole('region', { name: 'Мои сигналы' })[0])
    const pool = within(screen.getByRole('region', { name: 'Пул сигналов' }))
    await pool.findByText('Личная комбинация')
    fireEvent.click(saved.getByRole('button', { name: 'Действия с сигналом' }))
    fireEvent.click(saved.getByRole('button', { name: 'Удалить сигнал' }))
    expect(deleteCustomSignal).not.toHaveBeenCalled()
    fireEvent.click(saved.getByRole('button', { name: 'Удалить сигнал' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Сигнал используется в стратегии')
    expect(saved.getByText('Личная комбинация')).toBeInTheDocument()
    expect(pool.getByText('Личная комбинация')).toBeInTheDocument()
    fireEvent.click(saved.getByRole('button', { name: 'Удалить сигнал' }))
    await waitFor(() => expect(saved.queryByText('Личная комбинация')).not.toBeInTheDocument())
    expect(pool.queryByText('Личная комбинация')).not.toBeInTheDocument()
  } finally {
    confirm.mockRestore()
  }
})
