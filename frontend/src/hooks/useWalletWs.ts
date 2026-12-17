import { useEffect, useRef, useState, useCallback } from 'react'

interface WalletState {
  equity: number | null
  available: number | null
}

export function useWalletWs(accountId: string | null, authToken: string | null): WalletState {
  const [state, setState] = useState<{ accountId: string | null; wallet: WalletState }>({
    accountId: null, wallet: { equity: null, available: null },
  })
  const wsRef = useRef<WebSocket | null>(null)
  const reconnectRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const unmountedRef = useRef(false)

  const connect = useCallback(() => {
    if (!accountId || !authToken || unmountedRef.current) return

    if (wsRef.current) {
      const old = wsRef.current
      old.onopen = null
      old.onmessage = null
      old.onerror = null
      old.onclose = null
      old.close()
      wsRef.current = null
    }

    const token = authToken ?? ''
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/ws/trader/positions?token=${encodeURIComponent(token)}&account_id=${encodeURIComponent(accountId)}&wallet_refresh=1`

    const ws = new WebSocket(url)
    wsRef.current = ws

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data as string)
        if (msg.type === 'wallet') {
          if (wsRef.current !== ws) return
          setState(prev => {
            const old = prev.accountId === accountId ? prev.wallet : { equity: null, available: null }
            return { accountId, wallet: {
              equity: Number.isFinite(msg.equity) ? msg.equity : old.equity,
              available: Number.isFinite(msg.availableBalance) ? msg.availableBalance : old.available,
            } }
          })
        }
      } catch { /* ignore */ }
    }

    ws.onclose = () => {
      if (unmountedRef.current) return
      reconnectRef.current = setTimeout(connect, 5000)
    }

    ws.onerror = () => {
      ws.close()
    }
  }, [accountId, authToken])

  useEffect(() => {
    unmountedRef.current = false
    setState({ accountId: null, wallet: { equity: null, available: null } })
    connect()
    return () => {
      unmountedRef.current = true
      if (reconnectRef.current) clearTimeout(reconnectRef.current)
      if (wsRef.current) {
        wsRef.current.onopen = null
        wsRef.current.onmessage = null
        wsRef.current.onerror = null
        wsRef.current.onclose = null
        wsRef.current.close()
        wsRef.current = null
      }
    }
  }, [connect])

  return state.accountId === accountId ? state.wallet : { equity: null, available: null }
}
