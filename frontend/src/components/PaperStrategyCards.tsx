import { useEffect, useState } from 'react'
import { apiClient } from '../api/client'
import type { Position, Strategy, StrategyEvent, StrategyState, WsMsg } from '../types'
import { HedgePairCard } from './strategies/HedgePairCard'
import { StrategyCard } from './strategies/StrategyCard'

interface Props {
  accountId?: string
  positions: (Position & { source?: string })[]
  selectedSymbol: string
  isMobile?: boolean
  loading?: boolean
  hasMarkPrice?: boolean
  onSelect: (symbol: string) => void
}

const pairedClose = new Map<string, WsMsg & { type: 'paired_close' }>()
const noop = () => {}

function strategyFromPosition(accountId: string, position: Position): Strategy {
  return {
    id: `paper:${accountId}:${position.symbol}:${position.positionIdx}`,
    account_id: accountId, symbol: position.symbol, category: position.category,
    direction: position.side === 'Buy' ? 'long' : 'short', status: 'active',
    strategy_type: 'manual', hedge_mode: position.positionIdx !== 0,
    bot_name: 'AI-Bot', grid_levels: 0, grid_active: 0, max_stop_active: 0,
    grid_step_pct: 0, grid_size_usdt: 0, entry_order_type: 'limit',
    tp_mode: 'total', tp_pct: null, sl_type: 'conditional', sl_pct: null,
    signal_filter: false, signal_configs: [], steps: null,
    leverage: Number(position.leverage), margin_type: 'cross',
    trailing_stop_enabled: false, trailing_activation_pct: null, trailing_callback_pct: null,
    created_at: '', updated_at: '', volume_usdt: position.sizeUsdt,
    active_levels: 0, last_pnl: 0,
  }
}

function stateFromPosition(position: Position): StrategyState {
  return {
    cycle_num: 0, avg_entry: Number(position.entryPrice), start_price: Number(position.entryPrice),
    started_at: '', volume_usdt: position.sizeUsdt, tp_order_id: '', sl_order_id: '', levels: [],
  }
}

export function PaperStrategyCards({ accountId = '', positions, selectedSymbol, hasMarkPrice = true, isMobile = false, loading = false, onSelect }: Props) {
  const [expanded, setExpanded] = useState<string>()
  const [journal, setJournal] = useState<(StrategyEvent & { symbol?: string })[]>([])

  useEffect(() => {
    if (!accountId || !expanded) return
    const controller = new AbortController()
    const load = () => apiClient.get<Array<{ symbol?: string; created_at: string; message: string }>>(
      `/paper-accounts/${accountId}/events`, { signal: controller.signal },
    ).then(({ data }) => {
      if (!controller.signal.aborted) setJournal(data.map(event => ({ ...event, level: 'info' })))
    }).catch(() => {})
    void load()
    const timer = window.setInterval(load, 10_000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [accountId, expanded])

  const groups = new Map<string, Position[]>()
  for (const position of positions) {
    if (position.source !== 'AI-Bot') continue
    const visible = hasMarkPrice && selectedSymbol === position.symbol
      ? position
      : { ...position, unrealisedPnl: '' }
    const legs = groups.get(position.symbol) ?? []
    legs.push(visible)
    groups.set(position.symbol, legs)
  }
  if (!groups.size) return <div className="p-8 text-center text-sm text-gray-400">{loading ? "Загрузка…" : "Нет стратегий"}</div>

  return (
    <div className={isMobile ? "flex-1 overflow-auto p-2 strategies-scroll space-y-3" : "flex-1 overflow-auto p-2 strategies-scroll space-y-1.5"}>
      {[...groups].map(([symbol, legs]) => {
        const first = legs.find(leg => leg.positionIdx === 1) ?? legs[0]
        const second = first.positionIdx === 1 ? legs.find(leg => leg.positionIdx === 2) : undefined
        const main = strategyFromPosition(accountId, first)
        const events = journal.filter(event => !event.symbol || event.symbol === symbol)
        const select = () => onSelect(symbol)
        const toggle = () => {
          select()
          setExpanded(current => current === symbol ? undefined : symbol)
        }

        const cardStyle = { zoom: isMobile ? '0.82' : '0.96' }
        if (second) {
          return (
            <div key={symbol} style={cardStyle}>
            <HedgePairCard main={main} hedge={strategyFromPosition(accountId, second)}
              accounts={[]} orders={[]} positions={legs} pairedClose={pairedClose}
              onEdit={noop} onChanged={noop} onSelect={select} isOpen={expanded === symbol} onToggleOpen={toggle}
              selectedStrategyId={selectedSymbol === symbol ? main.id : null}
              snapshot={{ mainEntry: Number(first.entryPrice), hedgeEntry: Number(second.entryPrice), events }}
            />
            </div>
          )
        }
        return (
          <div key={symbol} style={cardStyle}>
          <StrategyCard strategy={main} accounts={[]} orders={[]} positions={legs}
            onEdit={noop} onChanged={noop} onSelect={toggle} isOpen={expanded === symbol} onToggleOpen={toggle}
            selected={selectedSymbol === symbol} snapshot={{ state: stateFromPosition(first), events }}
          />
          </div>
        )
      })}
    </div>
  )
}
