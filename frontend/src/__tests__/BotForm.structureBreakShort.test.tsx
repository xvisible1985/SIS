import { BotScanModal } from '../features/bots/components/BotScanModal'
import { apiClient } from '../api/client'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { vi } from 'vitest'
import { BotForm } from '../features/bots/components/BotForm'
import { SignalPickerField } from '../components/strategies/FormWidgets'
import type { Bot } from '../features/bots/types'

vi.mock('../api/client', () => ({
  apiClient: {
    get: vi.fn().mockResolvedValue({ data: [{ id: 'structure-break-short', status: 'enabled' }] }),
    post: vi.fn().mockResolvedValue({ data: {} }),
  },
}))
vi.mock('../api/customSignals', () => ({ listCustomSignals: vi.fn().mockResolvedValue([]) }))
vi.mock('../api/accounts', () => ({ listAccounts: vi.fn().mockResolvedValue([]) }))
vi.mock('../features/admin-defaults/api', () => ({ getStrategyDefaults: vi.fn().mockResolvedValue(null) }))
vi.mock('../components/common/coinFilter', () => ({
  getCoinFilter: vi.fn().mockResolvedValue(null),
  checkCoinFlagged: vi.fn().mockReturnValue({ flagged: false }),
}))
vi.mock('../components/common/CoinMultiPicker', () => ({
  CoinMultiPicker: () => null,
  getAllSymbols: vi.fn().mockResolvedValue([]),
  matchesPattern: vi.fn().mockReturnValue(false),
}))
vi.mock('../api/strategies', () => ({ getInstrumentConstraints: vi.fn().mockResolvedValue(null) }))

test('adds the special signal as the sole activation and saves its own timeframe without erasing exit preferences', async () => {
  const onSubmit = vi.fn()
  const bot = {
    id: 'one', name: 'Пробой', description: 'Проверка', status: 'stopped',
    strategyConfig: {
      bot_kind: 'signal', symbol: 'BTCUSDT', direction: 'long', tp_pct: 4, sl_pct: -8,
      trailing_stop_enabled: true, activation_signals: [{ name: 'rsi-os', params: { tf: '1h' } }],
    },
    symbolWhitelist: ['BTCUSDT'], maxStrategies: 3,
  } as unknown as Bot

  render(<BotForm bot={bot} onClose={vi.fn()} onSubmit={onSubmit} />)
  fireEvent.click(screen.getByRole('button', { name: 'Активация' }))
  fireEvent.click(screen.getByRole('button', { name: '+ Добавить сигнал' }))
  fireEvent.click(await screen.findByRole('button', { name: /Слом восходящей структуры/ }))
  expect(screen.getByRole('button', { name: '4ч' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('button', { name: '1ч' }))
  expect(screen.getByLabelText('Минимальный рост, %')).toHaveValue(0)
  fireEvent.change(screen.getByLabelText('Минимальный рост, %'), { target: { value: '2.5' } })
  fireEvent.click(screen.getByRole('button', { name: 'Добавить сигнал' }))
  expect(screen.queryByText('RSI Oversold')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '+ Добавить сигнал' })).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'Стратегия' }))
  expect(screen.getByText('Управляется сигналом')).toBeInTheDocument()
  expect(screen.getByText(/тейк-профит на 1R/)).toBeInTheDocument()
  expect(screen.getByLabelText('Размер позиции, USDT')).toHaveValue(20)
  fireEvent.change(screen.getByLabelText('Размер позиции, USDT'), { target: { value: '12.5' } })
  expect(screen.queryByRole('button', { name: 'Риск до SL' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Trailing Stop' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    strategyConfig: expect.objectContaining({
      direction: 'short',
      tp_pct: 4,
      sl_pct: -8,
      trailing_stop_enabled: true,
      structure_size_usdt: 12.5,
      activation_signals: [{
        name: 'structure-break-short',
        params: { tf: '60', pivot_left: 2, pivot_right: 2, min_trend_bars: 12, min_trend_growth_pct: 2.5, stop_buffer_ticks: 1 },
      }],
    }),
    symbolWhitelist: ['BTCUSDT'],
    maxStrategies: 3,
  })))
})

test('opens the saved structure signal only when its edit icon is clicked', async () => {
  const bot = {
    id: 'existing', name: 'Пробой', description: 'Проверка', status: 'active',
    strategyConfig: {
      bot_kind: 'signal', symbol: 'BTCUSDT', direction: 'short',
      activation_signals: [{ name: 'structure-break-short', params: { tf: '240', min_trend_growth_pct: 2.5 } }],
    },
    symbolWhitelist: ['BTCUSDT'],
  } as unknown as Bot
  const onSubmit = vi.fn()
  render(<BotForm bot={bot} onClose={vi.fn()} onSubmit={onSubmit} />)
  expect(screen.queryByLabelText('Минимальный рост, %')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Активация' }))
  fireEvent.click(screen.getByTitle('Редактировать'))
  const threshold = await screen.findByLabelText('Минимальный рост, %')
  expect(threshold).toHaveValue(2.5)
  expect(screen.queryByLabelText('Сумма, USDT')).not.toBeInTheDocument()
  fireEvent.change(threshold, { target: { value: '3.2' } })
  fireEvent.click(screen.getByRole('button', { name: 'Применить' }))
  fireEvent.click(screen.getByRole('button', { name: 'Стратегия' }))
  expect(screen.getByLabelText('Размер позиции, USDT')).toHaveValue(12.5)
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    strategyConfig: expect.objectContaining({
      structure_size_usdt: 12.5,
      activation_signals: [{ name: 'structure-break-short', params: expect.objectContaining({ min_trend_growth_pct: 3.2 }) }],
    }),
  })))
})

