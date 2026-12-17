import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import '../index.css'
import { AuthProvider } from '../hooks/useAuth'
import { AccountProvider } from '../contexts/AccountContext'
import { Layout } from '../components/Layout'
import { TerminalPage } from '../pages/TerminalPage'
import { installDemoTransport } from './transport'
import { DemoGuide } from './Guide'

installDemoTransport()
document.documentElement.classList.add('dark')
for (const [key, value] of Object.entries({
  token: 'local-demo', userId: 'alex', email: 'alex@example.com', isAdmin: 'false',
  sis_account_id: 'orion-futures', t_right: 'strategies', t_bottom: 'positions',
  t_sel: 'a1000000-demo',
})) localStorage.setItem(key, value)

createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={['/terminal?symbol=BTCUSDT&tf=60']}>
    <AuthProvider><AccountProvider><div className="demo-page"><div className="demo-terminal"><Layout><TerminalPage /></Layout></div><DemoGuide /></div></AccountProvider></AuthProvider>
  </MemoryRouter>,
)
