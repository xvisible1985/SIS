import { useState } from 'react'
import { verifyAccount, type VerifyResult } from '../api/accounts'

export function KeyVerificationSummary({ result }: { result: VerifyResult }) {
  if (!result.ok) {
    return <p role="status">Подключение не подтверждено. {result.message}</p>
  }

  const derivatives = [result.permissions?.ContractTrade, result.permissions?.Derivatives]
    .some(permissions => permissions?.some(permission => /^(trade|order)$/i.test(permission)))
  const permission = result.read_only
    ? 'Только чтение. Торговля недоступна.'
    : result.read_only === false && derivatives
      ? 'Разрешена торговля деривативами.'
      : 'Права на торговлю деривативами не подтверждены.'

  return (
    <div role="status">
      <p>Подключение подтверждено.</p>
      <p>{permission}</p>
    </div>
  )
}

export function AccountKeyCheck({ accountId }: { accountId: string }) {
  const [result, setResult] = useState<VerifyResult>()
  const [pending, setPending] = useState(false)

  async function check() {
    setPending(true)
    setResult(undefined)
    try {
      setResult(await verifyAccount(accountId))
    } catch {
      setResult({ ok: false, message: 'Повторите проверку подключения.' })
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="mt-3 border-t border-slate-400/20 pt-2 text-sm text-slate-400">
      {result ? <KeyVerificationSummary result={result} /> : <p>Подключение и права ключа ещё не проверены.</p>}
      <button type="button" disabled={pending} onClick={check} className="min-h-11 rounded-lg px-2 font-semibold text-blue-300 hover:bg-blue-500/10 disabled:opacity-50">
        {pending ? 'Проверяем…' : 'Проверить подключение и права'}
      </button>
    </div>
  )
}
