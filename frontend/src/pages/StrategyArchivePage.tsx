import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiClient } from '../api/client'
import { useSelectedAccount } from '../contexts/AccountContext'
import { LogVisualizerChart } from '../features/log-visualizer/LogVisualizerChart'
import { DEFAULT_LAYER_SETTINGS, type LVCandle, type LVLevel, type MergedEvent } from '../features/log-visualizer/types'

type ArchiveCard = {
  id: string
  symbol: string
  direction: string
  strategy_type: string
  status: string
  account_label: string
  exchange: string
  bot_name: string | null
  cycle_count: number
  ended_at: string
  pnl: number | null
}

type Cycle = {
  cycle_num: number
  started_at: string
  ended_at: string
  result: string | null
  pnl: number | null
}

type Leg = 'main' | 'hedge'
type Execution = {
  id: string
  leg: Leg
  kind: 'fill' | 'close'
  ts: string
  side: LVLevel['side']
  price: number | null
  qty: string | null
  level: number | null
  result: string | null
  pnl: number | null
  partial: boolean
}

type JournalEntry = {
  id: string
  leg: Leg
  ts: string
  message: string
  level: 'info' | 'warn' | 'error'
  source: string | null
}

type CycleData = {
  timeframe: string
  candles: LVCandle[]
  executions: Execution[]
  has_hedge: boolean
  cycles: Pick<Cycle, 'cycle_num' | 'started_at' | 'ended_at'>[]
  candle_status: 'available' | 'empty' | 'unavailable'
}

const archiveURL = '/strategies/archive'
const listPageSize = 40
const journalPageSize = 150
const button = 'rounded-lg border border-slate-700 px-3 py-1.5 text-xs hover:bg-slate-800 disabled:opacity-40'
const frame = 'rounded-xl border border-slate-800 bg-[#10141f]'
const select = 'cursor-pointer rounded-lg border border-slate-700 bg-[#10141f] px-3 py-1.5 text-xs text-[#f2f5fb] [color-scheme:dark] hover:border-[#4a7dff] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#4a7dff] [&>option]:bg-[#10141f] [&>option]:text-[#f2f5fb]'
const layers = { ...DEFAULT_LAYER_SETTINGS, showLogMarkers: false }
const dateTime = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'medium' })
const priceFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 10 })
const pnlFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2, signDisplay: 'exceptZero' })

const timestamp = (value: string) => dateTime.format(new Date(value))
const legName = (leg: Leg) => leg === 'hedge' ? 'Hedge' : 'Main'
const pnl = (value: number | null) => value === null ? '—' : `${pnlFormat.format(value)} USDT`
const resultLabels: Record<string, string> = { tp: 'TP', sl: 'SL', manual: 'Вручную', paired_close: 'Закрытие пары' }
const result = (value: string | null) => value ? resultLabels[value] ?? value : 'Причина неизвестна'

function useArchiveData<T>(path: string, offset?: number, accountId?: string, enabled = true) {
  const [request, setRequest] = useState<{ path: string; offset?: number; accountId?: string; data?: T; error?: boolean }>()
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    apiClient.get<T>(path, { signal: controller.signal, params: { offset, account_id: accountId } })
      .then(({ data }) => { if (!controller.signal.aborted) setRequest({ path, offset, accountId, data }) })
      .catch(() => { if (!controller.signal.aborted) setRequest({ path, offset, accountId, error: true }) })
    return () => controller.abort()
  }, [path, offset, accountId, enabled])
  return request?.path === path && request.offset === offset && request.accountId === accountId ? request : undefined
}

function PageControls({ offset, size, more, onChange }: { offset: number; size: number; more: boolean; onChange: (offset: number) => void }) {
  if (!offset && !more) return null
  return <div className="flex items-center justify-between gap-2 p-2 text-xs text-slate-400">
    <button className={button} disabled={!offset} onClick={() => onChange(offset - size)}>Назад</button>
    <span>Страница {Math.floor(offset / size) + 1}</span>
    <button className={button} disabled={!more} onClick={() => onChange(offset + size)}>Дальше</button>
  </div>
}

