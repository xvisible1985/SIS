import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { getAccountPositions } from '../../api/accounts'
import type { Strategy } from '../../types'
import { resolveDirectPair } from '../../utils/strategyPairing'

const symbol = 'AVAXUSDT'
const labels: Record<Strategy['status'], string> = {
  active: 'Активна',
  finishing: 'Завершается',
  paused: 'На паузе',
  stopped: 'Остановлена',
}

function findPair(accountId: string, strategies: Strategy[]) {
  if (!accountId) return null
  const matching = strategies.filter(s => s.account_id === accountId && s.symbol === symbol && s.category === 'linear' && !s.bot_id)
  for (const hedge of matching) {
    if (hedge.strategy_type !== 'matrix' || hedge.direction !== 'short') continue
    const main = matching.find(s => s.id === hedge.hedged_strategy_id && s.strategy_type === 'grid' && s.direction === 'long')
    if (main) return resolveDirectPair(hedge, main)
  }
  return null
}

type Snapshot = { count: number; checkedAt: number }
type OverviewProps = {
  accountId: string
  strategies: Strategy[]
  snapshot?: Snapshot
  failed?: boolean
  pending?: boolean
  onRetry: () => void
  onOpen?: () => void
}

export function PilotPairOverview({ accountId, strategies, snapshot, failed, pending, onRetry, onOpen }: OverviewProps) {
  const pair = findPair(accountId, strategies)
  if (!pair) return null

  return (
    <section aria-label="Пара стратегий AVAXUSDT" className="shrink-0 rounded-xl border border-slate-400/20 bg-slate-400/5 p-3 text-sm dark:text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{symbol}</h2>
        {onOpen
          ? <button type="button" onClick={onOpen} className="min-h-11 rounded-lg px-3 text-blue-600 hover:bg-blue-500/10 dark:text-blue-300">Показать AVAXUSDT</button>
          : <Link to={`/terminal?symbol=${symbol}`} className="inline-flex min-h-11 items-center rounded-lg px-3 text-blue-600 hover:bg-blue-500/10 dark:text-blue-300">В терминал</Link>}
      </div>
      <dl className="grid gap-2 sm:grid-cols-2">
        <div><dt className="text-xs text-slate-500 dark:text-slate-400">Основная</dt><dd>Grid Long · {labels[pair.main.status]}</dd></div>
        <div><dt className="text-xs text-slate-500 dark:text-slate-400">Хедж</dt><dd>Matrix Short · {labels[pair.hedge.status]}</dd></div>
      </dl>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 border-t border-slate-400/20 pt-1 text-xs">
        <div role="status">
          {pending && <p>Сверяем позиции…</p>}
          {failed && <p>Не удалось сверить позиции</p>}
          {snapshot && (
            <p>
              {snapshot.count === 0 ? 'Открытых позиций нет' : `Открытые позиции: ${snapshot.count}`}
              {' · Снимок на '}
              <time dateTime={new Date(snapshot.checkedAt).toISOString()}>{new Date(snapshot.checkedAt).toLocaleTimeString('ru-RU')}</time>
            </p>
          )}
        </div>
        <button type="button" onClick={onRetry} disabled={pending} className="min-h-11 rounded-lg px-3 text-blue-600 hover:bg-blue-500/10 disabled:opacity-50 dark:text-blue-300">
          {failed ? 'Повторить' : 'Сверить позиции'}
        </button>
      </div>
    </section>
  )
}

type CardProps = Pick<OverviewProps, 'accountId' | 'strategies' | 'onOpen'>

export function PilotPairCard(props: CardProps) {
  if (!findPair(props.accountId, props.strategies)) return null
  return <PilotPairSnapshot key={props.accountId} {...props} />
}

function PilotPairSnapshot(props: CardProps) {
  const { accountId } = props
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [pending, setPending] = useState(true)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let cancelled = false
    getAccountPositions(accountId).then(result => {
      if (cancelled) return
      if (!result.ok || (result.positions !== null && !Array.isArray(result.positions))) {
        setFailed(true)
        return
      }
      const count = (result.positions ?? []).filter(position => position.symbol === symbol && Number(position.size) > 0).length
      setSnapshot({ count, checkedAt: Date.now() })
    }).catch(() => {
      if (!cancelled) setFailed(true)
    }).finally(() => {
      if (!cancelled) setPending(false)
    })
    return () => { cancelled = true }
  }, [accountId, revision])

  function retry() {
    setFailed(false)
    setPending(true)
    setRevision(value => value + 1)
  }

  return <PilotPairOverview {...props} snapshot={snapshot} failed={failed} pending={pending} onRetry={retry} />
}
