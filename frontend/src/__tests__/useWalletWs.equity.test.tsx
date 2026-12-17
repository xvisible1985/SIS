import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWalletWs } from '../hooks/useWalletWs'

class TestSocket {
  static sockets: TestSocket[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onopen: (() => void) | null = null
  closed = false
  constructor(public url: string) { TestSocket.sockets.push(this) }
  close() { this.closed = true }
  wallet(equity: number) {
    this.onmessage?.({ data: JSON.stringify({ type: 'wallet', equity }) })
  }
}

describe('live wallet equity', () => {
  beforeEach(() => {
    TestSocket.sockets = []
    vi.stubGlobal('WebSocket', TestSocket)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('uses wallet updates and clears the previous account immediately on switch', () => {
    const { result, rerender, unmount } = renderHook(
      ({ id }) => useWalletWs(id, 'test-token'), { initialProps: { id: 'first' } },
    )
    const first = TestSocket.sockets[0]
    expect(first.url).toContain('wallet_refresh=1')
    act(() => first.wallet(76.41))
    expect(result.current.equity).toBe(76.41)
    rerender({ id: 'second' })
    expect(result.current.equity).toBeNull()
    expect(first.closed).toBe(true)
    act(() => TestSocket.sockets[1].wallet(99))
    expect(result.current.equity).toBe(99)
    unmount()
    expect(TestSocket.sockets[1].closed).toBe(true)
  })

  it('does not connect without authentication or a live account', () => {
    renderHook(() => useWalletWs(null, 'test-token'))
    expect(TestSocket.sockets).toHaveLength(0)
  })
})
