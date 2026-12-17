import type { ActiveOrder, Position, Strategy } from '../../types'

export function canHideArchivedStrategy(
  strategy: Pick<Strategy, 'status' | 'archive_candidate' | 'account_id' | 'symbol' | 'direction'>,
  snapshotAccountId: string | null,
  positions: Pick<Position, 'symbol' | 'side'>[],
  orders: Pick<ActiveOrder, 'symbol'>[],
) {
  if (strategy.status !== 'stopped' || !strategy.archive_candidate || strategy.account_id !== snapshotAccountId) return false
  const side = strategy.direction === 'long' ? 'Buy' : 'Sell'
  return !positions.some(position => position.symbol === strategy.symbol && (strategy.direction === 'both' || position.side === side))
    && !orders.some(order => order.symbol === strategy.symbol)
}
