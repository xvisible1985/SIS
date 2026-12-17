import { useEffect, useState } from 'react'
import { listAccounts } from '../api/accounts'
import type { ExchangeAccount } from '../types'

export function useExchangeAccounts() {
  const [accounts, setAccounts] = useState<ExchangeAccount[]>([])
  useEffect(() => {
    let cancelled = false
    let revision = 0
    function load() {
      const current = ++revision
      listAccounts().then(items => {
        if (!cancelled && current === revision && Array.isArray(items)) setAccounts(items)
      }).catch(() => {})
    }
    load()
    window.addEventListener('accounts-changed', load)
    return () => { cancelled = true; window.removeEventListener('accounts-changed', load) }
  }, [])
  return accounts
}

export function exchangeAccountLabel(accounts: ExchangeAccount[], accountId?: string | null) {
  if (!accountId) return 'Аккаунт не выбран'
  const account = accounts.find(item => item.id === accountId)
  if (!account) return accountId
  const exchange = account.exchange === 'bybit' ? 'Bybit' : account.exchange === 'binance' ? 'Binance' : account.exchange
  return account.label && account.label !== exchange ? `${account.label} · ${exchange}` : exchange
}