test('leaves the bot-entry signal out of the generic strategy picker', async () => {
  render(<SignalPickerField configs={[]} onChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: '+ Добавить сигнал' }))
  await screen.findByText('Нет доступных сигналов')
  expect(screen.queryByText('Слом восходящей структуры')).not.toBeInTheDocument()
})


test('shows indicative structure levels without offering order placement', async () => {
  const bot = {
    id: 'one', name: 'Пробой', activeStrategiesCount: 0,
    strategyConfig: { activation_signals: [{ name: 'structure-break-short' }] },
  } as unknown as Bot
  vi.mocked(apiClient.get).mockResolvedValueOnce({
    data: {
      activation_signals: ['structure-break-short'], scanned: 1, preview: {},
      structure_trade_supported: false,
      structure_trade_reason: 'Для Binance доступно только сканирование.',
      results: [{
        symbol: 'ETHUSDT', signal_state: 'sell', direction: 'short',
        structure_levels: { signal_candle_time: 1796112000000, reference_price: 90, stop_price: 100.1, estimated_tp: 79.9 },
      }],
    },
  })
  render(<BotScanModal bot={bot} onClose={vi.fn()} />)
  expect(await screen.findByText('Тейк 1R предварительно 79.9')).toBeInTheDocument()
  expect(screen.getByText('Стоп 100.1')).toBeInTheDocument()
  expect(screen.getByText('Для Binance доступно только сканирование.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Запустить' })).not.toBeInTheDocument()
})
test('launches an eligible Bybit short after confirmation and blocks ineligible rows', async () => {
  const bot = {
    id: 'bybit', name: 'Пробой', activeStrategiesCount: 0,
    strategyConfig: { activation_signals: [{ name: 'structure-break-short' }] },
  } as unknown as Bot
  vi.mocked(apiClient.post).mockClear()
  vi.mocked(apiClient.get).mockResolvedValueOnce({
    data: {
      activation_signals: ['structure-break-short'], scanned: 2, preview: { strategy_type: 'grid', grid_levels: 3 },
      structure_trade_supported: true,
      results: [
        { symbol: 'ETHUSDT', signal_state: 'sell', direction: 'short' },
        { symbol: 'BTCUSDT', signal_state: 'sell', direction: 'short', dir_blocked: true },
      ],
    },
  })

  render(<BotScanModal bot={bot} onClose={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Запустить' }))
  expect(screen.getByText('Вход недоступен')).toBeInTheDocument()
  expect(screen.queryByText('grid')).not.toBeInTheDocument()
  expect(apiClient.post).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }))
  await waitFor(() => {
    expect(apiClient.post).toHaveBeenCalledOnce()
    expect(apiClient.post).toHaveBeenCalledWith('/bots/bybit/trigger', { symbol: 'ETHUSDT', direction: 'short' })
  })
})

test('opens the editor next to a previously saved entry signal', async () => {
  render(<SignalPickerField allowBotEntryOnly onChange={vi.fn()} configs={[{
    name: 'structure-break-short', params: { tf: '240', size_usdt: 12.5 },
  }]} />)
  fireEvent.click(screen.getByTitle('Редактировать'))
  const timeframe = await screen.findByRole('button', { name: '4ч' })
  expect(timeframe).toHaveAttribute('aria-pressed', 'true')
  expect(timeframe.closest('div[style*="position: fixed"]')).toBeInTheDocument()
  expect(screen.queryByLabelText('Сумма, USDT')).not.toBeInTheDocument()
})
test('requires branded account-wide confirmation and can switch off without a dialog', async () => {
  const bot = {
    id: 'tradfi', name: 'Rebound', description: 'Проверка согласия', status: 'stopped',
    strategyConfig: { bot_kind: 'signal', direction: 'short', activation_signals: [] },
  } as unknown as Bot
  const onSubmit = vi.fn()
  const onClose = vi.fn()
  render(<BotForm bot={bot} onClose={onClose} onSubmit={onSubmit} />)
  fireEvent.click(screen.getByRole('button', { name: 'Активация' }))
  const toggle = await screen.findByRole('checkbox', { name: /Автоматически принимать соглашение Bybit/ })
  const dialog = () => screen.queryByRole('dialog', { name: 'Разрешить торговлю акциями и металлами?' })
  fireEvent.click(toggle)
  expect(toggle).not.toBeChecked()
  expect(dialog()).toHaveTextContent('основной аккаунт Bybit и все его субаккаунты')
  expect(screen.getByRole('link', { name: 'Прочитать соглашение Bybit' })).toBeInTheDocument()
  fireEvent.click(within(dialog()!).getByRole('button', { name: 'Отмена' }))
  expect(dialog()).not.toBeInTheDocument()
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(dialog()).not.toBeInTheDocument()
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.click(toggle)
  fireEvent.click(screen.getByRole('button', { name: 'Разрешить' }))
  expect(toggle).toBeChecked()
  expect(dialog()).not.toBeInTheDocument()
  fireEvent.click(toggle)
  expect(toggle).not.toBeChecked()
  expect(dialog()).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    strategyConfig: expect.objectContaining({ auto_agree_bybit_stock_metals: false }),
  })))
})
