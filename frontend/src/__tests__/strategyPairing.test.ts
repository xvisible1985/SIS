import { describe, expect, it } from 'vitest'
import { resolveDirectPair, type DirectHedgeLink } from '../utils/strategyPairing'

describe('resolveDirectPair', () => {
  it('uses the hedge-to-main link as the role source for paused botless strategies', () => {
    const main: DirectHedgeLink & {
      direction: string
      status: string
      bot_id: null
    } = {
      id: 'main-long',
      direction: 'long',
      status: 'paused',
      bot_id: null,
      hedged_strategy_id: null,
    }
    const hedge: DirectHedgeLink & {
      direction: string
      status: string
      bot_id: null
    } = {
      id: 'hedge-short',
      direction: 'short',
      status: 'paused',
      bot_id: null,
      hedged_strategy_id: main.id,
    }

    expect(resolveDirectPair(hedge, main)).toEqual({ main, hedge })
  })

  it('returns no pair when the linked strategy is not the supplied partner', () => {
    const hedge: DirectHedgeLink = { id: 'hedge-short', hedged_strategy_id: 'main-long' }
    const unrelated: DirectHedgeLink = { id: 'other-long', hedged_strategy_id: null }

    expect(resolveDirectPair(hedge, unrelated)).toBeNull()
  })
})
