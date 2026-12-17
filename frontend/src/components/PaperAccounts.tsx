import { BOT_EDITOR_OVERLAY, BOT_EDITOR_PANEL, BotEditorHeader } from '../features/bots/components/BotEditorHeader'
import { BotTypePickerModal } from '../features/bots/components/BotTypePickerModal'
import { BotsPage as BotsPageUI } from '../features/bots/BotsPage'
import type { MyBot } from '../features/bots/ui-types'
import { MyBotCard } from '../features/bots/components/MyBotCard'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import type { Bot } from '../features/bots/types'
import type { BotEvent } from '../hooks/useBotEventsWs'
import { apiClient } from '../api/client'

interface PaperBotEvent {
  id: number
  created_at: string
  kind: 'decision' | 'status'
  message: string
  symbol?: string
}

interface PaperFill {
  id: number
  symbol: string
  action: string
  price: number
  quantity: number
  fee: number
  net_pnl?: number
}

interface BotSettings {
  name: string
  whitelist: string[]
  blacklist: string[]
  entry_percent: number
  move_percent: number
  min_turnover: number
}

const defaultSettings: BotSettings = {
  name: 'AI-Bot', whitelist: [], blacklist: [], entry_percent: 10, move_percent: 0.5, min_turnover: 100000,
}

export interface PaperAccount {
  bot_name: string | null
  bot_settings: Partial<BotSettings>
  id: string
  label: string
  exchange: 'bybit' | 'binance'
  initial_balance: number
  bot_enabled: boolean
  bot_state: { symbol: string; decision: string; realized: number; unrealized: number; drawdown: number; trades: number; wins: number; main_qty: number; hedge_qty: number }
}

export interface PaperTerminalBotsData {
  bots: Bot[]
  events: BotEvent[]
  loading: boolean
  status: ReactNode
  onToggle: () => void
  onEdit: () => void
  setLogOpen: (open: boolean) => void
}

