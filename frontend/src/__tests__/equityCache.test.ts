import { beforeEach, describe, expect, it } from 'vitest'
import { readEquityCache, writeEquityCache } from '../utils/equityCache'

describe('equity refresh cache', () => {
  beforeEach(() => sessionStorage.clear())
  it('restores the last confirmed value only for the same user and account', () => {
    writeEquityCache('user1', 'account1', 76.41, sessionStorage, 1000)
    expect(readEquityCache('user1', 'account1', sessionStorage, 1100)).toBe(76.41)
    expect(readEquityCache('user2', 'account1', sessionStorage, 1100)).toBeNull()
    expect(readEquityCache('user1', 'account2', sessionStorage, 1100)).toBeNull()
  })
  it('expires old values and preserves a legitimate zero', () => {
    writeEquityCache('user1', 'account1', 0, sessionStorage, 1000)
    expect(readEquityCache('user1', 'account1', sessionStorage, 1100)).toBe(0)
    expect(readEquityCache('user1', 'account1', sessionStorage, 301001)).toBeNull()
  })
})
