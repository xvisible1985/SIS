const PREFIX = 'sis:equity:v1:'
const MAX_AGE_MS = 5 * 60_000

export function readEquityCache(user: string | null, account: string, storage: Storage = sessionStorage, now = Date.now()): number | null {
  if (!user || !account) return null
  try {
    const item = JSON.parse(storage.getItem(PREFIX + user + ':' + account) ?? 'null')
    if (!item || !Number.isFinite(item.equity) || !Number.isFinite(item.at) || item.at > now || now - item.at > MAX_AGE_MS) return null
    return item.equity
  } catch { return null }
}

export function writeEquityCache(user: string | null, account: string, equity: number, storage: Storage = sessionStorage, now = Date.now()) {
  if (!user || !account || !Number.isFinite(equity)) return
  try { storage.setItem(PREFIX + user + ':' + account, JSON.stringify({ equity, at: now })) } catch { /* storage may be disabled */ }
}