export function PaperAccounts({ botAccountId, renderTerminal }: {
  botAccountId: string
  renderTerminal?: (data: PaperTerminalBotsData) => ReactNode
}) {
  const [dialog, setDialog] = useState<'type' | 'settings' | null>(null)
  const [accounts, setAccounts] = useState<PaperAccount[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [logOpen, setLogOpen] = useState(false)
  const [journal, setJournal] = useState<PaperFill[]>()
  const [events, setEvents] = useState<PaperBotEvent[]>()
  const [logError, setLogError] = useState(false)
  useEffect(() => {
    if (!logOpen || !botAccountId) return
    const controller = new AbortController()
    const base = '/paper-accounts/' + botAccountId
    function refresh() {
      Promise.all([
        apiClient.get<PaperBotEvent[]>(base + '/events', { signal: controller.signal }),
        apiClient.get<PaperFill[]>(base + '/executions', { signal: controller.signal }),
      ]).then(([eventResponse, fillResponse]) => {
        if (controller.signal.aborted) return
        setEvents(eventResponse.data)
        setJournal(fillResponse.data)
        setLogError(false)
      }).catch(() => { if (!controller.signal.aborted) setLogError(true) })
    }
    refresh()
    const timer = window.setInterval(refresh, 10000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [botAccountId, logOpen])

  useEffect(() => {
    const controller = new AbortController()
    const refresh = () => apiClient.get<PaperAccount[]>('/paper-accounts', { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setAccounts(data) })
      .catch(() => { if (!controller.signal.aborted) setError('Не удалось загрузить виртуальные аккаунты') })
    void refresh()
    const timer = window.setInterval(refresh, 15000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [botAccountId])

  async function toggle(account: PaperAccount) {
    setBusy(true)
    setError('')
    try {
      await apiClient.patch(`/paper-accounts/${account.id}/bot`, { enabled: !account.bot_enabled })
      setAccounts(previous => previous.map(item => item.id === account.id ? { ...item, bot_enabled: !account.bot_enabled } : item))
    } catch {
      setError('Не удалось изменить состояние AI-Bot')
    } finally {
      setBusy(false)
    }
  }

  const amount = (value: number) => `${value.toFixed(2)} USDT`
  {
    const account = accounts.find(item => item.id === botAccountId)
    const state = account?.bot_state
    async function save(settings: BotSettings) {
      if (!account) return
      await apiClient.put(`/paper-accounts/${account.id}/bot`, settings)
      setAccounts(previous => previous.map(item => item.id === account.id
        ? { ...item, bot_name: settings.name, bot_settings: settings }
        : item))
      setDialog(null)
    }
    const bot: MyBot | undefined = account?.bot_name && state ? {
      id: account.id, tplId: null, name: account.bot_name,
      description: state.symbol ? state.symbol + ' · ' + state.decision : state.decision || 'Ожидает первого запуска',
      strategy: 'signal', status: account.bot_enabled ? 'running' : 'paused',
      pair: state.symbol, exchange: account.exchange, capital: account.initial_balance,
      started: new Date(0), lev: 1, mode: 'futures',
      symbolsTotal: account.bot_settings.whitelist?.length ? String(account.bot_settings.whitelist.length) : 'все',
      symbolsWithSignal: '—', symbolsLimit: '1',
      approvalStatus: null, activeSecondsAcc: 0, activeSince: null,
      tradesTotal: state.trades, tradesWin: state.wins, netPnlTotal: state.realized,
      sourceAuthor: '', config: {},
    } : undefined
    const openCreate = account && !bot ? () => setDialog('type') : undefined
    const toggleBot = () => { if (account && !busy) void toggle(account) }
    const editBot = () => setDialog('settings')
    const status = error
      ? <p role="alert" className="text-sm text-red-300">{error}</p>
      : !account ? <p className="text-sm text-slate-400">Загрузка ботов…</p> : null
    const renderCard = (bot: MyBot) => state && (
      <MyBotCard
        kindLabel="AI-Bot"
        controlledStatus
        key={bot.id}
        bot={bot}
        onToggle={toggleBot}
        onEdit={editBot}
        onToggleLog={() => setLogOpen(open => !open)}
        logExpanded={logOpen}
        details={<>
          <div className="mx-3 border-t border-white/10 pt-2 text-xs text-slate-400">
            Открытый P&amp;L {amount(state.unrealized)} · Просадка {amount(state.drawdown)}
            {state.symbol && <p>MAIN {state.main_qty} · HEDGE {state.hedge_qty}</p>}
          </div>
          {logOpen && (
            <section aria-label="Лог работы AI-Bot" className="mx-3 my-2 max-h-72 space-y-3 overflow-auto border-t border-white/10 pt-2 text-xs">
              <h3 className="font-semibold text-slate-200">Лог работы AI-Bot</h3>
              {logError && <p role="alert" className="text-rose-300">Не удалось обновить лог.</p>}
              {!events && !logError && <p className="text-slate-400">Загрузка…</p>}
              {events?.length === 0 && <p className="text-slate-400">Новых записей пока нет.</p>}
              <ul className="space-y-1 text-slate-300">
                {events?.map(event => (
                  <li key={event.id}>
                    <time className="mr-2 text-slate-500" dateTime={event.created_at}>{new Date(event.created_at).toLocaleString('ru-RU')}</time>
                    {event.symbol && <strong className="mr-1">{event.symbol}</strong>}{event.message}
                  </li>
                ))}
              </ul>
              {journal && journal.length > 0 && <>
                <h4 className="font-semibold text-slate-200">Исполнения</h4>
                <ul className="space-y-1 text-slate-300">{journal.map(fill => (
                  <li key={fill.id}>{fill.symbol} · {fill.action} · {fill.quantity.toPrecision(5)} @ {fill.price} · комиссия {amount(fill.fee)}{fill.net_pnl != null ? ' · итог ' + amount(fill.net_pnl) : ''}</li>
                ))}</ul>
              </>}
            </section>
          )}
        </>}
      />
    )
    return (
      <>
        {renderTerminal ? renderTerminal({
          bots: bot && account && state ? [{
            id: bot.id, name: bot.name, description: bot.description, ownerId: '', ownerName: '',
            isOwn: true, isPublic: false, isOfficial: false, isFork: false, sourceBotId: null,
            status: account.bot_enabled ? 'active' : 'stopped', accountId: account.id,
            symbolWhitelist: account.bot_settings.whitelist ?? [], symbolBlacklist: account.bot_settings.blacklist ?? [],
            triggers: [], strategyConfig: { symbol: state.symbol || undefined },
            maxStrategies: 1, maxLongStrategies: 1, maxShortStrategies: 1, maxMarginUsdt: 0,
            maxSymConsecutiveRuns: 0, activeStrategiesCount: state.main_qty || state.hedge_qty ? 1 : 0,
            deployCount: 0, createdAt: new Date(0), autoMode: account.bot_enabled,
            activeSecondsAcc: 0, activeSince: null, approvalStatus: null,
          }] : [],
          events: (events ?? []).map((event): BotEvent => ({
            created_at: event.created_at, level: 'info',
            category: event.kind === 'status' ? 'user' : 'tick', message: event.message,
          })),
          loading: !account && !error, status, onToggle: toggleBot, onEdit: editBot, setLogOpen,
        }) : (
          <BotsPageUI
            myBots={bot ? [bot] : []}
            onCreateBot={openCreate}
            onToggleBot={toggleBot}
            onEditBot={editBot}
            renderCard={renderCard}
            status={status}
          />
        )}
        {dialog === 'type' && account && (
          <BotTypePickerModal onSelectAI={() => setDialog('settings')} onClose={() => setDialog(null)} />
        )}
        {dialog === 'settings' && account && (
          <div className={BOT_EDITOR_OVERLAY}>
            <div role="dialog" aria-modal="true" aria-labelledby="paper-bot-dialog" className={BOT_EDITOR_PANEL}>
              <BotEditorHeader title="Настройки AI-Bot" titleId="paper-bot-dialog"
                subtitle={account.bot_name ?? 'Новый торговый бот'} onClose={() => setDialog(null)} />
              <div className="min-h-0 flex-1 overflow-auto p-5">
                <PaperBotForm settings={account.bot_settings} onSave={save} />
              </div>
            </div>
          </div>
        )}
      </>
    )
  }
}
function PaperBotForm({ settings, onSave }: { settings: Partial<BotSettings>; onSave: (settings: BotSettings) => Promise<void> }) {
  const [draft, setDraft] = useState(() => ({
    ...defaultSettings, ...settings,
    entry_percent: settings.entry_percent || defaultSettings.entry_percent,
    move_percent: settings.entry_percent ? settings.move_percent ?? defaultSettings.move_percent : defaultSettings.move_percent,
    min_turnover: settings.entry_percent ? settings.min_turnover ?? defaultSettings.min_turnover : defaultSettings.min_turnover,
  }))
  const [whitelist, setWhitelist] = useState((settings.whitelist ?? []).join(', '))
  const [blacklist, setBlacklist] = useState((settings.blacklist ?? []).join(', '))
  const [all, setAll] = useState(!whitelist)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const field = 'rounded border border-white/10 bg-slate-950 px-3 py-2'
  const symbols = (value: string) => [...new Set(value.toUpperCase().split(/[,\s]+/).filter(Boolean))]
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await onSave({ ...draft, name: draft.name.trim(), whitelist: all ? [] : symbols(whitelist), blacklist: symbols(blacklist) })
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Не удалось сохранить бота')
    } finally { setBusy(false) }
  }
  return (
    <form onSubmit={submit} className="grid gap-3 text-sm">
      <label className="grid gap-1">Название<input required maxLength={80} className={field} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
      <label className="grid gap-1">Монеты<select className={field} value={all ? 'all' : 'selected'} onChange={e => setAll(e.target.value === 'all')}><option value="all">Все монеты</option><option value="selected">Выбранные монеты</option></select></label>
      {!all && <label className="grid gap-1">Список монет или масок<input required className={field} placeholder="BTCUSDT, ETH*" value={whitelist} onChange={e => setWhitelist(e.target.value)} /></label>}
      <label className="grid gap-1">Исключения<input className={field} placeholder="Например, BTCUSDT" value={blacklist} onChange={e => setBlacklist(e.target.value)} /></label>
      {([
        ['entry_percent', 'Размер входа, % баланса', 1, 50, 0.1],
        ['move_percent', 'Минимальный рост часовой свечи, %', 0, 100, 0.1],
        ['min_turnover', 'Минимальный оборот свечи, USDT', 0, 1e12, 1],
      ] as const).map(([key, label, min, max, step]) => (
        <label key={key} className="grid gap-1">{label}<input type="number" required min={min} max={max} step={step} className={field} value={draft[key]} onChange={e => setDraft({ ...draft, [key]: Number(e.target.value) })} /></label>
      ))}
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <button type="submit" disabled={busy || !draft.name.trim() || (!all && !symbols(whitelist).length)} className="rounded bg-blue-600 p-2 text-white disabled:opacity-40">{busy ? 'Сохранение…' : 'Сохранить'}</button>
    </form>
  )
}
