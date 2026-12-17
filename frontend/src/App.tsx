import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider } from './hooks/useAuth'
import { AccountProvider, useSelectedAccount } from './contexts/AccountContext'
import type { ReactNode } from 'react'
import { ProtectedRoute, AdminRoute } from './components/ProtectedRoute'
import { Layout } from './components/Layout'
import { AuthPage } from './pages/AuthPage'
import { DashboardPage } from './pages/DashboardPage'
import { RecentTradesPage } from './pages/RecentTradesPage'
import { SignalBuilderPage } from './pages/SignalBuilderPage'
import { BacktestPage } from './pages/BacktestPage'
import { OptimizerPage } from './pages/OptimizerPage'
import { WebhooksPage } from './pages/WebhooksPage'
import { AccountsPage } from './pages/AccountsPage'
import { TerminalPage } from './pages/TerminalPage'
import { StrategyArchivePage } from './pages/StrategyArchivePage'
import { SignalsPage } from './pages/SignalsPage'
import { AdminPage }   from './pages/AdminPage'
import { SignalChartPage } from './pages/SignalChartPage'
import { AccountPage } from './pages/AccountPage'
import { BotsPage } from './pages/BotsPage'
import { TradeHistoryPage } from './pages/TradeHistoryPage'
import { BalancesPage } from './pages/BalancesPage'
import { PaymentsPage } from './pages/PaymentsPage'
import { HelpPage } from './pages/HelpPage'
import { WelcomePage } from './pages/WelcomePage'
import { QuickStartPage } from './pages/QuickStartPage'

// Landing route: phones (below Tailwind's md breakpoint) open the terminal, desktop keeps
// the dashboard. The dashboard stays reachable at /dashboard (bottom nav / sidebar link).
function HomeRoute() {
  const isMobile = window.matchMedia('(max-width: 767px)').matches
  return isMobile ? <Navigate to="/terminal" replace /> : <DashboardPage />
}

function AccountScopedLayout({ children }: { children: ReactNode }) {
  const { selectedAccountId, selectedPaperId } = useSelectedAccount()
  return <Layout key={selectedPaperId || selectedAccountId || 'no-account'}>{children}</Layout>
}

export default function App() {
  return (
    <AuthProvider>
      <AccountProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<AuthPage defaultTab="login" />} />
          <Route path="/register" element={<AuthPage defaultTab="register" />} />
          {/* /welcome is now inside Layout so the sidebar is always visible */}
          <Route
            path="/*"
            element={
              <ProtectedRoute>
                <AccountScopedLayout>
                  <Routes>
                    <Route path="" element={<HomeRoute />} />
                    <Route path="dashboard" element={<DashboardPage />} />
                    <Route path="dashboard/trades" element={<RecentTradesPage />} />
                    <Route path="welcome" element={<WelcomePage />} />
                    <Route path="quick-start" element={<QuickStartPage />} />
                    <Route path="signals/new" element={<SignalBuilderPage />} />
                    <Route path="signals/:id/edit" element={<SignalBuilderPage />} />
                    <Route path="signals/:id/backtest" element={<BacktestPage />} />
                    <Route path="signals/:id/optimize" element={<OptimizerPage />} />
                    <Route path="terminal" element={<TerminalPage />} />
                    <Route path="terminal/archive" element={<StrategyArchivePage />} />
                    <Route path="signals" element={<SignalsPage />} />
                    <Route path="bots" element={<BotsPage />} />
                    <Route path="trade-history" element={<TradeHistoryPage />} />
                    <Route path="webhooks" element={<WebhooksPage />} />
                    <Route path="accounts" element={<AccountsPage />} />
                    <Route path="admin"    element={<AdminRoute><AdminPage /></AdminRoute>} />
                    <Route path="signal-chart" element={<SignalChartPage />} />
                    <Route path="account" element={<AccountPage />} />
                    <Route path="balances" element={<BalancesPage />} />
                    <Route path="payments" element={<PaymentsPage />} />
                    <Route path="help" element={<HelpPage />} />
                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Routes>
                </AccountScopedLayout>
              </ProtectedRoute>
            }
          />
        </Routes>
      </BrowserRouter>
      </AccountProvider>
    </AuthProvider>
  )
}
