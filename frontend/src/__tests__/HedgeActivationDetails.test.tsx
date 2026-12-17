import { render, screen } from '@testing-library/react'
import { expect, test } from 'vitest'
import { HedgeActivationCheckView } from '../features/bots/components/HedgeActivationDetails'
import type { HedgeActivationCheck } from '../types'

const check: HedgeActivationCheck = {
  symbol: 'BTCUSDT',
  main_direction: 'long',
  hedge_direction: 'short',
  checked_at: '2026-11-23T13:00:00Z',
  result: 'waiting_signal',
  threshold_result: 'met',
  threshold_type: 1,
  threshold: -2,
  actual: -2.4,
  unit: '%',
  signals: [{ name: 'st-flip', timeframe: '15' }],
  required_signal: 'sell',
  signal_state: 'neutral',
}

test('distinguishes a pending signal from a passed activation threshold', () => {
  render(<HedgeActivationCheckView check={check} />)
  expect(screen.getByText('Сигнал активации не подтверждён')).toBeTruthy()
  expect(screen.getByText(/Порог достигнут/)).toBeTruthy()
  expect(screen.getByText(/Нейтрально · нужен Sell/)).toBeTruthy()
})

test('shows the evaluated signal in the historical pair snapshot', () => {
  render(<HedgeActivationCheckView check={{ ...check, result: 'activated', signal_state: 'sell' }} historical />)
  expect(screen.getByText('При активации хеджа')).toBeTruthy()
  expect(screen.getByText(/Sell · подтверждён/)).toBeTruthy()
  expect(screen.queryByText('Сигнал активации не подтверждён')).toBeNull()
})
