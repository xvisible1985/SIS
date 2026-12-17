import { apiClient } from './client'
import type { Strategy, StrategyState, StrategyEvent, StrategyFormData, CycleAuditData, HedgeSession, PairTradeSummary } from '../types'

export async function listStrategies(asAccountId?: string): Promise<Strategy[]> {
  const params = asAccountId ? { as_account_id: asAccountId } : undefined
  const res = await apiClient.get<Strategy[]>('/strategies', { params })
  return res.data
}

export async function createStrategy(data: StrategyFormData): Promise<{ id: string }> {
  const res = await apiClient.post<{ id: string }>('/strategies', data)
  return res.data
}

export async function updateStrategy(
  id: string,
  data: StrategyFormData,
  opts?: { applyToBot?: boolean },
): Promise<void> {
  await apiClient.put(`/strategies/${id}`, opts?.applyToBot ? { ...data, applyToBot: true } : data)
}

export async function setStrategyStatus(
  id: string,
  status: 'active' | 'finishing' | 'stopped'
): Promise<void> {
  await apiClient.post(`/strategies/${id}/status`, { status })
}

export async function deleteStrategy(id: string): Promise<void> {
  await apiClient.delete(`/strategies/${id}`)
}

export async function requestStructureClose(id: string): Promise<void> {
  await apiClient.post(`/strategies/${encodeURIComponent(id)}/close`)
}

export async function getStrategyState(id: string, signal?: AbortSignal): Promise<StrategyState> {
  const res = await apiClient.get<StrategyState>(`/strategies/${id}/state`, { signal })
  return res.data
}

export async function getStrategyEvents(
  id: string,
  params?: { level?: string; date?: string; limit?: number; offset?: number }
): Promise<{ total: number; events: StrategyEvent[] }> {
  const res = await apiClient.get<{ total: number; events: StrategyEvent[] } | StrategyEvent[]>(`/strategies/${id}/events`, { params })
  const data = res.data
  if (Array.isArray(data)) {
    return { total: data.length, events: data }
  }
  return { total: data.total ?? data.events?.length ?? 0, events: data.events ?? [] }
}

export async function getCycleAudit(id: string): Promise<CycleAuditData> {
  const res = await apiClient.get<CycleAuditData>(`/strategies/${id}/cycle-audit`)
  return res.data
}

export async function restartCycle(id: string): Promise<void> {
  await apiClient.post(`/strategies/${id}/cycle-restart`)
}

export async function dismissManualAlert(id: string): Promise<void> {
  await apiClient.post(`/strategies/${id}/dismiss-alert`)
}

export async function detachFromBot(id: string): Promise<void> {
  await apiClient.post(`/strategies/${id}/detach`)
}

export interface DetachPositionData {
  size: string
  side: string          // "Buy" | "Sell" — exchange side of the hedge position
  entry_price: string   // required for action="adopt"
  position_idx: number  // Bybit positionIdx for reduce-only close
}

export async function detachWithAction(
  id: string,
  action: 'adopt' | 'close' | 'leave',
  opts: {
    addBlacklist?: boolean
    position?: DetachPositionData
  } = {}
): Promise<void> {
  await apiClient.post(`/strategies/${id}/detach`, {
    action,
    add_blacklist: opts.addBlacklist ?? false,
    position: opts.position,
  })
}

export async function addBotBlacklist(botId: string, symbol: string): Promise<void> {
  await apiClient.post(`/bots/${botId}/blacklist-add`, { symbol })
}

export interface InstrumentConstraints {
  tick_size: number
  qty_step: number
  min_qty: number
  max_leverage: number
  min_notional_value: number
  min_order_usdt: number
}

const instrConstraintsCache = new Map<string, { data: InstrumentConstraints; ts: number }>()

// exchange picks which exchange's own precision rules (tick/step/minimums) the backend
// looks up — defaults to "bybit" for callers that don't pass an account's exchange
// (matches the /instrument-info endpoint's own default). Pass the account's actual
// exchange whenever this is used to size/round a real order: rounding a Binance order
// against Bybit's rules (or vice versa) is exactly what caused the live Binance
// "-1111 Precision is over the maximum defined for this asset" rejection (Plan #4b/#4c).
export async function getInstrumentConstraints(symbol: string, category = 'linear', exchange = 'bybit'): Promise<InstrumentConstraints> {
  const key = `${exchange}:${category}:${symbol}`
  const cached = instrConstraintsCache.get(key)
  if (cached && Date.now() - cached.ts < 5 * 60_000) return cached.data
  const res = await apiClient.get<InstrumentConstraints>(`/instrument-info?symbol=${symbol}&category=${category}&exchange=${exchange}`)
  instrConstraintsCache.set(key, { data: res.data, ts: Date.now() })
  return res.data
}

export async function getHedgeSession(strategyId: string, mainId?: string): Promise<HedgeSession | null> {
  try {
    const res = await apiClient.get<HedgeSession>(`/strategies/${strategyId}/hedge-session`, { params: { main_id: mainId } })
    return res.data
  } catch {
    return null
  }
}

export async function getPairTradeSummary(strategyId: string, otherId: string): Promise<PairTradeSummary | null> {
  try {
    const res = await apiClient.get<PairTradeSummary>(`/strategies/${strategyId}/pair-trade-summary`, {
      params: { other_id: otherId },
    })
    return res.data
  } catch {
    return null
  }
}

export async function getStrategyCumulativePnl(strategyId: string): Promise<number | null> {
  try {
    const res = await apiClient.get<{ cumulative_pnl: number }>(`/strategies/${strategyId}/cumulative-pnl`)
    return res.data.cumulative_pnl
  } catch {
    return null
  }
}

export async function bindStrategiesToBot(
  strategyAId: string,
  strategyBId: string,
  botId: string,
): Promise<void> {
  await apiClient.post('/strategies/bind', {
    strategy_a_id: strategyAId,
    strategy_b_id: strategyBId,
    bot_id: botId,
  })
}
