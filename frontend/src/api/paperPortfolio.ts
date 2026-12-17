import { apiClient } from './client'
import type { DashboardData, DashboardPeriod, DepositDay, RecentTrade } from './dashboard'
import type { TradeHistoryParams, TradeHistoryResponse, TradeHistoryRow } from './tradeHistory'
import type { Position } from '../types'

interface PaperAccountSummary {
  id: string
  label: string
  bot_name: string | null
  bot_enabled: boolean
  bot_state?: { unrealized: number }
}

interface PaperSnapshot {
  deposit: number
  realized: number
  positions: { symbol: string; position_idx: number; quantity: number; entry_price: number }[]
  fills: PaperFill[]
}

interface PaperFill {
  id: string
  symbol: string
  side: 'Buy' | 'Sell'
  source?: string | null
  quantity: number
  price: number
  fee: number
  realized_pnl: number
  net_pnl?: number | null
  executed_at: string
}

const days: Record<Exclude<DashboardPeriod, 'all'>, number> = { '1d': 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365 }

async function loadPaperPortfolio(accountId: string) {
  const [{ data: snapshot }, { data: accounts }] = await Promise.all([
    apiClient.get<PaperSnapshot>('/paper-accounts/' + encodeURIComponent(accountId) + '/trading'),
    apiClient.get<PaperAccountSummary[]>('/paper-accounts'),
  ])
  const account = accounts.find(candidate => candidate.id === accountId)
  // A non-null AI net result marks the complete cycle. Manual fills currently
  // identify closed quantity only when the simulator recorded realized P&L.
  const trades = snapshot.fills.flatMap((fill): TradeHistoryRow[] => {
    const isBot = fill.source === 'AI-Bot'
    if (isBot ? fill.net_pnl == null : fill.realized_pnl === 0) return []
    return [{
      id: fill.id, strategy_id: null, bot_id: isBot ? accountId : null,
      bot_name: isBot ? account?.bot_name || 'AI-Bot' : null, account_id: accountId,
      symbol: fill.symbol, category: 'linear', direction: fill.side === 'Sell' ? 'long' : 'short',
      cycle_num: 0, result: isBot ? (fill.net_pnl! > 0 ? 'tp' : 'sl') : 'manual',
      source: isBot ? 'strategy' : 'manual', avg_entry: null,
      exit_price: fill.price, qty: fill.quantity, volume_usdt: fill.price * fill.quantity,
      pnl: isBot ? null : fill.realized_pnl, pnl_pct: null, fees: fill.fee, funding: 0,
      net_pnl: isBot ? fill.net_pnl! : fill.realized_pnl - fill.fee,
      opened_at: '', closed_at: fill.executed_at,
    }]
  })
  return { snapshot, account, trades }
}

function mapRecent(trade: TradeHistoryRow): RecentTrade {
  return {
    id: trade.id, symbol: trade.symbol, direction: trade.direction, result: trade.result,
    bot_name: trade.bot_name, pnl: trade.net_pnl, pnl_pct: trade.pnl_pct, closed_at: trade.closed_at,
  }
}

function calcStats(trades: TradeHistoryRow[]) {
  const wins = trades.filter(trade => trade.net_pnl > 0)
  const losses = trades.filter(trade => trade.net_pnl < 0)
  const gains = wins.reduce((sum, trade) => sum + trade.net_pnl, 0)
  const lost = -losses.reduce((sum, trade) => sum + trade.net_pnl, 0)
  const net = gains - lost
  const byPnl = trades.map(trade => trade.net_pnl)
  return {
    total: trades.length, wins: wins.length, losses: losses.length,
    win_rate: trades.length ? wins.length / trades.length * 100 : 0,
    total_pnl: net, avg_pnl: trades.length ? net / trades.length : 0,
    best_trade: trades.length ? Math.max(...byPnl) : null,
    worst_trade: trades.length ? Math.min(...byPnl) : null,
    profit_factor: lost > 0 ? gains / lost : 0,
  }
}

function withinPeriod(period: DashboardPeriod, date: string) {
  return period === 'all' || Date.parse(date) >= Date.now() - days[period] * 86400000
}

export async function getPaperRecentTrades(accountId: string, period: DashboardPeriod, limit: number, offset: number) {
  const { trades } = await loadPaperPortfolio(accountId)
  const rows = trades.filter(trade => withinPeriod(period, trade.closed_at))
  return { trades: rows.slice(offset, offset + limit).map(mapRecent), has_more: rows.length > offset + limit }
}

