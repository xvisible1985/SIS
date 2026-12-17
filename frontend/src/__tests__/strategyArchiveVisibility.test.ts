import { describe, expect, it } from 'vitest'
import { canHideArchivedStrategy } from '../features/strategies/archiveVisibility'

const completed = {
  status: 'stopped' as const,
  archive_candidate: true,
  account_id: 'sis',
  symbol: 'COTIUSDT',
  direction: 'long' as const,
}

describe('terminal archive visibility', () => {
  it('hides a completed strategy after receiving both snapshots for its account', () => {
    expect(canHideArchivedStrategy(completed, 'sis', [], [])).toBe(true)
    expect(canHideArchivedStrategy(completed, null, [], [])).toBe(false)
    expect(canHideArchivedStrategy(completed, 'other', [], [])).toBe(false)
  })

  it('keeps working strategies, stopped templates and strategies with live exposure', () => {
    expect(canHideArchivedStrategy({ ...completed, status: 'active' }, 'sis', [], [])).toBe(false)
    expect(canHideArchivedStrategy({ ...completed, archive_candidate: false }, 'sis', [], [])).toBe(false)
    expect(canHideArchivedStrategy(completed, 'sis', [{ symbol: 'COTIUSDT', side: 'Buy' }], [])).toBe(false)
    expect(canHideArchivedStrategy(completed, 'sis', [], [{ symbol: 'COTIUSDT' }])).toBe(false)
    expect(canHideArchivedStrategy(completed, 'sis', [{ symbol: 'COTIUSDT', side: 'Sell' }], [])).toBe(true)
  })
})