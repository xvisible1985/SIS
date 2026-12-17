import { useEffect, useState } from 'react'
import { apiClient } from '../../../api/client'
import type { HedgeActivationCheck } from '../../../types'
import { SIGNALS } from '../../indicators/signals'

const reason: Record<string, string> = {
  invalid_position: 'Не удалось прочитать цену входа или текущую цену',
  filtered: 'Позиция исключена фильтрами бота',
  already_hedged: 'Для позиции уже есть стратегия хеджа',
  no_cycle: 'У основной стратегии нет активного цикла',
  waiting_grid: 'Ждём исполнения последнего уровня сетки',
  waiting_threshold: 'Порог активации не достигнут',
  invalid_signal: 'Настройки сигнала не прошли проверку',
  waiting_signal: 'Сигнал активации не подтверждён',
  instrument_blocked: 'Вход по инструменту недоступен. Проверьте разрешение на акции и металлы.',
  slot_conflict: 'Место под хедж занято',
  not_created: 'Новая стратегия хеджа не создана',
  creation_failed: 'Не удалось создать стратегию хеджа',
  activated: 'Стратегия хеджа создана',
}

const direction: Record<string, string> = { buy: 'Buy', sell: 'Sell', neutral: 'Нейтрально' }
const thresholds = ['От последнего ордера', 'Просадка', 'P&L', 'ROI']
const formatValue = (value: number, unit?: string) => {
  const formatted = value.toLocaleString('ru-RU', { maximumFractionDigits: 2 })
  return unit === '%' ? formatted + '%' : [formatted, unit].filter(Boolean).join(' ')
}

export function HedgeActivationCheckView({ check, historical = false }: { check: HedgeActivationCheck; historical?: boolean }) {
  const checkedAt = new Date(check.checked_at).toLocaleTimeString('ru-RU')
  const threshold = check.threshold_result
  const confirmed = !!check.signal_state && check.signal_state === check.required_signal

  return (
    <section className="rounded-lg border border-white/10 bg-black/10 px-3 py-2 text-sm text-slate-200">
      <h4 className="m-0 font-semibold">
        {historical ? 'При активации хеджа' : `${check.symbol} · ${check.main_direction === 'long' ? 'Long → Short' : 'Short → Long'}`}
      </h4>
      {!historical && (
        <p className={check.result === 'activated' || check.result === 'already_hedged' ? 'my-1 text-emerald-300' : 'my-1 text-amber-300'}>
          {reason[check.result] ?? 'Проверка завершена'}
        </p>
      )}
      {threshold && (
        <div className="mt-1 flex flex-wrap justify-between gap-x-3 gap-y-1">
          <span>{thresholds[check.threshold_type] ?? 'Порог активации'}</span>
          <span className={threshold === 'not_met' ? 'text-amber-300' : 'text-emerald-300'}>
            {threshold === 'forced' ? 'Принудительная активация' : threshold === 'met' ? 'Порог достигнут' : 'Порог не достигнут'}
            {check.actual != null && check.threshold != null && ` · ${formatValue(check.actual, check.unit)} при пороге ${formatValue(check.threshold, check.unit)}`}
          </span>
        </div>
      )}
      {!!check.signals?.length && (
        <div className="mt-2 border-t border-white/10 pt-2">
          <div className="text-xs text-slate-400">
            {check.signals.map(signal => [
              SIGNALS.find(item => item.id === signal.name)?.name ?? signal.name,
              signal.timeframe,
            ].filter(Boolean).join(' · ')).join(', ')}
          </div>
          <div className={confirmed ? 'text-emerald-300' : 'text-amber-300'}>
            {check.signal_state ? direction[check.signal_state] ?? check.signal_state : 'Сигнал не проверялся'}
            {confirmed ? ' · подтверждён' : check.required_signal && ` · нужен ${direction[check.required_signal] ?? check.required_signal}`}
            {check.signal_timeframe && <span className="text-slate-400"> · TF проверки {check.signal_timeframe}</span>}
          </div>
        </div>
      )}
      <p className="mb-0 mt-2 text-xs text-slate-400">Последняя проверка · {checkedAt}</p>
    </section>
  )
}

type ChecksResponse = { bot_status: string; check_status?: string; checks: HedgeActivationCheck[] }

export function HedgeActivationDetails({ botId }: { botId: string }) {
  const [open, setOpen] = useState(false)
  const [response, setResponse] = useState<ChecksResponse>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let pending = false
    setResponse(undefined)
    setFailed(false)
    const load = async () => {
      if (pending) return
      pending = true
      try {
        const { data } = await apiClient.get<ChecksResponse>(`/bots/${botId}/hedge-activation`, { signal: controller.signal })
        if (!controller.signal.aborted) {
          setResponse(data)
          setFailed(false)
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      } finally {
        pending = false
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), 15_000)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [open, botId])

  const stale = response?.checks.length && response.checks.every(check => Date.now() - Date.parse(check.checked_at) > 120_000)
  return (
    <details className="mx-3 my-2 border-t border-white/10 pt-2" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium text-slate-200">Активация хеджа</summary>
      {open && (
        <div className="mt-2 flex flex-col gap-2">
          {failed ? <p className="m-0 text-sm text-amber-300">Не удалось обновить статус хеджа</p>
            : !response ? <p className="m-0 text-sm text-slate-400">Загрузка…</p>
              : response.bot_status !== 'active' ? <p className="m-0 text-sm text-slate-400">Бот остановлен</p>
                : response.check_status === 'account_unavailable' ? <p className="m-0 text-sm text-amber-300">Торговый аккаунт недоступен</p>
                  : response.check_status === 'positions_unavailable' ? <p className="m-0 text-sm text-amber-300">Биржа не вернула позиции. Хедж не проверялся.</p>
                  : !response.checks.length ? <p className="m-0 text-sm text-slate-400">Нет результатов проверки открытых позиций</p>
                  : null}
          {!!stale && <p className="m-0 text-sm text-amber-300">Свежих проверок нет. Показан последний результат.</p>}
          {response?.checks.map(check => <HedgeActivationCheckView key={`${check.symbol}:${check.main_direction}`} check={check} />)}
        </div>
      )}
    </details>
  )
}