export async function getPaperDashboard(accountId: string, period: DashboardPeriod) {
  const { snapshot, account, trades } = await loadPaperPortfolio(accountId)
  const filtered = trades.filter(trade => withinPeriod(period, trade.closed_at))
  const granularity = period === '1d' ? 'hour' : 'day'
  const buckets = new Map<string, { day: string; pnl: number; trades: number; wins: number }>()
  for (const trade of filtered) {
    const day = granularity === 'hour' ? trade.closed_at.slice(0, 13) + ':00:00Z' : trade.closed_at.slice(0, 10)
    const bucket = buckets.get(day) ?? { day, pnl: 0, trades: 0, wins: 0 }
    bucket.pnl += trade.net_pnl
    bucket.trades++
    if (trade.net_pnl > 0) bucket.wins++
    buckets.set(day, bucket)
  }
  const dailyPnl = [...buckets.values()].sort((a, b) => a.day.localeCompare(b.day))
  const stats = calcStats(filtered)
  const bot = calcStats(filtered.filter(trade => trade.bot_id === accountId))
  const data: DashboardData = {
    stats, granularity, daily_pnl: dailyPnl, equity_series: [],
    recent_trades: filtered.slice(0, 10).map(mapRecent),
    bot_stats: account?.bot_name ? [{
      bot_id: accountId, name: account.bot_name, status: account.bot_enabled ? 'active' : 'stopped',
      trades: bot.total, wins: bot.wins, pnl: bot.total_pnl,
    }] : [],
  }
  const positions: Position[] = snapshot.positions.map(position => ({
    symbol: position.symbol, side: position.quantity > 0 ? 'Buy' : 'Sell',
    size: String(Math.abs(position.quantity)), sizeUsdt: Math.abs(position.quantity) * position.entry_price,
    entryPrice: String(position.entry_price), markPrice: '', liqPrice: '',
    unrealisedPnl: '', unrealisedPnlPct: '', leverage: '1', positionIdx: position.position_idx, category: 'linear',
  }))
  return {
    data, label: account?.label ?? '', positions,
    equity: snapshot.deposit + snapshot.realized + (account?.bot_state?.unrealized ?? 0),
  }
}

export async function getPaperDeposit(accountId: string, period: DashboardPeriod): Promise<DepositDay[]> {
  const { snapshot, trades } = await loadPaperPortfolio(accountId)
  const balances = new Map<string, { realized: number; fees: number; trades: number }>()
  const closedDays = new Map(trades.map(trade => [trade.id, trade.closed_at.slice(0, 10)]))
  for (const fill of snapshot.fills) {
    const isBot = fill.source === 'AI-Bot'
    if (isBot && fill.net_pnl == null) continue
    const day = fill.executed_at.slice(0, 10)
    const balance = balances.get(day) ?? { realized: 0, fees: 0, trades: 0 }
    balance.realized += isBot ? fill.net_pnl! : fill.realized_pnl
    // The AI cycle net already includes every commission in the cycle.
    if (!isBot) balance.fees -= fill.fee
    if (closedDays.has(fill.id)) balance.trades++
    balances.set(day, balance)
  }
  const sums = [...balances.entries()].sort(([a], [b]) => a.localeCompare(b))
  // The account total includes fills older than the snapshot window. Anchor the
  // reconstructed balance to that total so the final clean balance stays exact.
  let equity = snapshot.deposit + snapshot.realized - sums.reduce((sum, [, day]) => sum + day.realized + day.fees, 0)
  return sums.flatMap(([day, values]) => {
    const open = equity
    const result = values.realized + values.fees
    equity += result
    if (!withinPeriod(period, day + 'T23:59:59Z')) return []
    return [{
      day, equity_open: open, equity_close: equity, change_usd: result,
      result_usd: result, result_pct: open ? result / open * 100 : 0,
      realized_usd: values.realized, fees_usd: values.fees, funding_usd: 0, positions_usd: 0,
      deposits_usd: 0, withdrawals_usd: 0, trades: values.trades, live: false, unrealized_usd: null,
      unrealized_pct: null, clean_close: equity, estimated: true, dd_worst_usd: null, dd_worst_pct: null,
    }]
  })
}

export async function getPaperTradeFilters(accountId: string) {
  const { trades, account } = await loadPaperPortfolio(accountId)
  return { symbols: [...new Set(trades.map(trade => trade.symbol))].sort(), botName: account?.bot_name ?? null }
}

export async function getPaperTradeHistory(accountId: string, params: TradeHistoryParams): Promise<TradeHistoryResponse> {
  const { trades } = await loadPaperPortfolio(accountId)
  const filtered = trades.filter(trade =>
    !params.strategy_id &&
    (!params.bot_id || trade.bot_id === params.bot_id) &&
    (!params.symbol || trade.symbol === params.symbol) &&
    (!params.source || trade.source === params.source) &&
    (!params.result || trade.result === params.result) &&
    (!params.from || Date.parse(trade.closed_at) >= Date.parse(params.from)) &&
    (!params.to || Date.parse(trade.closed_at) <= Date.parse(params.to)),
  )
  const sortValue = (trade: TradeHistoryRow) => {
    switch (params.sort_by) {
      case 'symbol': return trade.symbol
      case 'direction': return trade.direction
      case 'result': return trade.result
      case 'bot_name': return trade.bot_name ?? ''
      case 'volume_usdt': return trade.volume_usdt ?? 0
      case 'pnl': return trade.net_pnl
      case 'pnl_gross': return trade.pnl ?? 0
      case 'fees': return trade.fees
      case 'funding':
      case 'duration': return 0
      default: return Date.parse(trade.closed_at)
    }
  }
  filtered.sort((a, b) => {
    const first = sortValue(a)
    const second = sortValue(b)
    const order = typeof first === 'number' && typeof second === 'number' ? first - second : String(first).localeCompare(String(second))
    return params.sort_dir === 'asc' ? order : -order
  })
  const limit = params.limit ?? 50
  const offset = params.offset ?? 0
  const summary = calcStats(filtered)
  return {
    stats: {
      ...summary,
      total_pnl: filtered.reduce((total, trade) => total + (trade.pnl ?? 0), 0),
      total_net_pnl: summary.total_pnl,
      total_fees: filtered.reduce((total, trade) => total + trade.fees, 0),
      total_funding: 0,
    },
    trades: filtered.slice(offset, offset + limit), total: filtered.length, limit, offset,
  }
}