function executionText(item: Execution) {
  const action = item.kind === 'fill'
    ? `Исполнение L${item.level ?? '—'} · ${item.side === 'Buy' ? 'покупка' : 'продажа'}`
    : `${item.partial ? 'Частичное закрытие' : 'Закрытие'} · ${result(item.result)}`
  return [action, item.price === null ? null : priceFormat.format(item.price), item.qty, item.pnl === null ? null : pnl(item.pnl)].filter(Boolean).join(' · ')
}

function CycleReview({ path, cycle, totalPnl }: { path: string; cycle?: Cycle; totalPnl: number | null }) {
  const detail = useArchiveData<CycleData>(path)
  const cycles = detail?.data?.cycles
  const rangeStart = cycle?.started_at ?? cycles?.[0]?.started_at
  const rangeEnd = cycle?.ended_at ?? cycles?.reduce((latest, item) =>
    Date.parse(item.ended_at) > Date.parse(latest) ? item.ended_at : latest, cycles[0]?.ended_at ?? '')
  const boundaries = useMemo(() => cycle ? undefined : cycles?.map(item => ({
    cycleNum: item.cycle_num, start: Date.parse(item.started_at), end: Date.parse(item.ended_at),
  })), [cycle, cycles])
  const [offset, setOffset] = useState(0)
  const [leg, setLeg] = useState<Leg | 'both'>('both')
  const journalPath = leg === 'both' ? `${path}/events` : `${path}/events?leg=${leg}`
  const [view, setView] = useState<'executions' | 'journal'>('executions')
  const journal = useArchiveData<JournalEntry[]>(journalPath, offset, undefined, view === 'journal')
  const [focus, setFocus] = useState<{ time: number; id?: string }>()
  const showLeg = (name: Leg) => leg === 'both' || name === leg
  const chartEvents = useMemo<MergedEvent[]>(() => (detail?.data?.executions ?? [])
    .filter(item => item.price !== null && (leg === 'both' || item.leg === leg))
    .map(item => {
      const tsMs = Date.parse(item.ts)
      const label = item.kind === 'close'
        ? (item.partial ? 'Част. выход' : 'Выход')
        : `L${item.level ?? '—'}`
      return {
        tsMs, kind: 'level', label, markerText: detail?.data?.has_hedge ? `${legName(item.leg)} ${label}` : label,
        level: {
          tsMs, levelIdx: item.level ?? 0, side: item.side, filledPrice: item.price ?? 0,
          qty: item.qty ?? '', sizeUsdt: 0, status: 'filled',
        },
      }
    }), [detail?.data, leg])
  const executions = detail?.data?.executions.filter(item => showLeg(item.leg)) ?? []
  const entries = journal?.data?.slice(0, journalPageSize) ?? []
  const intervalMs = detail?.data ? Number.parseInt(detail.data.timeframe) * (
    detail.data.timeframe.endsWith('d') ? 86_400_000 : detail.data.timeframe.endsWith('h') ? 3_600_000 : 60_000
  ) : undefined

  function selectCandle(time: number) {
    const execution = executions.find(item => {
      const at = Date.parse(item.ts)
      return at >= time && at < time + (intervalMs ?? 60_000)
    })
    if (!execution) return
    setView('executions')
    setFocus({ time: Date.parse(execution.ts), id: execution.id })
  }

  return <>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2 text-xs text-slate-400">
      {rangeStart && rangeEnd && <span>{timestamp(rangeStart)} — {timestamp(rangeEnd)}</span>}
      <span>{cycle ? `${result(cycle.result)} · ${pnl(cycle.pnl)}` : pnl(totalPnl)}</span>
      {detail?.data?.has_hedge && <label className="ml-auto">Нога{' '}
        <select className={select} value={leg} onChange={e => { setLeg(e.target.value as Leg | 'both'); setOffset(0); setFocus(undefined) }}>
          <option value="both">Обе</option><option value="main">Main</option><option value="hedge">Hedge</option>
        </select>
      </label>}
    </div>
    <div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className={`${frame} overflow-hidden`}>
        {detail?.data?.timeframe && <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-3 py-2 text-xs text-slate-400">
          <span>{detail.data.timeframe}</span>
          {boundaries?.length ? <span>Пунктир — начало и конец циклов</span> : null}
        </div>}
        <div className="h-[420px] min-w-0">
          {detail?.data?.candles.length ? <LogVisualizerChart
            candles={detail.data.candles} events={chartEvents} layerSettings={layers}
            archiveViewport={{ intervalMs: intervalMs ?? 60_000, focusTime: focus?.time,
              cycleStart: Date.parse(rangeStart ?? ''), cycleEnd: Date.parse(rangeEnd ?? ''), boundaries, onSelect: selectCandle }}
          /> : <div className="p-4 text-sm text-slate-400">
            {detail?.error ? 'Не удалось загрузить свечи и исполнения' : detail ? (detail.data?.candle_status === 'unavailable' ? 'Биржа временно недоступна' : 'За этот период свечи недоступны') : 'Загружаем график и исполнения…'}
          </div>}
        </div>
      </div>
      <div className={`${frame} flex h-[455px] min-w-0 flex-col overflow-hidden`}>
        <div className="flex shrink-0 gap-2 border-b border-slate-800 p-2">
          <button className={button} aria-pressed={view === 'executions'} onClick={() => setView('executions')}>Исполнения</button>
          <button className={button} aria-pressed={view === 'journal'} onClick={() => setView('journal')}>Лог</button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {view === 'executions' ? <>
            {executions.length === 0 && <p className="p-3 text-xs text-slate-400">
              {detail?.error ? 'Не удалось загрузить исполнения' : detail ? 'Нет сохранённых исполнений' : 'Загрузка…'}
            </p>}
            {executions.map(item => <TimelineRow key={item.id} id={item.id} ts={item.ts} leg={item.leg}
              text={executionText(item)} focus={focus?.id} onSelect={setFocus} showLeg={detail?.data?.has_hedge} />)}
          </> : <>
            {entries.length === 0 && <p className="p-3 text-xs text-slate-400">
              {journal?.error ? 'Не удалось загрузить лог' : journal ? 'На этой странице записи отсутствуют' : 'Загрузка…'}
            </p>}
            {entries.map(item => <TimelineRow key={item.id} id={item.id} ts={item.ts} leg={item.leg}
              text={item.message} focus={focus?.id} onSelect={setFocus} showLeg={detail?.data?.has_hedge}
              severity={item.level} source={item.source} />)}
          </>}
        </div>
        {view === 'journal' && <PageControls offset={offset} size={journalPageSize}
          more={(journal?.data?.length ?? 0) > journalPageSize} onChange={setOffset} />}
      </div>
    </div>
  </>
}

