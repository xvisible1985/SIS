import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { PaperStrategyCards } from '../components/PaperStrategyCards'
import type { Position } from '../types'

const main: Position & { source: string } = {
  symbol: 'ETHUSDT', source: 'AI-Bot', side: 'Buy', size: '0.1', sizeUsdt: 170,
  entryPrice: '1710', markPrice: '1700', liqPrice: '', unrealisedPnl: '-1',
  unrealisedPnlPct: '-0.58', leverage: '1', positionIdx: 1, category: 'linear',
}

it('shows an active AI strategy and pairs it only when the hedge opens', () => {
  const onSelect = vi.fn()
  const { rerender } = render(<MemoryRouter><PaperStrategyCards positions={[main]} selectedSymbol="ETHUSDT" onSelect={onSelect} /></MemoryRouter>)
  const single = screen.getByText('ETHUSDT')
  expect(screen.getByText('Объём')).toBeInTheDocument()
  expect(screen.queryByText('MAIN')).not.toBeInTheDocument()
  fireEvent.click(single)
  expect(screen.getByText('Объём')).toBeInTheDocument()
  expect(onSelect).toHaveBeenCalledWith('ETHUSDT')
  expect(screen.queryByText('HEDGE')).not.toBeInTheDocument()
  const hedge = { ...main, positionIdx: 2, side: 'Sell' as const }
  rerender(<MemoryRouter><PaperStrategyCards positions={[main, hedge]} selectedSymbol="ETHUSDT" onSelect={onSelect} /></MemoryRouter>)
  expect(screen.getByTitle('Меню')).toBeInTheDocument()
  expect(screen.getByText('Hedge')).toBeInTheDocument()
  onSelect.mockClear()
  fireEvent.click(screen.getByText('Hedge'))
  expect(onSelect).toHaveBeenCalledWith('ETHUSDT')
  rerender(<MemoryRouter><PaperStrategyCards positions={[{ ...main, source: 'Ручной' }]} selectedSymbol="ETHUSDT" onSelect={onSelect} /></MemoryRouter>)
  expect(screen.queryByText('ETHUSDT')).not.toBeInTheDocument()
})