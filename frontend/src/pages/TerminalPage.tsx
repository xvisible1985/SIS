import { PaperStrategyCards } from '../components/PaperStrategyCards'
import { PaperAccounts, type PaperTerminalBotsData } from '../components/PaperAccounts'
import { usePaperTerminal } from '../hooks/terminal/usePaperTerminal'
import { canHideArchivedStrategy } from '../features/strategies/archiveVisibility'
import type { DebugEvent } from '../hooks/terminal/useDebugEventsWs'
import { HedgeActivationDetails } from '../features/bots/components/HedgeActivationDetails'
import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useSearchParams, Link } from 'react-router-dom'
import { Chart, selectStructureChartTrades, type ChartOverlaySettings } from '../components/terminal/Chart'
import { Orderbook } from '../components/terminal/Orderbook'
import { OrderForm } from '../components/terminal/OrderForm'
import { PositionsTable } from '../components/terminal/PositionsTable'
import { OrdersTable } from '../components/terminal/OrdersTable'
import { HistoryTable } from '../components/terminal/HistoryTable'
import { ExecutionsTable } from '../components/terminal/ExecutionsTable'
import { TradeLog } from '../components/terminal/TradeLog'
import { PnlTable } from '../components/terminal/PnlTable'
import { DebugLogTab } from '../components/terminal/DebugLogTab'
import { GridForm } from '../components/terminal/GridForm'
import { CoinPicker } from '../components/common/CoinPicker'
import { usePositionsWs } from '../hooks/terminal/usePositionsWs'
import { useCandles } from '../hooks/terminal/useCandles'
import { useOrderbook } from '../hooks/terminal/useOrderbook'
import { useTickerPrices } from '../hooks/terminal/useTickerPrices'
import { listAccounts } from '../api/accounts'
import { useSelectedAccount } from '../contexts/AccountContext'
import { listStrategies, getStrategyState, setStrategyStatus, deleteStrategy, detachFromBot } from '../api/strategies'
import { listExecutions, placeOrder } from '../api/trader'
import { StrategyCard } from '../components/strategies/StrategyCard'
import { BindToBotModal } from '../components/strategies/BindToBotModal'
import { TAKER_FEE } from '../components/common/ClosePositionModal'
import { HedgePairCard } from '../components/strategies/HedgePairCard'
import { StrategyModal } from '../components/strategies/StrategyModal'
import { useBots } from '../features/bots/api'
import { useAuth } from '../hooks/useAuth'
import { useBotSignalCounts } from '../hooks/useBotSignalCounts'
import { useBotEventsWs, type BotEventCategory, type BotEvent } from '../hooks/useBotEventsWs'
import { BotForm } from '../features/bots/components/BotForm'
import { HedgeBotForm } from '../features/bots/components/HedgeBotForm'
import { MatrixBotForm } from '../features/bots/components/MatrixBotForm'
import { MultiBotForm } from '../features/bots/components/MultiBotForm'
import { BotScanModal } from '../features/bots/components/BotScanModal'
import { getBotKindMeta } from '../features/bots/botKindMeta'
import { TrendingUp, Search, Shield, Layers, GitMerge } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { Bot, BotKind, BotAction } from '../features/bots/types'
import type { Strategy, ExchangeAccount, ActiveOrder, Position, ChartExecution, StrategyLevel, MatrixRelativePreview, WsMsg } from '../types'
import { RecentEventsModal } from '../components/terminal/RecentEventsModal'
import { resolveDirectPair } from '../utils/strategyPairing'

const KIND_ICONS: Record<BotKind, LucideIcon> = {
  signal: TrendingUp,
  parser: Search,
  hedge:  Shield,
  matrix: Layers,
  multi:  GitMerge,
}

let _cachedSymbol = localStorage.getItem('t_symbol') ?? 'BTCUSDT'
let _cachedTf = localStorage.getItem('t_tf') ?? '60'

const TIMEFRAMES = [
  { label: '1м', value: '1' },
  { label: '5м', value: '5' },
  { label: '15м', value: '15' },
  { label: '1ч', value: '60' },
  { label: '4ч', value: '240' },
  { label: '1д', value: 'D' },
]

type BottomTab = 'positions' | 'orders' | 'history' | 'executions' | 'log' | 'pnl' | 'debug'
type RightTab = 'manual' | 'strategies' | 'bots'
type MobileTab = 'positions' | 'orders' | 'strategies' | 'trade' | 'bots'

const STATUS_ORDER: Record<string, number> = { active: 0, finishing: 1, stopped: 2 }
function sortStrategies<T extends { status: string; symbol: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const sd = (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9)
    return sd !== 0 ? sd : a.symbol.localeCompare(b.symbol)
  })
}

const DEFAULT_CHART_SETTINGS: ChartOverlaySettings = {
  showPositions: true,
  showPlacedOrders: true,
  showTakenOrders: true,
  showTakeProfit: true,
  showStopLoss: true,
  bothDirections: true,
  showSafeZone: true,
  showSLMarkers: true,
}

function Toggle({ on }: { on: boolean }) {
  return (
    <div className={`relative flex-shrink-0 w-8 h-[18px] rounded-full transition-colors duration-150 ${on ? 'bg-[#4a7dff]' : 'bg-white/[.15]'}`}>
      <span className={`absolute top-[2px] w-[14px] h-[14px] rounded-full bg-white shadow-sm transition-all duration-150 ${on ? 'left-[18px]' : 'left-[2px]'}`} />
    </div>
  )
}

