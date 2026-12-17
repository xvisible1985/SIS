import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { useTheme } from '../hooks/useTheme'
import { listAccounts, getAccountBalance, getAccountPositions, isServerUnavailable } from '../api/accounts'
import { apiClient } from '../api/client'
import type { PaperAccount } from './PaperAccounts'
import { getProfile } from '../api/account'
import { Sidebar } from './Sidebar'
import { MobileNav } from './MobileNav'
import { DepositModal } from './DepositModal'
import { AdminUserPickerBar } from './AdminUserPickerBar'
import { useSelectedAccount } from '../contexts/AccountContext'
import { isImpersonating } from '../contexts/ImpersonationContext'
import type { ExchangeAccount } from '../types'
import { useState, useEffect, type ReactNode } from 'react'

export function Layout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const { logout, email, isAdmin } = useAuth()
  const navigate = useNavigate()
  const { theme, toggle } = useTheme()

  const { selectedAccountId, setSelectedAccountId, selectedPaperId, setSelectedPaperId, liveEquity, equityPending, publishEquitySnapshot } = useSelectedAccount()
  const [paperAccounts, setPaperAccounts] = useState<PaperAccount[]>([])
  const paper = paperAccounts.find(account => account.id === selectedPaperId)
  const [paperLedger, setPaperLedger] = useState<{ id: string; balance: number }>()
  useEffect(() => {
    if (!selectedPaperId) return
    const controller = new AbortController()
    const refresh = () => apiClient.get<{ deposit: number; realized: number }>(
      '/paper-accounts/' + encodeURIComponent(selectedPaperId) + '/trading', { signal: controller.signal },
    ).then(({ data }) => {
      if (!controller.signal.aborted) setPaperLedger({ id: selectedPaperId, balance: data.deposit + data.realized })
    }).catch(() => {})
    void refresh()
    const timer = window.setInterval(refresh, 15_000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [selectedPaperId])
  useEffect(() => {
    const controller = new AbortController()
    const refresh = () => apiClient.get<PaperAccount[]>('/paper-accounts', { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setPaperAccounts(data) })
      .catch(() => {})
    void refresh()
    const timer = window.setInterval(refresh, 15000)
    window.addEventListener('paper-accounts-changed', refresh)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('paper-accounts-changed', refresh)
    }
  }, [])
  const [accounts, setAccounts] = useState<ExchangeAccount[]>([])
  const [serverUnavailable, setServerUnavailable] = useState(false)
  const [pnl24h, setPnl24h] = useState({ percent: 0, usd: 0 })
  const [has24hData, setHas24hData] = useState(false)
  const [novabotBalance, setNovabotBalance] = useState(0)
  const [depositOpen, setDepositOpen] = useState(false)

  // Show admin bar when user is admin OR when in impersonation mode
  const showAdminBar = isAdmin || isImpersonating()

  function loadAccounts() {
    listAccounts().then(accs => {
      const active = accs.filter(a => a.is_active)
      setAccounts(active)
      setHasAccounts(accs.length > 0)
      setSelectedAccountId(
        active.find(a => a.id === selectedAccountId)
          ? selectedAccountId
          : active[0]?.id ?? ''
      )
    }).catch(() => {})
  }

  useEffect(() => {
    loadAccounts()
    window.addEventListener('accounts-changed', loadAccounts)
    return () => window.removeEventListener('accounts-changed', loadAccounts)
  }, [])

  useEffect(() => {
    getProfile().then(p => {
      if (p.novabot_balance != null) setNovabotBalance(p.novabot_balance)
    }).catch(() => {})
  }, [])

  useEffect(() => {
    if (!selectedAccountId || selectedPaperId) return
    let cancelled = false
    let retry: ReturnType<typeof setTimeout> | undefined
    setServerUnavailable(false)

    const load = () => Promise.all([
      getAccountBalance(selectedAccountId),
      getAccountPositions(selectedAccountId),
    ]).then(([balanceRes, posRes]) => {
      if (cancelled) return
      // Proxy layer down: say so instead of showing a zero balance, and keep retrying until
      // the exchange is reachable again.
      const down = isServerUnavailable(balanceRes)
      setServerUnavailable(down)
      if (down) retry = setTimeout(load, 15000)
      if (balanceRes.ok && balanceRes.equity != null) {
        publishEquitySnapshot(selectedAccountId, balanceRes.equity,
          balanceRes.equity_change_usd != null && balanceRes.equity_change_percent != null
            ? { usd: balanceRes.equity_change_usd, pct: balanceRes.equity_change_percent } : undefined)
        if (balanceRes.equity_change_percent != null && balanceRes.equity_change_usd != null) {
          setPnl24h({ percent: balanceRes.equity_change_percent, usd: balanceRes.equity_change_usd })
          setHas24hData(true)
        } else {
          const positions = posRes.ok ? (posRes.positions ?? []) : []
          const totalPnl = positions.reduce((sum, p) => sum + parseFloat(p.unrealisedPnl || '0'), 0)
          const pct = balanceRes.equity > 0 ? (totalPnl / balanceRes.equity) * 100 : 0
          setPnl24h({ percent: pct, usd: totalPnl })
          setHas24hData(false)
        }
      }
    }).catch(() => {
      // gateway itself unreachable / 5xx: equally "server unavailable", never a silent zero
      if (cancelled) return
      setServerUnavailable(true)
      retry = setTimeout(load, 15000)
    })

    load()
    return () => { cancelled = true; if (retry) clearTimeout(retry) }
  }, [selectedAccountId, selectedPaperId, publishEquitySnapshot])

  useEffect(() => {
    if (liveEquity != null) setServerUnavailable(false)
  }, [liveEquity])

  const selectedAccount = accounts.find(a => a.id === selectedAccountId)

  const userEmail = email ?? ''
  const userName = userEmail.split('@')[0] ?? ''
  const userInitials = userName.slice(0, 2).toUpperCase() || '??'

  function handleLogout() {
    logout()
    navigate('/login')
  }

  void theme; void toggle; void pathname

  return (
    <div className="flex h-screen bg-[#0a0d14]">
      <div className="hidden h-full md:flex">
        <Sidebar
          version="v0.1.0"
          account={selectedPaperId ? {
            exchangeBadge: paper?.exchange[0]?.toUpperCase() ?? '?',
            name: paper?.label ?? 'Аккаунт',
            exchange: paper?.exchange ?? '',
            status: 'виртуальный',
          } : selectedAccount
            ? {
                exchangeBadge: selectedAccount.exchange[0]?.toUpperCase() ?? 'B',
                name: selectedAccount.label,
                exchange: selectedAccount.exchange,
                status: selectedAccount.is_active ? 'подключено' : 'отключено',
                riskPaused: !!selectedAccount.risk_paused,
                riskWarning: !selectedAccount.risk_paused
                  && selectedAccount.current_mm_rate_pct != null
                  && selectedAccount.current_mm_rate_pct >= selectedAccount.margin_warn_pct,
              }
            : { exchangeBadge: '?', name: 'Нет аккаунта', exchange: 'Bybit', status: 'отключено' }
          }
          pickerAccounts={[...accounts.map(a => ({
            id: a.id,
            exchangeBadge: a.exchange[0]?.toUpperCase() ?? '?',
            name: a.label,
            exchange: a.exchange,
          })), ...paperAccounts.map(a => ({
            id: a.id, exchangeBadge: 'B', name: a.label, exchange: a.exchange, virtual: true,
          }))]}
          selectedAccountId={selectedPaperId || selectedAccountId}
          equity={selectedPaperId
            ? (paperLedger?.id === selectedPaperId ? paperLedger.balance : (paper?.initial_balance ?? 0) + (paper?.bot_state.realized ?? 0)) + (paper?.bot_state.unrealized ?? 0)
            : liveEquity}
          equityPending={!selectedPaperId && equityPending}
          serverUnavailable={!selectedPaperId && serverUnavailable}
          pnl24h={selectedPaperId ? {
            usd: paper?.bot_state.unrealized ?? 0,
            percent: paper && paper.initial_balance > 0 ? 100 * paper.bot_state.unrealized / paper.initial_balance : 0,
          } : pnl24h}
          has24hData={!selectedPaperId && has24hData}
          spark={[0, 0]}
          novabotBalance={novabotBalance}
          user={{ initials: userInitials, name: userName, email: userEmail }}
          noActiveAccounts={accounts.length + paperAccounts.length === 0}
          counters={{ accounts: accounts.length }}
          isAdmin={isAdmin}
          onSelectAccount={(id) => {
            if (paperAccounts.some(account => account.id === id)) setSelectedPaperId(id)
            else { setSelectedPaperId(''); setSelectedAccountId(id) }
          }}
          onTopUp={() => setDepositOpen(true)}
          onOpenSettings={() => navigate('/account')}
          onLogout={handleLogout}
        />
      </div>
      <MobileNav isAdmin={isAdmin} onLogout={handleLogout} onOpenSettings={() => navigate('/account')} />
      <DepositModal open={depositOpen} onClose={() => setDepositOpen(false)} />

      {/* Right column: admin bar (all pages for admins/impersonation) + page content */}
      <div className="flex flex-1 flex-col min-w-0 h-full">
        {showAdminBar && <AdminUserPickerBar />}
        {hasAccounts === false && ['/', '/dashboard', '/terminal'].includes(pathname) && (
          <section aria-label="Первый запуск" className="mx-3 mt-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-500/25 bg-blue-500/10 px-3 py-1 md:mx-6">
            <p className="text-sm dark:text-slate-200">Подключите биржевой аккаунт, чтобы настроить первого бота.</p>
            <Link to="/quick-start" className="inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-semibold text-blue-700 hover:bg-blue-500/10 dark:text-blue-300">
              Начать настройку
            </Link>
          </section>
        )}
        <main className={
          pathname === '/terminal' || pathname === '/signal-chart'
            ? 'flex-1 h-full overflow-hidden dark:text-gray-100 min-h-0'
            : 'flex-1 overflow-auto pb-16 dark:text-gray-100 md:pb-0 p-4 md:p-6'
        }>
          {children}
        </main>
      </div>
    </div>
  )
}
