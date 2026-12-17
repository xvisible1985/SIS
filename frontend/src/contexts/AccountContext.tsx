import { createContext, useContext, useState, useCallback, useEffect, useMemo, type ReactNode } from 'react'

import { useAuth } from '../hooks/useAuth'
import { readEquityCache, writeEquityCache } from '../utils/equityCache'
import { useWalletWs } from '../hooks/useWalletWs'
import { getImpersonatingAs } from './ImpersonationContext'

interface AccountContextValue {
  liveEquity: number | null
  equityPending: boolean
  liveEquityChange: { usd: number; pct: number } | null
  publishEquitySnapshot: (id: string, equity: number, change?: { usd: number; pct: number }) => void
  selectedPaperId: string
  setSelectedPaperId: (id: string) => void
  selectedAccountId: string
  setSelectedAccountId: (id: string) => void
}

const AccountContext = createContext<AccountContextValue>({
  liveEquity: null,
  equityPending: false,
  liveEquityChange: null,
  publishEquitySnapshot: () => {},
  selectedPaperId: '', 
  setSelectedPaperId: () => {},
  selectedAccountId: '',
  setSelectedAccountId: () => {},
})

export function useSelectedAccount() {
  return useContext(AccountContext)
}

export function AccountProvider({ children }: { children: ReactNode }) {
  const impersonatedUser = getImpersonatingAs()
  const storageKey = impersonatedUser ? `sis_account_id:${impersonatedUser.id}` : 'sis_account_id:self'
  const paperKey = storageKey + ':paper'
  const [selectedPaperId, setSelectedPaperIdState] = useState(() => localStorage.getItem(paperKey) ?? '')
  const setSelectedPaperId = useCallback((id: string) => {
    setSelectedPaperIdState(id)
    if (id) localStorage.setItem(paperKey, id)
    else localStorage.removeItem(paperKey)
  }, [paperKey])
  const [selectedAccountId, setSelectedAccountIdState] = useState(() => localStorage.getItem(storageKey) ?? '')

  const setSelectedAccountId = useCallback((id: string) => {
    setSelectedAccountIdState(id)
    if (id) localStorage.setItem(storageKey, id)
    else localStorage.removeItem(storageKey)
  }, [storageKey])

  const { token, userId } = useAuth()
  const wallet = useWalletWs(!token || selectedPaperId ? null : selectedAccountId || null, token)
  const [snapshot, setSnapshot] = useState<{ id: string; equity: number; change?: { usd: number; pct: number } } | null>(null)
  const publishEquitySnapshot = useCallback((id: string, equity: number, change?: { usd: number; pct: number }) => {
    if (Number.isFinite(equity)) setSnapshot({ id, equity, change })
  }, [])
  const freshEquity = selectedPaperId ? null : wallet.equity ??
    (snapshot?.id === selectedAccountId ? snapshot.equity : null)
  const cachedEquity = useMemo(() => token && !selectedPaperId
    ? readEquityCache(userId, selectedAccountId) : null, [token, userId, selectedAccountId, selectedPaperId])
  const liveEquity = selectedPaperId ? null : freshEquity ?? cachedEquity
  const equityPending = !selectedPaperId && !!selectedAccountId && freshEquity == null
  useEffect(() => {
    if (freshEquity != null && token) writeEquityCache(userId, selectedAccountId, freshEquity)
  }, [freshEquity, token, userId, selectedAccountId])

  const currentSnapshot = snapshot?.id === selectedAccountId ? snapshot : null
  const baseline = currentSnapshot?.change ? currentSnapshot.equity - currentSnapshot.change.usd : null
  const liveEquityChange = !selectedPaperId && liveEquity != null && baseline != null
    ? { usd: liveEquity - baseline, pct: baseline > 0 ? (liveEquity - baseline) / baseline * 100 : 0 }
    : null
  return (
    <AccountContext.Provider value={{ selectedAccountId, setSelectedAccountId, selectedPaperId, setSelectedPaperId, liveEquity, equityPending, liveEquityChange, publishEquitySnapshot }}>
      {children}
    </AccountContext.Provider>
  )
}