function TimelineRow({ id, ts, leg, text, focus, onSelect, showLeg, severity, source }: {
  id: string; ts: string; leg: Leg; text: string; focus?: string; onSelect: (focus: { time: number; id: string }) => void
  showLeg?: boolean; severity?: JournalEntry['level']; source?: string | null
}) {
  return <button aria-pressed={focus === id} onClick={() => onSelect({ time: Date.parse(ts), id })}
    className={`block w-full border-b border-slate-800 px-3 py-2 text-left text-xs hover:bg-slate-800 ${focus === id ? 'bg-slate-800' : ''}`}>
    <span className="mb-1 block text-slate-400">{timestamp(ts)}{showLeg && ` · ${legName(leg)}`}{source && ` · ${source}`}</span>
    <span className={`block break-words whitespace-pre-wrap ${severity === 'error' ? 'text-rose-300' : severity === 'warn' ? 'text-amber-300' : ''}`}>{text}</span>
  </button>
}

function StrategyReview({ card }: { card: ArchiveCard }) {
  const path = `${archiveURL}/${card.id}/cycles`
  const [offset, setOffset] = useState(0)
  const request = useArchiveData<Cycle[]>(path, offset)
  const cycles = request?.data?.slice(0, listPageSize) ?? []
  const [cycleNum, setCycleNum] = useState<number>()
  const selected = cycles.find(item => item.cycle_num === cycleNum)
  const selection = selected?.cycle_num ?? 'all'
  return <section className="min-w-0 flex-1">
    <h2 className="text-lg font-semibold">{card.symbol} · {card.direction.toUpperCase()}</h2>
    <p className="mb-3 text-xs text-slate-400">{card.account_label} · {card.exchange} · {card.bot_name ?? card.strategy_type}</p>
    <label className="flex items-center gap-2 text-sm">Циклы
      <select className={select} value={selection} onChange={e => setCycleNum(e.target.value === 'all' ? undefined : Number(e.target.value))}>
        <option value="all">Все циклы</option>
        {cycles.map(item => <option key={item.cycle_num} value={item.cycle_num}>№ {item.cycle_num} · {timestamp(item.started_at)}</option>)}
      </select>
    </label>
    {request?.error && <p className="text-xs text-rose-300">Не удалось загрузить список циклов</p>}
    <PageControls offset={offset} size={listPageSize} more={(request?.data?.length ?? 0) > listPageSize} onChange={setOffset} />
    <CycleReview key={selection} cycle={selected} totalPnl={card.pnl} path={`${path}/${selection}`} />
  </section>
}