function ChartSettingsPopup({
  settings,
  onChange,
  strategyDir,
}: {
  settings: ChartOverlaySettings
  onChange: (s: ChartOverlaySettings) => void
  strategyDir: 'long' | 'short' | null
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  function toggle(key: keyof ChartOverlaySettings) {
    onChange({ ...settings, [key]: !settings[key] })
  }

  const rows: { key: keyof ChartOverlaySettings; label: string }[] = [
    { key: 'showPositions',    label: 'Позиции' },
    { key: 'showPlacedOrders', label: 'Выставленные ордера' },
    { key: 'showTakenOrders',  label: 'Взятые ордера' },
    { key: 'showTakeProfit',   label: 'ТейкПрофит' },
    { key: 'showStopLoss',     label: 'СтопЛосс' },
    { key: 'showSafeZone',     label: 'Safe Zone' },
    { key: 'showSLMarkers',    label: 'Маркеры SL' },
  ]

  const anyOff = Object.values(settings).some(v => !v)

  return (
    <div className="relative" ref={wrapRef}>
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        title="Настройки графика"
        className={`w-7 h-7 flex items-center justify-center rounded-lg border transition-colors ${
          open || anyOff
            ? 'bg-[#4a7dff]/[.18] border-[#4a7dff]/40 text-[#5b8cff]'
            : 'border-white/[.08] bg-white/[.04] text-slate-400 hover:text-slate-200 hover:bg-white/[.06]'
        }`}
      >
        <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round">
          <line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/>
          <circle cx="9" cy="6" r="2.5" fill="currentColor" stroke="none"/>
          <circle cx="15" cy="12" r="2.5" fill="currentColor" stroke="none"/>
          <circle cx="7" cy="18" r="2.5" fill="currentColor" stroke="none"/>
        </svg>
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-2 z-50 w-[224px] rounded-[13px] border border-white/[.10] bg-[#0d1220] shadow-[0_16px_40px_-8px_rgba(0,0,0,.8)] overflow-hidden">
          <div className="px-3 pt-3 pb-1">
            <div className="text-[10px] font-bold uppercase tracking-[1.3px] text-slate-500">Слои графика</div>
          </div>
          <div className="px-1.5 pb-1.5">
            {rows.map(row => (
              <button key={row.key} type="button" onClick={() => toggle(row.key)}
                className="flex items-center justify-between w-full px-2.5 py-[7px] rounded-[8px] hover:bg-white/[.04] transition-colors">
                <span className={`text-[13px] font-medium ${settings[row.key] ? 'text-slate-200' : 'text-slate-500'}`}>{row.label}</span>
                <Toggle on={settings[row.key]} />
              </button>
            ))}
          </div>
          <div className="border-t border-white/[.07] mx-3" />
          <div className="px-3 pt-2.5 pb-1">
            <div className="text-[10px] font-bold uppercase tracking-[1.3px] text-slate-500">Направление</div>
          </div>
          <div className="px-1.5 pb-2">
            <button type="button" onClick={() => toggle('bothDirections')}
              className="flex items-center justify-between w-full px-2.5 py-[7px] rounded-[8px] hover:bg-white/[.04] transition-colors">
              <div className="text-left">
                <div className={`text-[13px] font-medium ${settings.bothDirections ? 'text-slate-200' : 'text-slate-500'}`}>Оба направления</div>
                {!settings.bothDirections && (
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {strategyDir ? `Только ${strategyDir === 'long' ? 'лонг' : 'шорт'}` : 'Выберите стратегию'}
                  </div>
                )}
              </div>
              <Toggle on={settings.bothDirections} />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Bots tab ─────────────────────────────────────────────────────────────────

const LEVEL_COLOR: Record<string, string> = {
  info:  'text-slate-400',
  warn:  'text-amber-400',
  error: 'text-rose-400',
}

const LOG_TABS: Array<{ label: string; value: BotEventCategory | null }> = [
  { label: 'Все',        value: null },
  { label: 'Тики',      value: 'tick' },
  { label: 'Стратегии', value: 'strategy' },
  { label: 'Сделки',    value: 'trade' },
  { label: 'Действия',  value: 'user' },
]

function BotEventLog({ botId, open, snapshot }: { botId: string; open: boolean; snapshot?: BotEvent[] }) {
  const [activeTab, setActiveTab] = useState<BotEventCategory | null>(null)
  const liveEvents = useBotEventsWs(open && !snapshot ? botId : null, open && !snapshot, activeTab)
  const events = snapshot?.filter(event => !activeTab || event.category === activeTab) ?? liveEvents

  return (
    <div className="mt-2">
      {/* Filter tabs */}
      <div className="flex gap-1 mb-1.5">
        {LOG_TABS.map(tab => (
          <button
            key={tab.label}
            onClick={() => setActiveTab(tab.value)}
            className={`px-2 py-0.5 rounded text-[10px] font-medium transition-colors ${
              activeTab === tab.value
                ? 'bg-white/10 text-white'
                : 'text-slate-500 hover:text-slate-300'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div className="max-h-[180px] overflow-y-auto rounded-[8px] border border-white/[.06] bg-black/20 px-2 py-1.5 font-mono text-[10.5px] leading-relaxed space-y-0.5">
        {events.length === 0 && (
          <div className="py-3 text-center text-[11px] text-slate-600">Нет записей</div>
        )}
        {events.map((e, i) => (
          <div key={i} className="flex gap-2">
            <span className="shrink-0 text-slate-600">
              {new Date(e.created_at).toLocaleString('ru', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </span>
            <span className={LEVEL_COLOR[e.level] ?? 'text-slate-400'}>{e.message}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// Svg shortcuts
const IcStop    = () => <svg width={12} height={12} viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>
const IcPlay    = () => <svg width={11} height={11} viewBox="0 0 24 24" fill="currentColor"><path d="M5 3l14 9-14 9V3z"/></svg>
const IcGearSm  = () => <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>
const IcLogSm   = () => <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>
const IcArchive = () => <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M21 8v13H3V8"/><path d="M23 3H1v5h22V3z"/><path d="M10 12h4"/></svg>
const IcZap     = () => <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>

function formatVolume(v: string): string {
  const n = parseFloat(v)
  if (isNaN(n)) return v
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`
  return n.toFixed(2)
}

function BotTerminalCard({ bot, sc, onSymbolChange, onStop, onStart, onEdit, onArchive, onScan, onToggleAuto, hasConflict, wrongAccount, paper }: {
  bot: Bot
  sc: { signalCount: number; totalCount: number } | undefined
  onSymbolChange: (s: string) => void
  onStop: () => void
  onStart: () => void
  onEdit: () => void
  onArchive: () => void
  onScan: () => void
  onToggleAuto: () => void
  hasConflict?: boolean
  wrongAccount?: boolean
  paper?: PaperTerminalBotsData
}) {
  const [logOpen, setLogOpen] = useState(false)
  const running = bot.status === 'active'

  const displayKind = bot.pairedBotId ? 'multi' : bot.strategyConfig.bot_kind
  const km   = getBotKindMeta(displayKind)
  const Icon = KIND_ICONS[displayKind ?? 'signal']

  const sym = bot.strategyConfig.symbol
    ?? (bot.symbolWhitelist.length === 1 && !bot.symbolWhitelist[0].includes('*')
      ? bot.symbolWhitelist[0]
      : null)

  const symbolsTotal  = sc ? String(sc.totalCount) : bot.symbolWhitelist.length === 0 ? 'все' : String(bot.symbolWhitelist.length)
  const symbolsSignal = sc ? String(sc.signalCount) : '—'

  return (
    <div
      className="rounded-[14px] border p-3.5 transition-colors"
      style={running ? {
        borderColor: km.border,
        background:  km.bgHeader,
        boxShadow:   `0 12px 28px -16px ${km.border}`,
      } : {
        borderColor: 'rgba(255,255,255,0.06)',
        background:  'rgba(255,255,255,0.02)',
      }}
    >

      {/* head */}
      <div className="mb-3 flex items-start gap-2.5">
        <div className="relative h-9 w-9 shrink-0">
          {running && (
            bot.strategyConfig.bot_kind === 'hedge'
              ? [0, 0.8, 1.6].map((delay, i) => (
                  <span
                    key={i}
                    aria-hidden
                    className="pointer-events-none absolute inset-0 rounded-[9px] border"
                    style={{
                      borderColor: km.color,
                      opacity: 0,
                      animation: `hedge-ring 2.4s ease-out ${delay}s infinite`,
                    }}
                  />
                ))
              : (
                  <span aria-hidden className="pointer-events-none absolute inset-[-1.5px] overflow-hidden rounded-[11px]">
                    <span
                      className="absolute animate-spin"
                      style={{
                        width: '200%', height: '200%', top: '-50%', left: '-50%',
                        background: `conic-gradient(from 0deg, transparent 0deg, ${km.color}cc 50deg, transparent 100deg)`,
                        animationDuration: '2.5s',
                      }}
                    />
                  </span>
                )
          )}
          <div
            className={'h-9 w-9 overflow-hidden rounded-[9px] border flex items-center justify-center ' + (running ? '' : 'opacity-50')}
            style={{ background: km.iconBg, borderColor: km.border, color: km.color }}
          >
            {bot.avatarUrl
              ? <img src={bot.avatarUrl} alt="" className="h-full w-full object-cover" />
              : <Icon size={16} strokeWidth={2} />
            }
          </div>
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={'truncate font-display text-[13px] font-bold tracking-tight ' + (running ? 'text-slate-50' : 'text-slate-400')}>
              {bot.name.length > 30 ? bot.name.slice(0, 30) + '…' : bot.name}
            </span>
            {!bot.sourceBotId && (
              <span className="rounded-[3px] border border-[#c14dff]/30 bg-[#c14dff]/[.16] px-1.5 py-px text-[9px] font-bold uppercase tracking-wider text-[#d8a4ff]">
                Custom
              </span>
            )}
            {hasConflict && (
              <span
                title="Символы пересекаются с другим активным ботом"
                className="rounded-[3px] border border-orange-500/30 bg-orange-500/[.16] px-1.5 py-px text-[9px] font-bold text-orange-400 cursor-help"
              >
                ⚡ конфликт
              </span>
            )}
            {wrongAccount && (
              <span
                title="Бот привязан к другому аккаунту"
                className="rounded-[3px] border border-slate-500/30 bg-slate-500/[.12] px-1.5 py-px text-[9px] font-bold text-slate-500 cursor-help"
              >
                др. аккаунт
              </span>
            )}
          </div>
          {bot.description ? (
            <div className="mt-0.5 truncate text-[11px] text-slate-500">{bot.description}</div>
          ) : (
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-600">
              {sym ? (
                <button type="button" onClick={() => onSymbolChange(sym)}
                  className="font-mono font-semibold text-slate-500 hover:text-blue-300 transition-colors">
                  {sym}
                </button>
              ) : (
                <span className="font-mono font-semibold text-slate-500">multi</span>
              )}
              <span>·</span>
              <span style={{ color: km.color }}>{km.label}</span>
            </div>
          )}
        </div>

        {/* status badge */}
        {running ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 pl-1.5 text-[10px] font-bold uppercase tracking-wider"
            style={{ background: 'rgba(65,210,139,.14)', borderColor: 'rgba(65,210,139,.32)', color: '#5be0a0' }}>
            <span className="h-1.5 w-1.5 rounded-full animate-pulse"
              style={{ background: '#5be0a0', boxShadow: '0 0 6px #5be0a0' }} />
            Активен
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 pl-1.5 text-[10px] font-bold uppercase tracking-wider"
            style={{ background: 'rgba(255,255,255,.04)', borderColor: 'rgba(255,255,255,.10)', color: '#64748b' }}>
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: '#64748b' }} />
            Стоп
          </span>
        )}
      </div>

      {/* stats row */}
      <div className="mb-3 grid grid-cols-3 border-y border-white/[.05] py-2 text-center">
        <div>
          <div className="mb-0.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">Монет</div>
          <div className={'font-mono text-[12px] font-semibold ' + (running ? 'text-slate-50' : 'text-slate-500')}>{symbolsTotal}</div>
        </div>
        <div>
          <div className="mb-0.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">Сигнал</div>
          <div className={'font-mono text-[12px] font-semibold ' + (running && sc ? 'text-emerald-400' : 'text-slate-500')}>{symbolsSignal}</div>
        </div>
        <div>
          <div className="mb-0.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">Стратегий</div>
          <div className={'font-mono text-[12px] font-semibold ' + (running ? 'text-slate-50' : 'text-slate-500')}>
            {bot.activeStrategiesCount}/{bot.maxStrategies === 0 ? '∞' : bot.maxStrategies}
          </div>
        </div>
      </div>

      {/* actions */}
      <div className="flex gap-1.5">
        {running ? (
          <button type="button" onClick={onStop}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-rose-400/28 bg-rose-400/[.10] px-3.5 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-400/[.18]">
            <IcStop /> Остановить
          </button>
        ) : (
          <>
            <button type="button" onClick={onStart}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-emerald-400/30 bg-emerald-400/[.12] px-3.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-400/[.18]">
              <IcPlay /> Запустить
            </button>
            <button type="button" onClick={onArchive} disabled={!!paper}
              className="inline-flex items-center justify-center gap-1 rounded-lg border border-white/[.07] bg-white/[.03] px-2.5 py-2 text-xs font-semibold text-slate-500 hover:bg-white/[.07] hover:text-slate-300"
              title="Скрыть из терминала">
              <IcArchive /> В архив
            </button>
          </>
        )}
        <button
          type="button"
          onClick={onToggleAuto}
          disabled={!!paper}
          title={bot.autoMode ? 'Авто-режим включён — нажмите чтобы выключить' : 'Включить авто-режим'}
          className={`flex h-[34px] items-center justify-center gap-1 rounded-md border px-2 text-[10px] font-bold uppercase tracking-wider transition-colors ${
            bot.autoMode
              ? 'border-emerald-400/40 bg-emerald-400/[.14] text-emerald-300 hover:bg-emerald-400/[.22]'
              : 'border-white/[.08] bg-white/[.04] text-slate-500 hover:bg-white/[.08] hover:text-slate-300'
          }`}
        >
          AUTO
        </button>
        <button type="button" onClick={onScan} disabled={!!paper}
          className="flex h-[34px] w-[34px] items-center justify-center rounded-md border border-[#a78bfa]/25 bg-[#5b3aed]/[.10] text-[#a78bfa] hover:bg-[#5b3aed]/[.20] transition-colors"
          title="Тест бота">
          <IcZap />
        </button>
        <button type="button" onClick={onEdit}
          className="flex h-[34px] w-[34px] items-center justify-center rounded-md border border-white/[.08] bg-white/[.04] text-slate-300 hover:bg-white/[.08]"
          title="Настройки">
          <IcGearSm />
        </button>
        <button type="button" onClick={() => { setLogOpen(!logOpen); paper?.setLogOpen(!logOpen) }}
          className={`flex h-[34px] w-[34px] items-center justify-center rounded-md border text-slate-300 transition-colors ${logOpen ? 'border-blue-400/30 bg-blue-400/[.12] text-blue-300' : 'border-white/[.08] bg-white/[.04] hover:bg-white/[.08]'}`}
          title="Лог">
          <IcLogSm />
        </button>
      </div>

      {bot.strategyConfig.bot_kind === 'hedge' && <HedgeActivationDetails botId={bot.id} />}
      {logOpen && <BotEventLog botId={bot.id} open={logOpen} snapshot={paper?.events} />}
    </div>
  )
}

const TERMINAL_HIDDEN_KEY = 'terminal_bots_hidden'

function loadHidden(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(TERMINAL_HIDDEN_KEY) ?? '[]')) }
  catch { return new Set() }
}
function saveHidden(s: Set<string>) {
  localStorage.setItem(TERMINAL_HIDDEN_KEY, JSON.stringify([...s]))
}

function TerminalBotsTab({ onSymbolChange, mine, loading, action, onRefresh, paper }: {
  onSymbolChange: (sym: string) => void
  mine: Bot[]
  loading: boolean
  action: (a: BotAction) => Promise<Record<string, unknown> | void>
  onRefresh: () => void
  paper?: PaperTerminalBotsData
}) {
  const { selectedAccountId: liveAccountId, selectedPaperId } = useSelectedAccount()
  const selectedAccountId = paper ? selectedPaperId : liveAccountId
  const signalCounts = useBotSignalCounts(!paper)
  const [editBotId, setEditBotId] = useState<string | null>(null)
  const [scanBot, setScanBot]     = useState<Bot | null>(null)
  const [hidden, setHidden] = useState<Set<string>>(loadHidden)
  const [showHidden, setShowHidden] = useState(false)

  const conflictingBotIds = useMemo((): Set<string> => {
    // Only check bots that could actually compete (same account or unassigned)
    const eligible = mine.filter(b =>
      b.status === 'active' &&
      b.symbolWhitelist.length > 0 &&
      (b.accountId === selectedAccountId || !b.accountId)
    )
    const result = new Set<string>()
    for (let i = 0; i < eligible.length; i++) {
      const a = eligible[i]
      const aSet = new Set(a.symbolWhitelist.filter(s => !s.includes('*')))
      if (aSet.size === 0) continue
      for (let j = i + 1; j < eligible.length; j++) {
        const b = eligible[j]
        if (b.symbolWhitelist.filter(s => !s.includes('*')).some(s => aSet.has(s))) {
          result.add(a.id)
          result.add(b.id)
        }
      }
    }
    return result
  }, [mine, selectedAccountId])

  const unassignedBots = mine.filter(b => !b.accountId)
  // A Мультибот's hedge leg is an ordinary bots row that only exists to be driven by its
  // paired signal leg's whitelist — it must never render as its own card (see BotsPage.tsx
  // for the identical filter on the /bots page).
  const allVisibleBots = mine.filter(b => !(b.strategyConfig?.bot_kind === 'hedge' && b.pairedBotId))
  const visibleBots    = allVisibleBots.filter(b => !hidden.has(b.id))
  const hiddenBots     = allVisibleBots.filter(b => hidden.has(b.id))
  const runningCount   = visibleBots.filter(b => b.status === 'active').length
  const editBot        = editBotId ? allVisibleBots.find(b => b.id === editBotId) ?? null : null

  const takenSymbols = useMemo((): Map<string, string> => {
    const map = new Map<string, string>()
    for (const b of mine) {
      if (b.id === editBot?.id) continue
      if (b.status !== 'active') continue
      for (const sym of b.symbolWhitelist) {
        if (!sym.includes('*') && !map.has(sym)) {
          map.set(sym, b.name)
        }
      }
    }
    return map
  }, [mine, editBot?.id])

  const [binding, setBinding] = useState(false)
  const bindAll = async () => {
    if (!selectedAccountId || unassignedBots.length === 0) return
    setBinding(true)
    try {
      await Promise.all(
        unassignedBots
          .filter(b => !hidden.has(b.id))
          .map(b => action({ type: 'update', botId: b.id, data: { accountId: selectedAccountId } }))
      )
    } finally {
      setBinding(false)
    }
  }

  function archive(botId: string) {
    setHidden(prev => {
      const next = new Set(prev)
      next.add(botId)
      saveHidden(next)
      return next
    })
  }

  function unarchive(botId: string) {
    setHidden(prev => {
      const next = new Set(prev)
      next.delete(botId)
      saveHidden(next)
      return next
    })
  }

  const visibleUnassigned = unassignedBots.filter(b => !hidden.has(b.id))

  return (
    <div className="flex flex-col h-full">
      <div className="px-3 py-2 flex items-center justify-between border-b border-gray-200 dark:border-gray-700 flex-shrink-0">
        <span className="text-xs text-gray-500 dark:text-gray-400">
          {runningCount} активно · {visibleBots.length} всего
        </span>
        <div className="flex items-center gap-2">
          {hiddenBots.length > 0 && (
            <button type="button" onClick={() => setShowHidden(v => !v)}
              className={`text-xs transition-colors ${showHidden ? 'text-blue-400' : 'text-slate-600 hover:text-slate-400'}`}>
              архив: {hiddenBots.length}
            </button>
          )}
          <Link to="/bots" className="text-xs text-blue-400 hover:text-blue-300 transition-colors">
            Все боты →
          </Link>
        </div>
      </div>

      {paper?.status}
      {/* Баннер: есть непривязанные боты */}
      {selectedAccountId && visibleUnassigned.length > 0 && (
        <div className="mx-2 mt-2 flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[.08] px-3 py-2">
          <span className="flex-1 text-[11px] text-amber-300">
            {visibleUnassigned.length} {visibleUnassigned.length === 1 ? 'бот не привязан' : 'ботов не привязаны'} к аккаунту
          </span>
          <button
            type="button"
            onClick={bindAll}
            disabled={binding}
            className="shrink-0 rounded-md border border-amber-500/30 bg-amber-500/[.15] px-2.5 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/[.25] disabled:opacity-50 transition-colors"
          >
            {binding ? 'Привязываем...' : 'Привязать все'}
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-2 space-y-2">
        {loading && visibleBots.length === 0 && (
          <div className="p-8 text-center text-sm text-gray-400">Загрузка…</div>
        )}
        {!loading && visibleBots.length === 0 && (
          <div className="flex flex-col items-center gap-3 p-8 text-center">
            <span className="text-2xl opacity-20">🤖</span>
            <p className="text-sm text-gray-400">Нет ботов</p>
            <Link to="/bots" className="text-xs text-blue-400 hover:text-blue-300 transition-colors">
              Перейти к ботам
            </Link>
          </div>
        )}
        {startError && <p role="alert" className="text-xs text-rose-300">{startError}</p>}
        {visibleBots.map(bot => (
          <BotTerminalCard
            key={bot.id}
            bot={bot}
            sc={paper ? undefined : signalCounts.get(bot.id)} paper={paper}
            onSymbolChange={onSymbolChange}
            onStop={paper?.onToggle ?? (() => action({ type: 'stop', botId: bot.id }))}
            onStart={paper?.onToggle ?? (() => action({ type: 'start', botId: bot.id }))}
            onEdit={paper?.onEdit ?? (() => setEditBotId(bot.id))}
            onArchive={() => archive(bot.id)}
            onScan={() => setScanBot(bot)}
            onToggleAuto={() => action({ type: 'update', botId: bot.id, data: { autoMode: !bot.autoMode } })}
            hasConflict={conflictingBotIds.has(bot.id)}
            wrongAccount={!!(bot.accountId && bot.accountId !== selectedAccountId)}
          />
        ))}
        {showHidden && hiddenBots.length > 0 && (
          <div className="mt-1 border-t border-white/[.05] pt-2">
            <div className="px-1 mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-600">Архив</div>
            {hiddenBots.map(bot => {
              const km = getBotKindMeta(bot.strategyConfig.bot_kind)
              const Icon = KIND_ICONS[bot.strategyConfig.bot_kind ?? 'signal']
              return (
                <div key={bot.id} className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-white/[.03]">
                  <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border"
                    style={{ background: km.iconBg, borderColor: km.border, color: km.color }}>
                    <Icon size={11} strokeWidth={2} />
                  </div>
                  <span className="flex-1 truncate text-[12px] text-slate-500">{bot.name}</span>
                  <button type="button" onClick={() => unarchive(bot.id)}
                    title="Восстановить из архива"
                    className="shrink-0 text-[11px] text-slate-500 hover:text-blue-400 transition-colors px-2 py-0.5 rounded border border-white/[.06] hover:border-blue-400/30">
                    ↩
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {editBot && editBot.pairedBotId && (
        <MultiBotForm
          signalBot={editBot}
          hedgeBot={mine.find(b => b.id === editBot.pairedBotId) ?? undefined}
          onClose={() => setEditBotId(null)}
          onSaved={onRefresh}
        />
      )}
      {editBot && !editBot.pairedBotId && editBot.strategyConfig.bot_kind === 'hedge' && (
        <HedgeBotForm
          bot={editBot}
          takenSymbols={takenSymbols}
          onSubmit={async (data) => action({ type: 'update', botId: editBot.id, data }) as Promise<{ warnings?: string[] } | void>}
          onClose={() => setEditBotId(null)}
        />
      )}
      {editBot && !editBot.pairedBotId && editBot.strategyConfig.bot_kind === 'matrix' && (
        <MatrixBotForm
          bot={editBot}
          takenSymbols={takenSymbols}
          onSubmit={async (data) => action({ type: 'update', botId: editBot.id, data }) as Promise<{ warnings?: string[] } | void>}
          onClose={() => setEditBotId(null)}
        />
      )}
      {editBot && !editBot.pairedBotId && editBot.strategyConfig.bot_kind !== 'hedge' && editBot.strategyConfig.bot_kind !== 'matrix' && (
        <BotForm
          bot={editBot}
          onSubmit={async (data) => { await action({ type: 'update', botId: editBot.id, data }); setEditBotId(null) }}
          onClose={() => setEditBotId(null)}
        />
      )}
      {scanBot && (
        <BotScanModal bot={scanBot} onClose={() => setScanBot(null)} />
      )}
    </div>
  )
}

// ── Hedge monitoring helper ───────────────────────────────────────────────────

/**
 * Returns true if `strategy` is being monitored as a potential main position
 * by at least one active hedge bot.
 *
 * Rules (mirror the backend hedge_engine.go logic):
 *  - Hedge bot must be active and linked to the same account
 *  - Strategy symbol must pass the bot's symbol whitelist/blacklist
 *  - Strategy direction must match the bot's direction filter
 *  - Strategy's bot_id must pass the bot's hedge_bot_whitelist/blacklist
 *  - The strategy itself must NOT be a hedge strategy created by this hedge bot
 */
function countHedgeWatchers(strategy: Strategy, hedgeBots: Bot[]): number {
  return hedgeBots.filter(bot => {
    if (bot.status !== 'active') return false
    if (bot.strategyConfig.bot_kind !== 'hedge') return false
    if (bot.accountId && bot.accountId !== strategy.account_id) return false
    // Exclude the hedge bot's own strategies (the hedge strategies themselves)
    if (strategy.bot_id === bot.id) return false

    // Symbol filter
    const sym = strategy.symbol
    if (bot.symbolBlacklist.includes(sym)) return false
    if (bot.symbolWhitelist.length > 0 && !bot.symbolWhitelist.includes(sym)) return false

    // Direction filter (matches engine: bot.direction = direction of MAIN position)
    const botDir = bot.strategyConfig.direction ?? 'both'
    if (botDir !== 'both' && botDir !== strategy.direction) return false

    // Bot whitelist/blacklist (hedge_bot_whitelist/blacklist filter on main strategy's bot)
    const hwl = (bot.strategyConfig.hedge_bot_whitelist ?? []) as string[]
    const hbl = (bot.strategyConfig.hedge_bot_blacklist ?? []) as string[]
    const stratBot = strategy.bot_id ?? ''
    if (hbl.includes(stratBot)) return false
    if (hwl.length > 0 && !hwl.includes(stratBot)) return false

    return true
  }).length
}

// ── Strategies tab ───────────────────────────────────────────────────────────
type LiveSignal = { signal_state: string; signal_values: Record<string, number> }

function TerminalStrategiesHeader({ count, freeMargin, onCreate, createUnavailable }: { count: number; freeMargin?: number | null; onCreate?: () => void; createUnavailable?: string }) {
  return (
    <div className="flex-shrink-0">
        <div className="px-3 py-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-500 dark:text-gray-400">{count} стратегий</span>
            <Link to="/terminal/archive" className="text-xs text-blue-400 hover:underline">Архив</Link>
          </div>
          <button
            disabled={!onCreate}
            onClick={onCreate}
            title={createUnavailable}
            className="text-xs px-2.5 py-1 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >+ Новая стратегия</button>
        </div>
        <div className="border-t border-gray-200 dark:border-white/[.07] px-3 py-1.5 flex items-center gap-1.5">
          <span className="text-[11px] text-slate-500 uppercase tracking-[.6px] font-semibold">Свободная маржа</span>
          <span className={`text-[12px] font-semibold ${freeMargin == null ? 'text-slate-600' : 'text-slate-200'}`}>
            {freeMargin == null ? '—' : `${freeMargin.toFixed(2)}$`}
          </span>
        </div>
      </div>
  )
}

function TerminalStrategiesTab({ onSymbolChange, orders, positions, snapshotAccountId, tickerPrices, structureTrades, accountId, asAccountId, onStrategySelect, onCycleNumUpdate, onStrategiesChange, onPairTargetUpdate, freeMargin, hedgeBots, isMobile, pairedClose, onOpenDetail, focusId }: { onSymbolChange: (sym: string) => void; orders: ActiveOrder[]; positions: Position[]; snapshotAccountId: string | null; tickerPrices?: Map<string, number>; structureTrades: Strategy[]; accountId: string | null; asAccountId?: string; onStrategySelect?: (s: Strategy | null) => void; onCycleNumUpdate?: (id: string, cycleNum: number) => void; onStrategiesChange?: (strategies: Strategy[]) => void; onPairTargetUpdate?: (target: number | null) => void; freeMargin?: number | null; hedgeBots: Bot[]; isMobile?: boolean; pairedClose: Map<string, WsMsg & { type: 'paired_close' }>; onOpenDetail?: (s: Strategy) => void; focusId?: string }) {
  const [strategies, setStrategies] = useState<Strategy[]>([])
  const [accounts, setAccounts] = useState<ExchangeAccount[]>([])
  const [loading, setLoading] = useState(true)
  const [editTarget, setEditTarget] = useState<Strategy | undefined>()
  const [modalOpen, setModalOpen] = useState(false)
  // Bot-managed strategies (bot_id set) must be edited through their own bot's form
  // (MultiBotForm/HedgeBotForm/MatrixBotForm/BotForm) — the generic StrategyModal below
  // only understands grid/matrix and has no concept of ALS (thresholds, activation, etc.),
  // so opening it for a bot-managed leg silently showed misleading grid-shaped settings for
  // any strategy_type it didn't recognize. Own useBots() call (independent of the hedgeBots
  // prop, which is this same list but may be a tick stale) so `action`/the edited bot's own
  // fresh data are available right here, mirroring TerminalBotsTab's identical editing block.
  const { mine: editableBots, action: botAction, refresh: refreshEditableBots } = useBots()
  const [editBotId, setEditBotId] = useState<string | null>(null)
  const editBot = editBotId ? editableBots.find(b => b.id === editBotId) ?? null : null
  const editTakenSymbols = useMemo((): Map<string, string> => {
    const map = new Map<string, string>()
    for (const b of editableBots) {
      if (b.id === editBot?.id) continue
      if (b.status !== 'active') continue
      for (const sym of b.symbolWhitelist) {
        if (!sym.includes('*') && !map.has(sym)) map.set(sym, b.name)
      }
    }
    return map
  }, [editableBots, editBot?.id])
  // Resolves which bot actually owns a strategy's *editable config*. A hedge leg's own
  // bot_id points at the hedge bot itself, but that bot is only ever edited as half of its
  // pair — via the signal bot's pairedBotId, same as clicking the pair's own card gear does.
  const handleEditStrategy = (s: Strategy) => {
    if (s.bot_id) {
      const owningBot = editableBots.find(b => b.id === s.bot_id)
      const targetBotId = owningBot?.strategyConfig?.bot_kind === 'hedge' && owningBot.pairedBotId
        ? owningBot.pairedBotId
        : s.bot_id
      if (editableBots.some(b => b.id === targetBotId)) {
        setEditBotId(targetBotId)
        return
      }
    }
    // Standalone/detached strategy (no bot, or its bot vanished) — fall back to the
    // generic per-strategy editor, same as before this change.
    if (s.strategy_type === 'structure') return
    setEditTarget(s)
    setModalOpen(true)
  }
  const [selectedId, setSelectedId] = useState<string | null>(() => localStorage.getItem('t_sel'))
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [signalStates, setSignalStates] = useState<Record<string, LiveSignal>>({})
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [lastSelectedId, setLastSelectedId] = useState<string | null>(null)
  const [bulkAction, setBulkAction] = useState<{ type: 'close' | 'delete'; ids: Set<string> } | null>(null)
  const [dragStrat, setDragStrat] = useState<Strategy | null>(null)
  const [bindPair, setBindPair] = useState<{ a: Strategy; b: Strategy } | null>(null)

  const canBind = (a: Strategy, b: Strategy) =>
    a.strategy_type !== 'structure' && b.strategy_type !== 'structure' &&
    a.id !== b.id && a.symbol === b.symbol && a.account_id === b.account_id && a.direction !== b.direction

  // Ref для быстрого доступа к текущему списку из WS-обработчика (без closure-захвата)
  const strategiesRef = useRef<Strategy[]>([])
  useEffect(() => { strategiesRef.current = strategies }, [strategies])

  // Bubble strategies up to TerminalPage so the positions table always has fresh data
  useEffect(() => { onStrategiesChange?.(strategies) }, [strategies, onStrategiesChange])

  async function load() {
    setLoading(true)
    try {
      const [strats, accs] = await Promise.all([listStrategies(asAccountId), listAccounts()])
      setStrategies(strats.filter(s => s.strategy_type !== 'structure'))
      setAccounts(accs)
    } catch {
      setStrategies([])
    } finally {
      setLoading(false)
    }
  }


  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [asAccountId])

  useEffect(() => {
    function onCreated() { load() }
    window.addEventListener('strategy-created', onCreated)
    return () => window.removeEventListener('strategy-created', onCreated)
  }, [])

  // Restore parent state after refresh when selected strategy was saved in localStorage.
  const restoredRef = useRef(false)
  useEffect(() => {
    if (restoredRef.current) return
    if (!loading && selectedId) {
      const s = [...strategies, ...structureTrades].find(st => st.id === selectedId && (!accountId || st.account_id === accountId))
      if (s) {
        restoredRef.current = true
        onSymbolChange(s.symbol)
        onStrategySelect?.(s)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, selectedId, strategies, structureTrades, accountId])

  useEffect(() => {
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    function connect() {
      const token = localStorage.getItem('token') ?? ''
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      ws = new WebSocket(`${proto}//${window.location.host}/ws/strategies/updates?token=${encodeURIComponent(token)}`)
      ws.onmessage = (evt) => {
        try {
          const updates: { id: string; status: string; active_levels: number; volume_usdt: number; signal_state?: string; signal_values?: Record<string, number>; manual_alert?: string; cycle_num?: number }[] = JSON.parse(evt.data as string)
          if (updates.length > 0) {
            const deletedIds = new Set(updates.filter(u => u.status === 'deleted').map(u => u.id))

            // Новые стратегии — ID есть в апдейте, но нет в текущем списке
            const existing = new Map(strategiesRef.current.map(s => [s.id, s.status]))
            const needsReload = updates.some(u => u.status !== 'deleted' &&
              (!existing.has(u.id) || (u.status === 'stopped' && existing.get(u.id) !== 'stopped')))
            if (needsReload) {
              // Тихий рефетч — без setLoading, список придёт с полными полями
              void listStrategies().then(strats => setStrategies(strats.filter(s => s.strategy_type !== 'structure'))).catch(() => {})
            }

            setStrategies(prev => {
              let next = prev.filter(s => !deletedIds.has(s.id))
              next = next.map(s => {
                const upd = updates.find(u => u.id === s.id && u.status !== 'deleted')
                return upd ? { ...s, status: upd.status as Strategy['status'], active_levels: upd.active_levels, volume_usdt: upd.volume_usdt, manual_alert: upd.manual_alert, current_cycle_num: upd.cycle_num ?? s.current_cycle_num } : s
              })
              return next
            })
            for (const u of updates) {
              if (u.cycle_num != null) onCycleNumUpdate?.(u.id, u.cycle_num)
            }
            const sigUpdates = updates.filter(u => u.signal_state !== undefined && u.status !== 'deleted')
            if (sigUpdates.length > 0) {
              setSignalStates(prev => {
                const next = { ...prev }
                for (const u of sigUpdates) {
                  const newVals = u.signal_values && Object.keys(u.signal_values).length > 0
                    ? u.signal_values
                    : prev[u.id]?.signal_values ?? {}
                  next[u.id] = { signal_state: u.signal_state!, signal_values: newVals }
                }
                return next
              })
            }
          }
        } catch { /* ignore */ }
      }
      ws.onclose = () => { reconnectTimer = setTimeout(connect, 5000) }
      ws.onerror = () => ws?.close()
    }
    connect()
    return () => {
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (ws) { ws.onclose = null; ws.close() }
    }
  }, [])

  function handleSelect(s: Strategy, e?: React.MouseEvent) {
    const isStructure = s.strategy_type === 'structure'
    if (isStructure && (e?.ctrlKey || e?.metaKey || e?.shiftKey)) return
    if (e?.ctrlKey || e?.metaKey) {
      // Ctrl/Cmd+click: toggle this card
      setLastSelectedId(s.id)
      setSelectedIds(prev => {
        const next = new Set(prev)
        next.has(s.id) ? next.delete(s.id) : next.add(s.id)
        return next
      })
      return
    }
    if (e?.shiftKey) {
      // Shift+click: range from last selected to this
      if (lastSelectedId && allSingleIds.length > 0) {
        const fromIdx = allSingleIds.indexOf(lastSelectedId)
        const toIdx = allSingleIds.indexOf(s.id)
        if (fromIdx !== -1 && toIdx !== -1) {
          const [a, b] = [Math.min(fromIdx, toIdx), Math.max(fromIdx, toIdx)]
          setSelectedIds(prev => {
            const next = new Set(prev)
            allSingleIds.slice(a, b + 1).forEach(id => next.add(id))
            return next
          })
        }
      } else {
        setSelectedIds(new Set([s.id]))
      }
      setLastSelectedId(s.id)
      return
    }
    // Normal click: clear multi-selection, single-select
    setSelectedIds(new Set())
    setLastSelectedId(isStructure ? null : s.id)
    setSelectedId(s.id)
    localStorage.setItem('t_sel', s.id)
    onSymbolChange(s.symbol)
    onStrategySelect?.(s)
    setExpandedId(prev => {
      if (prev === null || prev === s.id) return prev
      if (prev.startsWith('pair-')) {
        const found = renderItems.find(i => i.type === 'pair' && i.main.id === prev.slice(5))
        if (found?.type === 'pair' && (found.main.id === s.id || found.hedge.id === s.id)) return prev
      }
      return null
    })
    onPairTargetUpdate?.(null)
  }

  const activeAccountIds = useMemo(
    () => new Set(accounts.filter(a => a.is_active).map(a => a.id)),
    [accounts]
  )

  const visibleStrategies = [...strategies, ...structureTrades].filter(s => {
    if (!activeAccountIds.has(s.account_id)) return false
    if (accountId) return s.account_id === accountId
    return true
  })

  // Вычисляем hedge-флаги один раз для всего списка
  // hedgeBotIds — все хедж-боты (bot_kind=hedge), включая матричные (GoncharSAFE)
  // matrixBotIds — матричные боты определяются по strategy_type=matrix (bot_kind у них тоже 'hedge')
  const hedgeBotIds = useMemo(
    () => new Set(hedgeBots.filter(b => b.strategyConfig.bot_kind === 'hedge').map(b => b.id)),
    [hedgeBots],
  )

  const matrixBotIds = useMemo(
    () => new Set(hedgeBots.filter(b => b.strategyConfig.strategy_type === 'matrix').map(b => b.id)),
    [hedgeBots],
  )

  const hedgeInfoMap = useMemo(() => {
    const map = new Map<string, { hasActiveHedge: boolean; isHedgeItself: boolean }>()
    for (const s of visibleStrategies) {
      if (s.strategy_type === 'structure') continue
      const isHedgeItself = !!s.bot_id && hedgeBotIds.has(s.bot_id)
      let hasActiveHedge = false
      if (!isHedgeItself) {
        const oppDir = s.direction === 'long' ? 'short' : 'long'
        hasActiveHedge = strategies.some(h =>
          !!h.bot_id &&
          hedgeBotIds.has(h.bot_id) &&
          h.symbol === s.symbol &&
          h.account_id === s.account_id &&
          h.direction === oppDir &&
          (h.status === 'active' || h.status === 'finishing'),
        )
      }
      map.set(s.id, { hasActiveHedge, isHedgeItself })
    }
    return map
  }, [visibleStrategies, strategies, hedgeBotIds])

  // Group strategies: hedge pairs → HedgePairCard, standalone → StrategyCard
  const renderItems = useMemo(() => {
    const sorted = sortStrategies(visibleStrategies)
    const usedIds = new Set<string>()
    const items: Array<
      | { type: 'single'; strategy: typeof sorted[0] }
      | { type: 'pair'; main: typeof sorted[0]; hedge: typeof sorted[0]; isMatrixPair?: boolean }
    > = []

    for (const s of sorted) {
      if (usedIds.has(s.id)) continue
      if (s.strategy_type === 'structure') {
        items.push({ type: 'single', strategy: s })
        continue
      }

      // Method 1: direct link via hedged_strategy_id (most reliable — set by backend)
      if (s.hedged_strategy_id) {
        const partner = sorted.find(h => h.strategy_type !== 'structure' && !usedIds.has(h.id) && h.id === s.hedged_strategy_id)
        if (partner) {
          usedIds.add(s.id)
          usedIds.add(partner.id)
          // Determine roles using isHedgeItself: the hedge-bot-controlled strategy is "hedge"
          const sIsHedge = !!hedgeInfoMap.get(s.id)?.isHedgeItself
          const [main, hedge] = sIsHedge ? [partner, s] : [s, partner]
          items.push({ type: 'pair', main, hedge })
          continue
        }
      }

      // Method 2: hedgeInfoMap-based detection (handles reverse link too)
      const info = hedgeInfoMap.get(s.id)
      if (info?.hasActiveHedge || info?.isHedgeItself) {
        const isMain = !!info.hasActiveHedge
        const partner = sorted.find(h =>
          !usedIds.has(h.id) &&
          h.symbol === s.symbol &&
          h.account_id === s.account_id &&
          h.direction !== s.direction &&
          (isMain
            ? hedgeInfoMap.get(h.id)?.isHedgeItself
            : hedgeInfoMap.get(h.id)?.hasActiveHedge),
        )
        if (partner) {
          usedIds.add(s.id)
          usedIds.add(partner.id)
          const [main, hedge] = isMain ? [s, partner] : [partner, s]
          items.push({ type: 'pair', main, hedge })
          continue
        }
      }

      // Method 3: matrix bot pairs — group by bot_id + symbol (long + short)
      if (s.bot_id && matrixBotIds.has(s.bot_id)) {
        const partner = sorted.find(h =>
          h.strategy_type !== 'structure' && !usedIds.has(h.id) &&
          h.bot_id === s.bot_id &&
          h.symbol === s.symbol &&
          h.account_id === s.account_id &&
          h.direction !== s.direction,
        )
        if (partner) {
          usedIds.add(s.id)
          usedIds.add(partner.id)
          const [main, hedge] = s.direction === 'long' ? [s, partner] : [partner, s]
          items.push({ type: 'pair', main, hedge, isMatrixPair: true })
          continue
        }
      }

      usedIds.add(s.id)
      // Hedge-bot strategies (isHedgeItself) that couldn't pair are suppressed —
      // they're managed from HedgePairCard. When bot is detached, bot_id becomes
      // null → isHedgeItself = false → strategy reappears as a standalone card.
      if (hedgeInfoMap.get(s.id)?.isHedgeItself) continue
      items.push({ type: 'single', strategy: s })
    }

    // Post-filter: suppress stopped standalone strategies whose symbol+account+direction
    // matches the hedge side of an active pair — these are "ghost" hedges left after a
    // detach → bot-creates-new-hedge cycle. Active/finishing singles are never suppressed.
    const hedgeCoveredCombos = new Set<string>()
    for (const item of items) {
      if (item.type === 'pair') {
        hedgeCoveredCombos.add(`${item.hedge.symbol}:${item.hedge.account_id}:${item.hedge.direction}`)
      }
    }
    const isArchived = (s: Strategy) => canHideArchivedStrategy(s, snapshotAccountId, positions, orders)
    return items.filter(item => {
      if (item.type === 'pair') return !isArchived(item.main) || !isArchived(item.hedge)
      const s = item.strategy
      if (s.strategy_type === 'structure' || s.status !== 'stopped') return true
      return !isArchived(s) && !hedgeCoveredCombos.has(`${s.symbol}:${s.account_id}:${s.direction}`)
    })
  }, [visibleStrategies, hedgeInfoMap, matrixBotIds, snapshotAccountId, positions, orders])

  const allSingleIds = useMemo(
    () => renderItems.flatMap(item => item.type === 'single' && item.strategy.strategy_type !== 'structure' ? [item.strategy.id] : []),
    [renderItems],
  )
  const allSelected = allSingleIds.length > 0 && allSingleIds.every(id => selectedIds.has(id))

  function handleSelectAll() {
    if (allSelected) { setSelectedIds(new Set()); setLastSelectedId(null) }
    else setSelectedIds(new Set(allSingleIds))
  }

  async function handleBulkStatus(status: 'active' | 'finishing' | 'stopped') {
    if (selectedIds.size === 0) return
    await Promise.allSettled(allSingleIds.filter(id => selectedIds.has(id)).map(id => setStrategyStatus(id, status)))
    load()
  }

  async function handleBulkDelete(ids: Set<string>) {
    if (ids.size === 0) return
    await Promise.allSettled(allSingleIds.filter(id => ids.has(id)).map(id => deleteStrategy(id)))
    setSelectedIds(new Set())
    load()
  }

  async function handleBulkClose(ids: Set<string>) {
    if (ids.size === 0) return
    const toClose = strategies.filter(s => ids.has(s.id) && allSingleIds.includes(s.id))
    await Promise.allSettled(toClose.map(s => {
      const pos = positions.find(p =>
        p.symbol === s.symbol &&
        p.positionIdx === (s.direction === 'long' ? 1 : 2) &&
        parseFloat(p.size) > 0,
      )
      if (!pos) return Promise.resolve()
      return placeOrder({
        account_id: s.account_id,
        symbol: pos.symbol,
        category: pos.category,
        side: pos.side === 'Buy' ? 'Sell' : 'Buy',
        order_type: 'Market',
        qty: pos.size,
        reduce_only: true,
        position_idx: pos.positionIdx,
      })
    }))
    load()
  }

  // Detail page (mobile): show only the card (or hedge pair) that contains focusId, expanded.
  const shownItems = focusId
    ? renderItems.filter(i => i.type === 'pair' ? (i.main.id === focusId || i.hedge.id === focusId) : i.strategy.id === focusId)
    : renderItems
  const focusKey = shownItems[0] ? (shownItems[0].type === 'pair' ? `pair-${shownItems[0].main.id}` : shownItems[0].strategy.id) : null
  useEffect(() => { if (focusId && focusKey) setExpandedId(focusKey) }, [focusId, focusKey])

  return (
    <div className="flex flex-col h-full">
      {!focusId && <TerminalStrategiesHeader count={shownItems.length} freeMargin={freeMargin}
        onCreate={accountId ? () => { setEditTarget(undefined); setModalOpen(true) } : undefined}
        createUnavailable={!accountId ? 'Выберите активный аккаунт' : undefined} />}
      <div className={`${focusId ? '' : 'flex-1 overflow-y-auto '}p-2 strategies-scroll ${isMobile ? 'space-y-3' : 'space-y-1.5'}`}>
        {loading && shownItems.length === 0 && <div className="p-8 text-center text-sm text-gray-400">Загрузка…</div>}
        {!loading && shownItems.length === 0 && (
          <div className="p-8 text-center text-sm text-gray-400">Нет стратегий</div>
        )}
        {shownItems.map(item => {
          if (item.type === 'pair') {
            return (
              <div key={`pair-${item.main.id}`} style={{ zoom: isMobile ? '0.82' : '0.96' }}>
                <HedgePairCard
                  main={item.main}
                  hedge={item.hedge}
                  accounts={accounts}
                  orders={orders}
                  positions={positions}
                  tickerPrices={tickerPrices}
                  selectedStrategyId={selectedId}
                  hedgeBot={hedgeBots.find(b => b.id === item.hedge.bot_id) ?? null}
                  onEdit={handleEditStrategy}
                  onChanged={load}
                  onSelect={handleSelect}
                  onOpenDetail={focusId ? undefined : onOpenDetail}
                  onPairTargetUpdate={onPairTargetUpdate}
                  pairedClose={pairedClose}
                  isOpen={expandedId === `pair-${item.main.id}`}
                  onToggleOpen={() => setExpandedId(prev => prev === `pair-${item.main.id}` ? null : `pair-${item.main.id}`)}
                  isMatrixPair={item.isMatrixPair}
                  onSimpleDetach={item.isMatrixPair ? async () => {
                    await detachFromBot(item.main.id)
                    await detachFromBot(item.hedge.id)
                    load()
                  } : undefined}
                />
              </div>
            )
          }
          const s = item.strategy
          const isStructure = s.strategy_type === 'structure'
          return (
            <div
              key={s.id}
              draggable={!isStructure}
              onDragStart={() => { if (!isStructure) setDragStrat(s) }}
              onDragEnd={() => setDragStrat(null)}
              onDragOver={e => { if (dragStrat && canBind(dragStrat, s)) e.preventDefault() }}
              onDrop={e => {
                e.preventDefault()
                if (dragStrat && canBind(dragStrat, s)) setBindPair({ a: dragStrat, b: s })
                setDragStrat(null)
              }}
              style={{ zoom: isMobile ? '0.82' : '0.96' }}
              className={`${dragStrat && dragStrat.id !== s.id && canBind(dragStrat, s) ? 'ring-2 ring-emerald-400/60 rounded-lg' : ''}`}
            >
              <StrategyCard avatar={hedgeBots.find(bot => bot.id === s.bot_id)?.avatarUrl} strategy={s}
                accounts={accounts}
                orders={orders}
                positions={positions}
                tickerPrices={tickerPrices}
                onEdit={handleEditStrategy}
                onChanged={load}
                selected={!isStructure && selectedIds.size > 0 ? selectedIds.has(s.id) : s.id === selectedId}
                onSelect={handleSelect}
                onOpenDetail={focusId ? undefined : onOpenDetail}
                bulkMode={!isStructure && selectedIds.size > 0}
                selectedCount={selectedIds.size}
                onBulkStatus={handleBulkStatus}
                onBulkDelete={() => setBulkAction({ type: 'delete', ids: new Set(selectedIds) })}
                onBulkClose={() => setBulkAction({ type: 'close', ids: new Set(selectedIds) })}
                isOpen={s.id === expandedId}
                liveSignal={signalStates[s.id]}
                hedgeWatcherCount={isStructure ? 0 : countHedgeWatchers(s, hedgeBots)}
                hasActiveHedge={hedgeInfoMap.get(s.id)?.hasActiveHedge}
                isHedgeItself={hedgeInfoMap.get(s.id)?.isHedgeItself}
                onToggleOpen={() => {
                  const isExpanding = expandedId !== s.id
                  const newExp = isExpanding ? s.id : null
                  setExpandedId(newExp)
                  if (isExpanding) {
                    setSelectedId(s.id)
                    localStorage.setItem('t_sel', s.id)
                    onSymbolChange(s.symbol)
                    if (isStructure) onStrategySelect?.(s)
                  }
                }}
              />
            </div>
          )
        })}
      </div>
      {modalOpen && (
        <StrategyModal
          strategy={editTarget}
          defaultAccountId={accountId ?? undefined}
          onClose={() => setModalOpen(false)}
          onSaved={() => { setModalOpen(false); load() }}
          liveSignal={editTarget ? signalStates[editTarget.id] : undefined}
        />
      )}
      {editBot && editBot.pairedBotId && (
        <MultiBotForm
          signalBot={editBot}
          hedgeBot={editableBots.find(b => b.id === editBot.pairedBotId) ?? undefined}
          onClose={() => setEditBotId(null)}
          onSaved={() => { refreshEditableBots(); load() }}
        />
      )}
      {editBot && !editBot.pairedBotId && editBot.strategyConfig.bot_kind === 'hedge' && (
        <HedgeBotForm
          bot={editBot}
          takenSymbols={editTakenSymbols}
          onSubmit={async (data) => botAction({ type: 'update', botId: editBot.id, data }) as Promise<{ warnings?: string[] } | void>}
          onClose={() => setEditBotId(null)}
        />
      )}
      {editBot && !editBot.pairedBotId && editBot.strategyConfig.bot_kind === 'matrix' && (
        <MatrixBotForm
          bot={editBot}
          takenSymbols={editTakenSymbols}
          onSubmit={async (data) => botAction({ type: 'update', botId: editBot.id, data }) as Promise<{ warnings?: string[] } | void>}
          onClose={() => setEditBotId(null)}
        />
      )}
      {editBot && !editBot.pairedBotId && editBot.strategyConfig.bot_kind !== 'hedge' && editBot.strategyConfig.bot_kind !== 'matrix' && (
        <BotForm
          bot={editBot}
          onSubmit={async (data) => { await botAction({ type: 'update', botId: editBot.id, data }); setEditBotId(null) }}
          onClose={() => setEditBotId(null)}
        />
      )}

      {bulkAction && (() => {
        const { type: actionType, ids: actionIds } = bulkAction
        const selectedStrategies = strategies.filter(s => actionIds.has(s.id))
        const closablePositions = actionType === 'close'
          ? selectedStrategies.map(s => positions.find(p =>
              p.symbol === s.symbol &&
              p.positionIdx === (s.direction === 'long' ? 1 : 2) &&
              parseFloat(p.size) > 0,
            )).filter(Boolean) as typeof positions
          : []
        const totalPnl = closablePositions.reduce((sum, p) => sum + parseFloat(p.unrealisedPnl), 0)
        const totalOpenFee = closablePositions.reduce((sum, p) => sum + parseFloat(p.size) * parseFloat(p.entryPrice) * TAKER_FEE, 0)
        const totalCloseFee = closablePositions.reduce((sum, p) => sum + p.sizeUsdt * TAKER_FEE, 0)
        const netPnl = totalPnl - totalOpenFee - totalCloseFee
        const isClose = actionType === 'close'
        return createPortal(
          <div className="fixed inset-0 z-[9999] flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.80)' }} onClick={() => setBulkAction(null)}>
            <div className="rounded-xl p-5 w-80" style={{ background: '#12141c', border: '1px solid rgba(255,255,255,.14)', boxShadow: '0 32px 80px rgba(0,0,0,1)' }} onClick={e => e.stopPropagation()}>
              <h3 className="text-sm font-semibold text-white mb-4">
                {isClose ? `Закрыть позиции (${closablePositions.length} из ${selectedStrategies.length})` : `Удалить ${selectedStrategies.length} стратегий?`}
              </h3>

              {isClose && closablePositions.length > 0 && (
                <div className="mb-4 space-y-2 text-xs">
                  <div className="flex justify-between text-slate-400">
                    <span>Нереализованный P&L</span>
                    <span className={totalPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                      {totalPnl >= 0 ? '+' : ''}{totalPnl.toFixed(4)} USDT
                    </span>
                  </div>
                  <div className="flex justify-between text-slate-400">
                    <span>Комиссия открытия (0.055%)</span>
                    <span className="text-rose-400">−{totalOpenFee.toFixed(4)} USDT</span>
                  </div>
                  <div className="flex justify-between text-slate-400">
                    <span>Комиссия закрытия (0.055%)</span>
                    <span className="text-rose-400">−{totalCloseFee.toFixed(4)} USDT</span>
                  </div>
                  <div className="h-px bg-white/[.08]" />
                  <div className="flex justify-between font-semibold text-white">
                    <span>Итого</span>
                    <span className={netPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                      {netPnl >= 0 ? '+' : ''}{netPnl.toFixed(4)} USDT
                    </span>
                  </div>
                </div>
              )}

              {isClose && closablePositions.length === 0 && (
                <p className="text-xs text-slate-400 mb-4">Нет открытых позиций среди выбранных стратегий.</p>
              )}

              {!isClose && (
                <p className="text-xs text-slate-400 mb-4">Ордера будут отменены. Позиции на бирже останутся открытыми.</p>
              )}

              <div className="flex gap-2">
                <button onClick={() => setBulkAction(null)} className="flex-1 px-3 py-2 text-xs rounded-lg text-slate-300 hover:text-white transition-colors" style={{ background: 'rgba(255,255,255,.07)', border: '1px solid rgba(255,255,255,.10)' }}>Отмена</button>
                <button
                  disabled={isClose && closablePositions.length === 0}
                  onClick={() => { setBulkAction(null); if (isClose) handleBulkClose(actionIds); else handleBulkDelete(actionIds) }}
                  className={`flex-1 px-3 py-2 text-xs text-white rounded-lg transition-colors font-semibold disabled:opacity-40 ${isClose ? 'bg-amber-700 hover:bg-amber-600' : 'bg-rose-700 hover:bg-rose-600'}`}
                >{isClose ? 'Закрыть позиции' : 'Удалить'}</button>
              </div>
            </div>
          </div>,
          document.body
        )
      })()}

      {bindPair && (
        <BindToBotModal
          stratA={bindPair.a}
          stratB={bindPair.b}
          bots={hedgeBots}
          hasOpenPosition={[bindPair.a, bindPair.b].some(st => positions.some(p => p.symbol === st.symbol))}
          originBotId={bindPair.a.origin_bot_id ?? bindPair.b.origin_bot_id ?? null}
          onClose={() => setBindPair(null)}
          onBound={() => { setBindPair(null); load() }}
        />
      )}
    </div>
  )
}

// ── Main page ────────────────────────────────────────────────────────────────
export function TerminalPage() {
  const { selectedAccountId, selectedPaperId } = useSelectedAccount()
  return <TerminalView key={selectedPaperId ? 'paper:' + selectedPaperId : 'live'}
    paperId={selectedPaperId || ''} liveId={selectedAccountId} />
}

function TerminalView({ paperId, liveId }: { paperId: string; liveId: string }) {
  const accountId = paperId || liveId || null
  const [searchParams, setSearchParams] = useSearchParams()

  // Bots state lifted here so it can feed both the bots tab and the hedge overlay.
  const { mine: myBots, loading: botsLoading, action: botAction, refresh: refreshBots } = useBots(!paperId)

  // Strategies state lifted here so it can feed the hedge overlay and the positions table
  // regardless of which tab is active. Polled every 15s so a bot-created strategy (no
  // user action to hang a refresh off) still shows up as its position's owner within a
  // bounded time — found live (2026-07-20): a bot-opened position stayed labeled "(удал.)"
  // (falling back to position_source_log) indefinitely because PositionsTable used to fetch
  // its own strategies list exactly once, on mount, with nothing to ever refresh it.
  const [standardStrategies, setStrategies] = useState<Strategy[]>([])
  const [structureTrades, setStructureTrades] = useState<Strategy[]>([])
  const strategies = useMemo(() => [...standardStrategies, ...structureTrades], [standardStrategies, structureTrades])
  useEffect(() => {
    let cancelled = false
    if (paperId) return
    const fetchStrategies = () =>
      listStrategies().then(rows => {
        if (cancelled) return
        setStrategies(rows.filter(row => row.strategy_type !== 'structure'))
        setStructureTrades(rows.filter(row => row.strategy_type === 'structure'))
      }).catch(() => {})
    fetchStrategies()
    const t = setInterval(fetchStrategies, 15_000)
    // Also refetch immediately after a manual strategy creation (PositionsTable dispatches
    // this) so the user doesn't wait up to 15s to see their own action reflected.
    window.addEventListener('strategy-created', fetchStrategies)
    return () => { cancelled = true; clearInterval(t); window.removeEventListener('strategy-created', fetchStrategies) }
  }, [])

  const [eventsLogOpen, setEventsLogOpen] = useState(false)

  const [symbol, setSymbol] = useState(() => searchParams.get('symbol') ?? _cachedSymbol)
  // Defaults to "bybit" until resolved — see GridForm.tsx/OrderForm.tsx's identical
  // pattern (both already fixed). This page's own top-level coin picker (below) was
  // missed in that pass — it's the main terminal symbol selector, so it needs the same
  // exchange-aware ticker list as the sub-forms it feeds symbol into.
  const [resolvedExchange, setAccountExchange] = useState<{ accountId: string | null; exchange: 'bybit' | 'binance' }>()
  const liveExchange = resolvedExchange?.accountId === accountId ? resolvedExchange.exchange : 'bybit'
  const chartExchange = paperId ? null : !accountId ? 'bybit' : resolvedExchange?.accountId === accountId ? resolvedExchange.exchange : null
  useEffect(() => {
    if (paperId) return
    let cancelled = false
    listAccounts()
      .then(accs => {
        if (cancelled) return
        const acc = accs.find(a => a.id === accountId)
        if (acc || !accountId) setAccountExchange({ accountId, exchange: acc?.exchange === 'binance' ? 'binance' : 'bybit' })
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [accountId, paperId])
  const [tf, setTf] = useState(() => searchParams.get('tf') ?? _cachedTf)
  const [bottomTab, setBottomTab] = useState<BottomTab>(() => (localStorage.getItem('t_bottom') as BottomTab) ?? 'positions')
  const [rightTab, setRightTab] = useState<RightTab>(() => searchParams.get('tab') === 'strategies' ? 'strategies' : (localStorage.getItem('t_right') as RightTab) ?? 'manual')
  const [mobileTab, setMobileTab] = useState<MobileTab>('strategies')
  const [chartVisible, setChartVisible] = useState(true)

  function handleBottomTab(tab: BottomTab) { setBottomTab(tab); localStorage.setItem('t_bottom', tab) }
  function handleRightTab(tab: RightTab) {
    setRightTab(tab)
    localStorage.setItem('t_right', tab)
    // restore column width for this tab
    const key = tab === 'strategies' ? 't_col_strategies' : tab === 'bots' ? 't_col_bots' : 't_col'
    setColSplit(parseFloat(localStorage.getItem(key) ?? '68'))
  }
  function handleMobileTab(tab: MobileTab) { setMobileTab(tab); localStorage.setItem('t_mob', tab) }

  // Mobile strategy detail page: /terminal?strategy=<id>. Opening pushes a history entry so the
  // browser Back button returns to the list; the on-page Back button mirrors that.
  const detailId = searchParams.get('strategy')
  const detailPushedRef = useRef(false)
  function openStrategyDetail(st: Strategy) {
    detailPushedRef.current = true
    setSearchParams(prev => { const n = new URLSearchParams(prev); n.set('strategy', st.id); return n })
  }
  function closeStrategyDetail() {
    if (detailPushedRef.current) { detailPushedRef.current = false; window.history.back(); return }
    setSearchParams(prev => { const n = new URLSearchParams(prev); n.delete('strategy'); return n }, { replace: true })
  }

  const [chartSettings, setChartSettings] = useState<ChartOverlaySettings>(() => {
    try {
      const stored = localStorage.getItem('t_chart_settings')
      if (stored) return { ...DEFAULT_CHART_SETTINGS, ...JSON.parse(stored) }
    } catch {}
    return DEFAULT_CHART_SETTINGS
  })
  const [selectedStrategy, setSelectedStrategy] = useState<Strategy | null>(null)
  const [hedgePairTarget, setHedgePairTarget] = useState<number | null>(null)
  // Clear pair target when switching symbols
  useEffect(() => { setHedgePairTarget(null) }, [symbol])
  const [strategyCycleNums, setStrategyCycleNums] = useState<Record<string, number>>({})
  const [strategyLevels, setStrategyLevels] = useState<StrategyLevel[]>([])
  const [legacyImportedLevels, setLegacyImportedLevels] = useState(false)
  const [strategySafeZone, setStrategySafeZone] = useState<{ low: number; high: number } | null>(null)
  const [relativePreviewAccum, setRelativePreviewAccum] = useState<MatrixRelativePreview | null>(null)
  const [relativePreviewCounter, setRelativePreviewCounter] = useState<MatrixRelativePreview | null>(null)

  useEffect(() => {
    if (paperId || !selectedStrategy?.id || selectedStrategy.account_id !== accountId || selectedStrategy.strategy_type === 'structure') {
      setStrategyLevels([]); setStrategySafeZone(null)
      setRelativePreviewAccum(null); setRelativePreviewCounter(null)
      return
    }
    const id = selectedStrategy.id
    let cancelled = false
    const fetch = () => getStrategyState(id).then(s => {
      if (cancelled) return
      setStrategyLevels(s.levels ?? [])
      setLegacyImportedLevels(Boolean(s.legacy_import_cutover))
      setStrategySafeZone(s.safe_zone ?? null)
      setRelativePreviewAccum(s.relative_preview_accum ?? null)
      setRelativePreviewCounter(s.relative_preview_counter ?? null)
      if (s.cycle_num) setStrategyCycleNums(prev => ({ ...prev, [id]: s.cycle_num }))
    }).catch(() => {})
    fetch()
    const t = setInterval(fetch, 3000)
    return () => { cancelled = true; clearInterval(t) }
  }, [selectedStrategy?.id, selectedStrategy?.account_id, selectedStrategy?.strategy_type, accountId, paperId])
  const stratMatchesSymbol = selectedStrategy?.symbol === symbol && selectedStrategy.account_id === accountId
  const chartStructureTrades = useMemo(() => selectStructureChartTrades(structureTrades, accountId, symbol, selectedStrategy), [structureTrades, accountId, symbol, selectedStrategy])
  const cycleMatchesSymbol = stratMatchesSymbol && selectedStrategy?.strategy_type !== 'structure'
  const currentCycleNum = cycleMatchesSymbol ? (strategyCycleNums[selectedStrategy!.id] ?? null) : null
  const stratIdShort = cycleMatchesSymbol ? selectedStrategy!.id.slice(0, 8) : null

  const detailStrategy = detailId ? (strategies.find(x => x.id === detailId && x.account_id === accountId) ?? null) : null
  useEffect(() => {
    if (!detailStrategy) return
    setSelectedStrategy(detailStrategy)
    setSymbol(detailStrategy.symbol)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailStrategy?.id])

  const [rowSplit, setRowSplit] = useState(() => parseFloat(localStorage.getItem('t_row') ?? '65'))
  const containerRef = useRef<HTMLDivElement>(null)
  const rightTabRef = useRef(rightTab)
  useEffect(() => { rightTabRef.current = rightTab }, [rightTab])
  // Ref to the tab-content wrapper — scrollWidth reflects actual content width dynamically
  const rightPanelContentRef = useRef<HTMLDivElement>(null)

  const [colSplit, setColSplit] = useState(() => {
    const tab = (localStorage.getItem('t_right') as RightTab) ?? 'manual'
    const key = tab === 'strategies' ? 't_col_strategies' : tab === 'bots' ? 't_col_bots' : 't_col'
    return parseFloat(localStorage.getItem(key) ?? '68')
  })

  const startDrag = useCallback((e: React.MouseEvent, type: 'col' | 'row') => {
    e.preventDefault()
    const rect = containerRef.current!.getBoundingClientRect()
    document.body.style.userSelect = 'none'
    document.body.style.cursor = type === 'col' ? 'col-resize' : 'row-resize'

    function onMove(ev: MouseEvent) {
      if (type === 'col') {
        // Dynamically compute the minimum right-panel width from actual rendered content.
        // scrollWidth of the tab-content wrapper reflects the true content width even
        // when the panel is already squeezed (overflow-y:auto forces overflow-x:auto).
        const isContentTab = rightTabRef.current === 'bots' || rightTabRef.current === 'strategies'
        const contentScrollW = rightPanelContentRef.current?.scrollWidth ?? 0
        const minRightPx = isContentTab ? Math.max(360, contentScrollW + 4) : 0
        const maxPct = minRightPx > 0
          ? Math.min(82, ((rect.width - minRightPx) / rect.width) * 100)
          : 82
        const pct = Math.max(30, Math.min(maxPct, ((ev.clientX - rect.left) / rect.width) * 100))
        setColSplit(pct)
        const key = rightTabRef.current === 'strategies' ? 't_col_strategies' : rightTabRef.current === 'bots' ? 't_col_bots' : 't_col'
        localStorage.setItem(key, String(pct))
      } else {
        const pct = Math.max(20, Math.min(80, ((ev.clientY - rect.top) / rect.height) * 100))
        setRowSplit(pct)
        localStorage.setItem('t_row', String(pct))
      }
    }
    function onUp() {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [])


  useEffect(() => {
    _cachedSymbol = symbol
    localStorage.setItem('t_symbol', symbol)
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      next.set('symbol', symbol)
      return next
    }, { replace: true })
  }, [symbol, setSearchParams])

  useEffect(() => {
    _cachedTf = tf
    localStorage.setItem('t_tf', tf)
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      next.set('tf', tf)
      return next
    }, { replace: true })
  }, [tf, setSearchParams])

  const live = usePositionsWs(paperId ? null : accountId)
  const paper = usePaperTerminal(paperId, symbol, tf, eventsLogOpen || bottomTab === 'debug' || bottomTab === 'log',
    rightTab === 'manual' || mobileTab === 'trade')
  const paperOrderTransport = paperId ? paper : undefined
  const accountExchange = paperId ? paper.exchange : liveExchange
  const { positions, orders, executions, log, loading } = paperId ? paper : live
  const { pairedClose } = live
  const accountName = paperId ? '' : live.accountName
  const freeMargin = paperId ? null : live.freeMargin
  const status = paperId ? (paper.error ? 'error' : paper.loading ? 'connecting' : 'connected') : live.status
  const reconnect = paperId ? () => void paper.refresh() : live.reconnect
  const removeOrder = paperId ? undefined : live.removeOrder
  const sourceFor = (position: Position) => paper.positions.find(candidate => candidate === position)?.source
  const positionActions = paperId ? { positionSource: sourceFor, onClosePosition: paper.closePosition } : {}
  const debugEvents: DebugEvent[] | undefined = paperId ? paper.events.map(event => ({
    source: 'bot', source_id: paperId, bot_name: 'AI-Bot', symbol: event.symbol ?? '',
    category: event.category ?? '', direction: '', message: event.message, level: 'info', created_at: event.created_at,
  })) : undefined
  const renderPaperStrategies = (mobile = false) => (
    <div className="flex h-full flex-col">
      <TerminalStrategiesHeader count={paper.positions.filter(position => position.source === 'AI-Bot').length}
        createUnavailable="Добавьте AI-Bot на вкладке «Боты»" />
      <PaperStrategyCards accountId={paperId} positions={paper.positions} isMobile={mobile} loading={paper.loading}
        selectedSymbol={symbol} hasMarkPrice={paper.markPrice != null} onSelect={setSymbol} />
    </div>
  )
  const renderBots = () => paperId
    ? <PaperAccounts botAccountId={paperId} renderTerminal={data => (
      <TerminalBotsTab onSymbolChange={setSymbol} mine={data.bots} loading={data.loading} paper={data}
        action={botAction} onRefresh={refreshBots} />
    )} />
    : <TerminalBotsTab onSymbolChange={setSymbol} mine={myBots} loading={botsLoading} action={botAction} onRefresh={refreshBots} />

  const [historicalExecs, setHistoricalExecs] = useState<ChartExecution[]>([])
  useEffect(() => {
    if (!accountId || paperId) return
    listExecutions({ account_id: accountId, symbol, type: 'Trade', limit: 200 })
      .then(res => setHistoricalExecs(
        res.executions
          .filter(e => e.side && e.price && e.order_link_id?.startsWith('SIS_STR'))
          .map(e => ({
            execId: e.exec_id,
            symbol: e.symbol,
            side: e.side as 'Buy' | 'Sell',
            price: parseFloat(e.price!),
            qty: e.qty ?? '',
            timeMs: new Date(e.exec_time).getTime(),
            orderLinkId: e.order_link_id ?? undefined,
          }))
      ))
      .catch(() => {})
  }, [accountId, symbol])

  const allExecutions = useMemo<ChartExecution[]>(() => {
    const wsIds = new Set(executions.map(e => e.execId))
    // When a strategy is selected, only include its own historical fills to avoid
    // cross-strategy pollution (multiple strategies on the same symbol all showing at once).
    // When no strategy is selected (e.g. Bots tab), skip historical entirely — real-time
    // WS executions still appear as they arrive.
    const filteredHistorical = stratIdShort
      ? historicalExecs.filter(e => !wsIds.has(e.execId) && e.orderLinkId?.includes(stratIdShort))
      : []
    return [...filteredHistorical, ...executions]
  }, [historicalExecs, executions, stratIdShort])

  const liveChart = useCandles(symbol, tf, chartExchange)
  const { candles, candleSymbol, lastPrice, priceChange, turnover24h, loadMore } = paperId ? paper.chart : liveChart
  const orderPrice = paperId ? (paper.markPrice == null ? null : String(paper.markPrice)) : lastPrice
  const { bids, asks, spread } = useOrderbook(symbol, !paperId || paper.data?.exchange === 'bybit')

  const positionSymbols = useMemo(() => [...new Set(positions.map(p => p.symbol))], [positions])
  const livePrices = useTickerPrices(paperId ? [] : positionSymbols)
  const tickerPrices = paperId ? undefined : livePrices

  // Positions belonging to this strategy: its own direction, plus the paired leg for hedge pairs.
  const detailLegs = detailStrategy
    ? strategies.filter(x =>
        x.id === detailStrategy.id ||
        x.id === detailStrategy.hedged_strategy_id ||
        x.hedged_strategy_id === detailStrategy.id ||
        (!!x.bot_id && x.bot_id === detailStrategy.bot_id && x.symbol === detailStrategy.symbol && x.account_id === detailStrategy.account_id))
    : []
  const detailPositions = detailStrategy
    ? positions.filter(pp => pp.symbol === detailStrategy.symbol && detailLegs.some(l => (l.direction === 'long') === (pp.side === 'Buy')))
    : []

  // Hedge mode (shared across right panel)
  const hedgeModeFromPositions = positions.some(p => p.symbol === symbol && p.positionIdx !== 0)
  const [hedgeModeOverride, setHedgeModeOverride] = useState<boolean | null>(null)
  const hedgeStorageKey = accountId ? `sis_hedge_${accountId}_${symbol}` : null

  useEffect(() => {
    if (!hedgeStorageKey) return
    const stored = localStorage.getItem(hedgeStorageKey)
    setHedgeModeOverride(stored === 'true' ? true : stored === 'false' ? false : null)
  }, [hedgeStorageKey])

  useEffect(() => {
    if (!hedgeStorageKey || hedgeModeOverride === null) return
    localStorage.setItem(hedgeStorageKey, String(hedgeModeOverride))
  }, [hedgeStorageKey, hedgeModeOverride])

  useEffect(() => {
    if (hedgeModeFromPositions) setHedgeModeOverride(true)
  }, [hedgeModeFromPositions])

  const hedgeMode = hedgeModeOverride !== null ? hedgeModeOverride : hedgeModeFromPositions


  const statusColor = {
    connecting: 'bg-yellow-400 animate-pulse',
    connected: 'bg-green-500',
    error: 'bg-red-500',
    closed: 'bg-red-500',
  }[status]

  const bottomTabs: { key: BottomTab; label: string; count?: number }[] = [
    { key: 'positions', label: 'Позиции', count: positions.length },
    { key: 'orders', label: 'Ордера', count: orders.length },
    { key: 'history', label: 'История' },
    { key: 'executions', label: 'Сделки' },
    { key: 'log', label: 'Лог' },
    { key: 'pnl', label: 'P&L' },
    { key: 'debug', label: 'Дебаг' },
  ]

  const dividerV = (
    <div
      onMouseDown={e => startDrag(e, 'col')}
      className="flex-shrink-0 flex items-center justify-center group"
      style={{ width: 8, cursor: 'col-resize' }}
    >
      <div className="w-[3px] h-12 rounded-full bg-gray-700/40 group-hover:bg-blue-500/70 transition-colors" />
    </div>
  )

  const dividerH = (
    <div
      onMouseDown={e => startDrag(e, 'row')}
      role="separator"
      aria-label="Высота графика"
      aria-orientation="horizontal"
      aria-valuemin={25}
      aria-valuemax={85}
      aria-valuenow={rowSplit}
      tabIndex={0}
      onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        const next = Math.min(85, Math.max(25, rowSplit + (event.key === 'ArrowDown' ? 2 : -2)))
        setRowSplit(next)
        localStorage.setItem('t_row', String(next))
      }}
      className="flex-shrink-0 flex items-center justify-center group"
      style={{ height: 8, cursor: 'row-resize' }}
    >
      <div className="h-[3px] w-12 rounded-full bg-gray-700/40 group-hover:bg-blue-500/70 transition-colors" />
    </div>
  )

  const chartToolbar = (
    <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-200 dark:border-gray-700 flex-shrink-0 overflow-x-auto">
      <div className="hidden md:block flex-shrink-0"><CoinPicker value={symbol} onChange={setSymbol} exchange={accountExchange === 'binance' ? 'binance' : 'bybit'} /></div>
      <div className="flex gap-1 flex-shrink-0">
        {TIMEFRAMES.map(t => (
          <button key={t.value} onClick={() => setTf(t.value)}
            className={`px-2 py-0.5 rounded text-xs font-medium transition-colors ${tf === t.value ? 'bg-blue-500 text-white' : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'}`}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="ml-auto flex items-center gap-2 flex-shrink-0">
        <div className="hidden md:flex items-center gap-2">
        {lastPrice && (
          <>
            <span className="font-mono font-bold text-base text-gray-900 dark:text-white">{lastPrice}</span>
            <span className={`text-xs font-medium ${priceChange >= 0 ? 'text-green-500' : 'text-red-500'}`}>
              {priceChange >= 0 ? '+' : ''}{priceChange.toFixed(2)}%
            </span>
          </>
        )}
        {turnover24h && (
          <span className="text-[11px] text-slate-400">
            Vol {formatVolume(turnover24h)}
          </span>
        )}
        </div>
        <ChartSettingsPopup
          settings={chartSettings}
          onChange={s => { setChartSettings(s); localStorage.setItem('t_chart_settings', JSON.stringify(s)) }}
          strategyDir={selectedStrategy?.direction as 'long' | 'short' | null ?? null}
        />
        <button
          type="button"
          onClick={() => setChartVisible(v => !v)}
          title={chartVisible ? 'Скрыть график' : 'Показать график'}
          className="w-7 h-7 flex items-center justify-center rounded-lg border border-white/[.08] bg-white/[.04] text-slate-400 hover:text-slate-200 hover:bg-white/[.06] transition-colors"
        >
          {chartVisible ? (
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
              <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
              <line x1="1" y1="1" x2="23" y2="23"/>
            </svg>
          ) : (
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
              <circle cx="12" cy="12" r="3"/>
            </svg>
          )}
        </button>
      </div>
    </div>
  )

  const chartNode = (
    <>
      <Chart candles={candles} candleSymbol={candleSymbol} positions={positions} orders={orders} executions={allExecutions} symbol={symbol} lastPrice={lastPrice} onLoadMore={loadMore} overlaySettings={chartSettings} strategyDir={stratMatchesSymbol ? selectedStrategy?.direction as 'long' | 'short' | null ?? null : null} stratIdShort={stratIdShort} currentCycleNum={currentCycleNum} strategyLevels={cycleMatchesSymbol ? strategyLevels : []} relativeSlots={cycleMatchesSymbol ? (selectedStrategy?.relative_slots ?? false) : false} relativePreviewAccum={cycleMatchesSymbol ? relativePreviewAccum : null} relativePreviewCounter={cycleMatchesSymbol ? relativePreviewCounter : null} tickerPrices={tickerPrices} safeZone={cycleMatchesSymbol ? strategySafeZone : null} hedgePairTarget={hedgePairTarget} structureTrades={chartStructureTrades} />
    </>
  )

  const mobileTabs: { key: MobileTab; label: string; count?: number }[] = [
    { key: 'strategies', label: 'Стратегии' },
    { key: 'bots', label: 'Боты' },
    { key: 'positions', label: 'Позиции', count: positions.length },
    { key: 'orders', label: 'Ордера', count: orders.length },
    { key: 'trade', label: 'Торговля' },
  ]

  return (
    <>
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div
        ref={containerRef}
        className="bg-gray-100 dark:bg-[#07070f]"
        style={{ display: 'flex', flex: 1, minHeight: 0, padding: 10 }}
      >
      {/* ── Mobile layout ───────────────────────────────────────── */}
      {detailId && !paperId ? (
      <div className="flex md:hidden flex-col w-full h-full gap-2 overflow-y-auto pb-20">
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            type="button"
            onClick={closeStrategyDetail}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-white/[.08] bg-white/[.04] text-xs font-medium text-slate-300"
          >
            <span aria-hidden>←</span> Назад
          </button>
          <span className="text-sm font-semibold text-slate-200">{detailStrategy?.symbol ?? ''}</span>
        </div>
        {!detailStrategy ? (
          <div className="p-8 text-center text-sm text-gray-400">Загрузка…</div>
        ) : (
          <>
            <div className="bg-white dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700/50 rounded-xl flex-shrink-0">
              <TerminalStrategiesTab structureTrades={structureTrades} focusId={detailStrategy.id} onSymbolChange={setSymbol} orders={orders} positions={positions} snapshotAccountId={live.snapshotAccountId} tickerPrices={tickerPrices} accountId={accountId} asAccountId={undefined} onStrategySelect={setSelectedStrategy} onCycleNumUpdate={(id, num) => setStrategyCycleNums(prev => ({ ...prev, [id]: num }))} onPairTargetUpdate={setHedgePairTarget} freeMargin={freeMargin} hedgeBots={myBots} isMobile pairedClose={pairedClose} />
            </div>
            <div
              className="bg-white dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700/50 rounded-xl flex flex-col overflow-hidden flex-shrink-0"
              style={{ height: '55vh' }}
            >
              {chartToolbar}
              <div className="flex-1 min-h-0 relative">
                {chartNode}
              </div>
            </div>
            {detailStrategy.strategy_type !== 'structure' && <div className="bg-white dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700/50 rounded-xl overflow-hidden flex-shrink-0">
              <div className="px-3 py-2 text-xs font-semibold text-slate-400 border-b border-white/[.06]">Позиции стратегии</div>
              <div>
                <PositionsTable compact accountId={accountId ?? ''} positions={detailPositions} onSelect={setSymbol} loading={loading} tickerPrices={tickerPrices} strategies={strategies} />
              </div>
            </div>}
          </>
        )}
      </div>
      ) : (
      <div className="flex md:hidden flex-col w-full h-full gap-2">
        {/* Chart (hidden on the strategies tab — the list gets the whole screen) */}
        {mobileTab !== 'strategies' && (
        <div
          className="bg-white dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700/50 rounded-xl flex flex-col overflow-hidden flex-shrink-0"
          style={{ height: chartVisible ? '25vh' : 'auto' }}
        >
          {chartToolbar}
          {chartVisible && (
            <div className="flex-1 min-h-0 relative">
              {chartNode}
            </div>
          )}
        </div>
        )}
        {/* Mobile tabs */}
        <div className="bg-white dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700/50 rounded-xl flex flex-col overflow-hidden flex-1 min-h-0">
          <div className="flex items-center border-b border-gray-200 dark:border-gray-700 flex-shrink-0 px-2 overflow-x-auto">
            {mobileTabs.map(t => (
              <button key={t.key} onClick={() => handleMobileTab(t.key)}
                className={`flex items-center gap-1 px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap ${mobileTab === t.key ? 'border-blue-500 text-blue-600 dark:text-white' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'}`}>
                {t.label}
                {t.count != null && t.count > 0 && (
                  <span className="bg-gray-200 dark:bg-gray-700 text-[10px] px-1.5 py-px rounded-full">{t.count}</span>
                )}
              </button>
            ))}
            <div className="ml-auto flex items-center gap-1.5 flex-shrink-0 px-2">
              <span className={`w-2 h-2 rounded-full ${statusColor}`} />
              {(status === 'closed' || status === 'error') && (
                <button onClick={reconnect} className="text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white text-xs">↺</button>
              )}
            </div>
          </div>
          <div className="flex-1 overflow-auto">
            {mobileTab === 'positions' && <PositionsTable {...positionActions} accountId={accountId ?? ''} positions={positions} onSelect={setSymbol} loading={loading} tickerPrices={tickerPrices} strategies={strategies} />}
            {mobileTab === 'orders' && <OrdersTable onCancelOrder={paperId ? async order => { await paper.cancel({ order_id: order.orderId }) } : undefined} accountId={accountId ?? ''} orders={orders} loading={loading} onSelect={setSymbol} onRemoveOrder={removeOrder} strategyLevels={strategyLevels} />}
            {mobileTab === 'strategies' && (paperId ? renderPaperStrategies(true) : <TerminalStrategiesTab structureTrades={structureTrades} onSymbolChange={setSymbol} orders={orders} positions={positions} snapshotAccountId={live.snapshotAccountId} tickerPrices={tickerPrices} accountId={accountId} asAccountId={undefined} onStrategySelect={setSelectedStrategy} onCycleNumUpdate={(id, num) => setStrategyCycleNums(prev => ({ ...prev, [id]: num }))} onStrategiesChange={setStrategies} onPairTargetUpdate={setHedgePairTarget} freeMargin={freeMargin} hedgeBots={myBots} isMobile pairedClose={pairedClose} onOpenDetail={openStrategyDetail} />)}
            {mobileTab === 'bots' && renderBots()}
            {mobileTab === 'trade' && (
              <div className="flex flex-col gap-2 p-2 overflow-y-auto">
                {accountId ? (
                  <OrderForm paper={paperOrderTransport} accountId={accountId} symbol={symbol} onSymbolChange={setSymbol} lastPrice={orderPrice} orders={orders} hedgeMode={hedgeMode} />
                ) : (
                  <div className="flex flex-col items-center justify-center p-6 text-center text-gray-500 dark:text-gray-400 gap-3">
                    <span className="text-3xl opacity-30">🔑</span>
                    <p className="text-sm">Нет аккаунта Bybit. Добавьте API-ключи в настройках.</p>
                  </div>
                )}
                <GridForm transport={paperOrderTransport} accountId={accountId ?? ''} symbol={symbol} onSymbolChange={setSymbol} hedgeMode={hedgeMode} lastPrice={orderPrice} />
                <div style={{ height: 240 }} className="flex-shrink-0">
                  <Orderbook bids={bids} asks={asks} spread={spread} symbol={symbol} unavailable={!!paperId && paper.exchange === 'binance'} />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      )}{/* /Mobile layout */}

      {/* ── Desktop layout ──────────────────────────────────────── */}
      <div className="hidden md:flex w-full h-full gap-2">
      {/* ── Left column ─────────────────────────────────────────── */}
      <div style={{ flex: `0 0 ${colSplit}%`, display: 'flex', flexDirection: 'column', minWidth: 0 }}>

        {/* Chart */}
        <div style={{ flex: `0 0 ${rowSplit}%`, minHeight: 0 }} className="bg-white dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700/50 rounded-xl flex flex-col overflow-hidden">
          <div className="flex items-center gap-3 px-4 py-2 border-b border-gray-200 dark:border-gray-700 flex-shrink-0">
            <CoinPicker value={symbol} onChange={setSymbol} exchange={accountExchange === 'binance' ? 'binance' : 'bybit'} />
            <div className="flex gap-1">
              {TIMEFRAMES.map(t => (
                <button key={t.value} onClick={() => setTf(t.value)}
                  className={`px-2 py-0.5 rounded text-xs font-medium transition-colors ${tf === t.value ? 'bg-blue-500 text-white' : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'}`}>
                  {t.label}
                </button>
              ))}
            </div>
            <div className="ml-auto flex items-center gap-2">
              {lastPrice && (
                <>
                  <span className="font-mono font-bold text-lg text-gray-900 dark:text-white">{lastPrice}</span>
                  <span className={`text-sm font-medium ${priceChange >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                    {priceChange >= 0 ? '+' : ''}{priceChange.toFixed(2)}%
                  </span>
                </>
              )}
              {turnover24h && (
                <span className="text-[11px] text-slate-400 hidden sm:inline">
                  Vol {formatVolume(turnover24h)}
                </span>
              )}
              <ChartSettingsPopup
                settings={chartSettings}
                onChange={s => { setChartSettings(s); localStorage.setItem('t_chart_settings', JSON.stringify(s)) }}
                strategyDir={selectedStrategy?.direction as 'long' | 'short' | null ?? null}
              />
            </div>
          </div>
          <div className="flex-1 min-h-0 relative">
            <Chart candles={candles} candleSymbol={candleSymbol} positions={positions} orders={orders} executions={allExecutions} symbol={symbol} lastPrice={lastPrice} onLoadMore={loadMore} overlaySettings={chartSettings} strategyDir={stratMatchesSymbol ? selectedStrategy?.direction as 'long' | 'short' | null ?? null : null} stratIdShort={stratIdShort} currentCycleNum={currentCycleNum} strategyLevels={cycleMatchesSymbol ? strategyLevels : []} relativeSlots={cycleMatchesSymbol ? (selectedStrategy?.relative_slots ?? false) : false} relativePreviewAccum={cycleMatchesSymbol ? relativePreviewAccum : null} relativePreviewCounter={cycleMatchesSymbol ? relativePreviewCounter : null} tickerPrices={tickerPrices} safeZone={cycleMatchesSymbol ? strategySafeZone : null} hedgePairTarget={hedgePairTarget} structureTrades={chartStructureTrades} />
          </div>
        </div>

        {/* Horizontal divider */}
        {dividerH}

        {/* Bottom panel */}
        <div style={{ flex: 1, minHeight: 0 }} className="bg-white dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700/50 rounded-xl flex flex-col overflow-hidden">
          <div className="flex items-center border-b border-gray-200 dark:border-gray-700 flex-shrink-0 px-2">
            {bottomTabs.map(t => (
              <button key={t.key} onClick={() => handleBottomTab(t.key)}
                className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors ${bottomTab === t.key ? 'border-blue-500 text-blue-600 dark:text-white' : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'}`}>
                {t.label}
                {t.count != null && t.count > 0 && (
                  loading && (t.key === 'positions' || t.key === 'orders')
                    ? <span className="inline-block w-2 h-2 rounded-full bg-yellow-400 animate-pulse" />
                    : <span className="bg-gray-200 dark:bg-gray-700 text-xs px-1.5 py-0.5 rounded-full">{t.count}</span>
                )}
              </button>
            ))}
            {accountName && <span className="text-xs text-gray-500 dark:text-gray-400 ml-2">{accountName}</span>}
            <div className="ml-auto flex items-center gap-2">
              <button
                onClick={() => setEventsLogOpen(v => !v)}
                title="Лог событий стратегий (последние 30 мин)"
                style={{
                  fontSize: 10, padding: '2px 8px', borderRadius: 5, cursor: 'pointer',
                  border: eventsLogOpen ? '1px solid rgba(74,125,255,.5)' : '1px solid rgba(255,255,255,.1)',
                  background: eventsLogOpen ? 'rgba(74,125,255,.18)' : 'rgba(255,255,255,.04)',
                  color: eventsLogOpen ? '#b8c8ff' : '#64748b',
                  fontWeight: eventsLogOpen ? 700 : 400,
                  transition: 'all .15s',
                }}
              >
                ▤ Лог
              </button>
              <span className={`w-2 h-2 rounded-full ${statusColor}`} />
              {(status === 'closed' || status === 'error') && (
                <button onClick={reconnect} className="text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white text-xs">↺</button>
              )}
            </div>
          </div>
          <div className="flex-1 overflow-auto">
            {bottomTab === 'positions' && <PositionsTable {...positionActions} accountId={accountId ?? ''} positions={positions} onSelect={setSymbol} loading={loading} tickerPrices={tickerPrices} strategies={strategies} />}
            {bottomTab === 'orders' && <OrdersTable onCancelOrder={paperId ? async order => { await paper.cancel({ order_id: order.orderId }) } : undefined} accountId={accountId ?? ''} orders={orders} loading={loading} onSelect={setSymbol} onRemoveOrder={removeOrder} strategyLevels={strategyLevels} />}
            {bottomTab === 'history' && <HistoryTable snapshot={paperId ? paper.fills : undefined} accountId={accountId ?? undefined} symbol={symbol} />}
            {bottomTab === 'executions' && <ExecutionsTable snapshot={paperId ? paper.fills : undefined} accountId={accountId ?? undefined} />}
            {bottomTab === 'log' && <TradeLog log={log} />}
            {bottomTab === 'pnl' && <PnlTable snapshot={paperId ? paper.closed : undefined} accountId={accountId ?? undefined} />}
            {bottomTab === 'debug' && <DebugLogTab snapshot={debugEvents} accountId={accountId} />}
          </div>
        </div>

      </div>{/* /Left column */}

      {/* Vertical divider */}
      {dividerV}

      {/* ── Right panel ─────────────────────────────────────────── */}
      <div style={{ flex: 1, minWidth: 0 }} className="bg-white dark:bg-gray-900/50 border border-gray-200 dark:border-gray-700/50 rounded-xl flex flex-col overflow-hidden min-w-[360px]">

        {/* Tab bar */}
        <div className="p-3 pb-2.5 border-b border-gray-200 dark:border-white/[.06] flex-shrink-0">
          <div className="grid grid-cols-3 gap-0.5 p-[3px] bg-white/[.04] border border-white/[.06] rounded-[11px]">
            {([
              { key: 'manual'    , label: 'Торговля',  icon: <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><path d="M3 17l5-5 4 4 4-7 5 8"/><circle cx="21" cy="5" r="1.4" fill="currentColor" stroke="none"/></svg> },
              { key: 'strategies', label: 'Стратегии', icon: <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg> },
              { key: 'bots'      , label: 'Боты',      icon: <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="7" width="16" height="12" rx="3"/><circle cx="9" cy="13" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="13" r="1.2" fill="currentColor" stroke="none"/><path d="M12 4v3M9 19v2M15 19v2"/></svg> },
            ] as { key: RightTab; label: string; icon: React.ReactNode }[]).map(t => (
              <button
                key={t.key}
                onClick={() => handleRightTab(t.key)}
                className={`inline-flex items-center justify-center gap-1.5 py-2 px-1.5 rounded-[8px] text-[12.5px] font-semibold transition-all leading-none ${
                  rightTab === t.key
                    ? 'bg-[linear-gradient(180deg,#4a7dff,#3a67e6)] text-white shadow-[inset_0_1px_0_rgba(255,255,255,.18),0_4px_10px_-6px_rgba(74,125,255,.6)]'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                style={{ strokeWidth: rightTab === t.key ? 2 : 1.8 }}
              >
                {t.icon}{t.label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab content */}
        <div ref={rightPanelContentRef} className="flex-1 overflow-y-auto flex flex-col">
          {paperId && paper.error && <p role="alert" className="px-3 py-2 text-xs text-red-300">{paper.error}</p>}
          {paperId && rightTab === 'manual' && (
            <label className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-xs text-slate-400">
              <input type="checkbox" checked={hedgeMode} onChange={event => setHedgeModeOverride(event.target.checked)} /> Хедж-режим
            </label>
          )}
          {rightTab === 'manual' && (
            <>
              {accountId ? (
                <OrderForm
                  paper={paperOrderTransport}
                  accountId={accountId}
                  symbol={symbol}
                  onSymbolChange={setSymbol}
                  lastPrice={orderPrice}
                  orders={orders}
                  hedgeMode={hedgeMode}
                />
              ) : (
                <div className="flex flex-col items-center justify-center p-6 text-center text-gray-500 dark:text-gray-400 gap-3 border-b border-gray-200 dark:border-gray-700">
                  <span className="text-3xl opacity-30">🔑</span>
                  <p className="text-sm">Нет аккаунта Bybit. Добавьте API-ключи в настройках.</p>
                </div>
              )}
              <GridForm
                transport={paperOrderTransport}
                accountId={accountId ?? ''}
                symbol={symbol}
                onSymbolChange={setSymbol}
                hedgeMode={hedgeMode}
                lastPrice={orderPrice}
              />
              <div style={{ height: 280 }} className="flex-shrink-0">
                <Orderbook bids={bids} asks={asks} spread={spread} symbol={symbol} unavailable={!!paperId && paper.exchange === 'binance'} />
              </div>
            </>
          )}
          {rightTab === 'strategies' && (paperId ? renderPaperStrategies() : <TerminalStrategiesTab structureTrades={structureTrades} onSymbolChange={setSymbol} orders={orders} positions={positions} snapshotAccountId={live.snapshotAccountId} tickerPrices={tickerPrices} accountId={accountId} asAccountId={undefined} onStrategySelect={setSelectedStrategy} onCycleNumUpdate={(id, num) => setStrategyCycleNums(prev => ({ ...prev, [id]: num }))} onStrategiesChange={setStrategies} onPairTargetUpdate={setHedgePairTarget} freeMargin={freeMargin} hedgeBots={myBots} pairedClose={pairedClose} />)}
          {rightTab === 'bots' && renderBots()}
        </div>

      </div>{/* /Right panel */}

    </div>{/* /Desktop layout */}
      </div>
    </div>
    {eventsLogOpen && <RecentEventsModal snapshot={debugEvents} onClose={() => setEventsLogOpen(false)} />}
    </>
  )
}