function StrategyArchive({ accountId }: { accountId?: string }) {
  const [offset, setOffset] = useState(0)
  const [cardId, setCardId] = useState('')
  const request = useArchiveData<ArchiveCard[]>(archiveURL, offset, accountId)
  const cards = request?.data?.slice(0, listPageSize) ?? []
  const selected = cards.find(card => card.id === cardId)
  return <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
    <aside className={`${frame} self-start p-2`}>
      {cards.length === 0 && <p className="p-2 text-sm text-slate-400">
        {request?.error ? 'Не удалось загрузить архив' : request ? 'Завершённых циклов пока нет' : 'Загружаем архив…'}
      </p>}
      <div className="grid max-h-[68vh] gap-1 overflow-y-auto">
        {cards.map(card => <button key={card.id} aria-pressed={card.id === cardId} onClick={() => setCardId(card.id)}
          className={`rounded-lg border px-3 py-2 text-left hover:bg-slate-800 ${card.id === cardId ? 'border-blue-500 bg-slate-800' : 'border-slate-800'}`}>
          <span className="flex justify-between gap-1 text-xs"><b>{card.symbol} · {card.direction.toUpperCase()}</b><span>{pnl(card.pnl)}</span></span>
          <span className="mt-1 block text-xs text-slate-400">{card.account_label} · {card.bot_name ?? card.strategy_type}</span>
          <span className="mt-1 block text-xs text-slate-400">Циклов {card.cycle_count} · {timestamp(card.ended_at)}{card.status === 'active' ? ' · Работает' : ''}</span>
        </button>)}
      </div>
      <PageControls offset={offset} size={listPageSize} more={(request?.data?.length ?? 0) > listPageSize} onChange={setOffset} />
    </aside>
    {selected && <StrategyReview key={selected.id} card={selected} />}
    {!selected && cards.length > 0 && <p className="text-sm text-slate-400">Выберите стратегию, чтобы посмотреть её циклы</p>}
  </div>
}

export function StrategyArchivePage() {
  const { selectedAccountId } = useSelectedAccount()
  const [onlySelected, setOnlySelected] = useState(false)
  const accountId = onlySelected ? selectedAccountId : undefined
  return <main className="h-full overflow-y-auto bg-[#0a0d14] p-4 text-slate-200 md:p-6">
    <div className="mb-4 flex flex-wrap items-center gap-3">
      <Link to="/terminal?tab=strategies" className="text-sm text-blue-400">← Терминал</Link>
      <h1 className="text-xl font-semibold">Архив стратегий</h1>
      {selectedAccountId && <label className="ml-auto flex items-center gap-2 text-xs text-slate-400">
        <input type="checkbox" checked={onlySelected} onChange={e => setOnlySelected(e.target.checked)} />
        Текущий биржевой аккаунт
      </label>}
    </div>
    <StrategyArchive key={accountId || 'all'} accountId={accountId} />
  </main>
}
