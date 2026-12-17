import { apiClient } from '../api/client'
import type { PaperAccount } from '../components/PaperAccounts'
import { useRef, useState, useEffect, useMemo, useCallback, type CSSProperties } from 'react'
import {
  listAccounts, createAccount, deleteAccount,
  verifyAccount, getAccountBalance, toggleAccountActive, patchAccountRiskSettings, isServerUnavailable,
  type VerifyResult, type BalanceResult, type RiskSettingsInput,
} from '../api/accounts'
import type { ExchangeAccount } from '../types'

/* ─── tokens ─────────────────────────────────────────────────────────────── */
const T = {
  bg: '#0a0d14', panel: '#0c1018', panelHi: '#0e1320',
  card: 'rgba(255,255,255,.02)', border: 'rgba(255,255,255,.06)',
  borderHi: 'rgba(255,255,255,.10)', borderActv: 'rgba(123,140,255,.30)',
  text: '#f2f5fb', body: '#dde3ef', dim: '#7b8aa6', faint: '#5b6479',
  blue: '#5b8cff', green: '#5be0a0',
  greenSoft: 'rgba(65,210,139,.14)', greenBd: 'rgba(65,210,139,.28)',
  orange: '#f7a600',
  orangeSoft: 'rgba(247,166,0,.14)', orangeBd: 'rgba(247,166,0,.30)',
  red: '#fca5a5',
  redSoft: 'rgba(248,113,113,.14)', redBd: 'rgba(248,113,113,.30)',
}
const mono: CSSProperties = { fontFamily: "'JetBrains Mono', monospace" }
const grotesk: CSSProperties = { fontFamily: "'Space Grotesk', sans-serif" }

/* ─── icons ──────────────────────────────────────────────────────────────── */
type IP = { s?: number; w?: number; c?: string }
const svg = (p: IP, children: React.ReactNode) => (
  <svg width={p.s ?? 14} height={p.s ?? 14} viewBox="0 0 24 24" fill="none"
    stroke={p.c ?? 'currentColor'} strokeWidth={p.w ?? 1.7}
    strokeLinecap="round" strokeLinejoin="round">{children}</svg>
)
const IcKey      = (p: IP) => svg(p, <><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L21 2"/><path d="M16 7l3 3"/><path d="M18 5l3 3"/></>)
const IcPlus     = (p: IP) => svg(p, <path d="M12 5v14M5 12h14"/>)
const IcSearch   = (p: IP) => svg(p, <><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></>)
const IcChev     = (p: IP) => svg(p, <path d="M6 9l6 6 6-6"/>)
const IcDot      = (p: IP) => svg({...p, w:0}, <circle cx="12" cy="12" r="3" fill={p.c ?? 'currentColor'}/>)
const IcCheck    = (p: IP) => svg(p, <><circle cx="12" cy="12" r="9"/><path d="M9 12l2 2 4-4"/></>)
const IcCheckMini= (p: IP) => svg(p, <path d="M5 13l4 4 10-10"/>)
const IcAlert    = (p: IP) => svg(p, <><path d="M12 3l10 17H2L12 3z"/><path d="M12 10v4M12 17v.5"/></>)
const IcPause    = (p: IP) => svg(p, <><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></>)
const IcPlay     = (p: IP) => svg(p, <path d="M8 5l12 7-12 7V5z"/>)
const IcEye      = (p: IP) => svg(p, <><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></>)
const IcEyeOff   = (p: IP) => svg(p, <><path d="M3 3l18 18"/><path d="M10.6 6.2A11 11 0 0 1 12 6c7 0 11 6 11 6a17 17 0 0 1-3.2 3.8"/><path d="M6.6 6.6C3 8.7 1 12 1 12s4 7 11 7c1.8 0 3.4-.4 4.9-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></>)
const IcCopy     = (p: IP) => svg(p, <><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></>)
const IcEdit     = (p: IP) => svg(p, <><path d="M11 4H4v16h16v-7"/><path d="M18 2l4 4-10 10H8v-4L18 2z"/></>)
const IcTrash    = (p: IP) => svg(p, <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></>)
const IcRefresh  = (p: IP) => svg(p, <><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></>)
const IcShield   = (p: IP) => svg(p, <path d="M12 3l8 3v6c0 5-3.5 8.5-8 9-4.5-.5-8-4-8-9V6l8-3z"/>)
const IcShieldOk = (p: IP) => svg(p, <><path d="M12 3l8 3v6c0 5-3.5 8.5-8 9-4.5-.5-8-4-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/></>)
const IcLock     = (p: IP) => svg(p, <><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></>)
const IcGlobe    = (p: IP) => svg(p, <><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></>)
const IcClock    = (p: IP) => svg(p, <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>)
const IcZap      = (p: IP) => svg(p, <path d="M13 3L4 14h7l-1 7 9-11h-7l1-7z"/>)
const IcExt      = (p: IP) => svg(p, <><path d="M14 4h6v6"/><path d="M20 4L10 14"/><path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"/></>)
const IcInfo     = (p: IP) => svg(p, <><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v4h1"/></>)
const IcX        = (p: IP) => svg(p, <path d="M6 6l12 12M18 6L6 18"/>)
const IcWallet   = (p: IP) => svg(p, <><rect x="3" y="6" width="18" height="13" rx="2"/><path d="M16 13h2"/><path d="M3 9h15a3 3 0 0 1 0 6H3"/></>)
const IcDownload = (p: IP) => svg(p, <><path d="M12 4v12M6 12l6 6 6-6M5 20h14"/></>)

/* ─── exchange marks ────────────────────────────────────────────────────── */
const Mk = ({ children }: { children: React.ReactNode }) => (
  <svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">{children}</svg>
)
const MarkBybit   = () => <Mk><path d="M5 17l3-5 3 3 3-6 5 8"/></Mk>
const MarkBinance = () => <Mk><path d="M12 4l4 4-4 4-4-4 4-4z"/><path d="M5 11l3 3-3 3-3-3 3-3z"/><path d="M15 11l3 3-3 3-3-3 3-3z"/><path d="M12 18l4-4-4 4-4-4 4 4z"/></Mk>
const MarkOkx     = () => <Mk><rect x="3" y="3" width="7" height="7" rx="1.4"/><rect x="14" y="3" width="7" height="7" rx="1.4"/><rect x="3" y="14" width="7" height="7" rx="1.4"/><rect x="14" y="14" width="7" height="7" rx="1.4"/></Mk>
const MarkBingx   = () => <Mk><circle cx="12" cy="12" r="8"/><path d="M7 17L17 7"/><path d="M12 4v4M12 16v4M4 12h4M16 12h4"/></Mk>
const MarkBitget  = () => <Mk><path d="M12 3l9 9-9 9-9-9 9-9z"/><path d="M12 8l4 4-4 4-4-4 4-4z"/></Mk>
const MarkMexc    = () => <Mk><path d="M4 18V8l4 5 4-5 4 5 4-5v10"/></Mk>
const MarkKucoin  = () => <Mk><path d="M7 4v16"/><path d="M7 12l7-7"/><path d="M7 12l8 8"/></Mk>
const MarkHtx     = () => <Mk><path d="M5 19V8"/><path d="M11 19v-8"/><path d="M17 19V4"/></Mk>

const EXCHANGES: Record<string, { name: string; color: string; Mark: React.FC; supported?: boolean }> = {
  bybit:   { name: 'Bybit',   color: '#f7a600', Mark: MarkBybit,   supported: true },
  binance: { name: 'Binance', color: '#f0b90b', Mark: MarkBinance, supported: true },
  okx:     { name: 'OKX',     color: '#e8edf5', Mark: MarkOkx },
  bingx:   { name: 'BingX',   color: '#5b8cff', Mark: MarkBingx },
  bitget:  { name: 'Bitget',  color: '#00d4d4', Mark: MarkBitget },
  mexc:    { name: 'MEXC',    color: '#3fa6ff', Mark: MarkMexc },
  kucoin:  { name: 'KuCoin',  color: '#26d391', Mark: MarkKucoin },
  htx:     { name: 'HTX',     color: '#5dc6ff', Mark: MarkHtx },
}

function ExBadge({ id, size = 28 }: { id: string; size?: number }) {
  const e = EXCHANGES[id.toLowerCase()] ?? EXCHANGES.bybit
  const Mk = e.Mark
  const pad = Math.round(size * 0.24)
  return (
    <div style={{
      width: size, height: size, flexShrink: 0, borderRadius: size > 30 ? 10 : 8,
      background: `linear-gradient(135deg, ${e.color}, ${e.color}cc)`,
      color: '#13161e', display: 'flex', alignItems: 'center', justifyContent: 'center',
      boxShadow: `0 2px 8px -3px ${e.color}aa, inset 0 1px 0 rgba(255,255,255,.35)`,
      position: 'relative', overflow: 'hidden',
    }}>
      <div style={{ width: size - pad * 2, height: size - pad * 2, lineHeight: 0 }}><Mk /></div>
    </div>
  )
}

/* ─── status ─────────────────────────────────────────────────────────────── */
type KeyStatus = 'active' | 'error' | 'paused' | 'expiring' | 'pending'
const STATUS: Record<KeyStatus, { label: string; c: string; bg: string; bd: string; pulse?: boolean; spin?: boolean }> = {
  active:   { label: 'активен',    c: T.green,  bg: T.greenSoft,  bd: T.greenBd,  pulse: true },
  error:    { label: 'ошибка',     c: T.red,    bg: T.redSoft,    bd: T.redBd },
  pending:  { label: 'проверка',   c: T.orange, bg: T.orangeSoft, bd: T.orangeBd, spin: true },
  paused:   { label: 'остановлен', c: T.dim,    bg: 'rgba(255,255,255,.05)', bd: T.border },
  expiring: { label: 'истекает',   c: T.orange, bg: T.orangeSoft, bd: T.orangeBd },
}

function StatusPill({ status }: { status: KeyStatus }) {
  const s = STATUS[status]
  const Ic = status === 'error' ? IcAlert : status === 'paused' ? IcPause : status === 'expiring' ? IcClock : status === 'pending' ? IcRefresh : IcDot
  return (
    <div style={{
      display: 'inline-flex', alignItems: 'center', gap: 5,
      padding: '3px 9px 3px 7px', borderRadius: 999,
      background: s.bg, border: `1px solid ${s.bd}`, color: s.c,
      fontSize: 11, fontWeight: 600,
    }}>
      <span style={{ display: 'inline-flex', animation: s.pulse ? 'pulse 1.8s ease-in-out infinite' : s.spin ? 'spin 1s linear infinite' : 'none' }}>
        <Ic s={10} c={s.c} w={2.4} />
      </span>
      {s.label}
    </div>
  )
}

/* ─── perm chips ─────────────────────────────────────────────────────────── */
const PERM_META: Record<string, { label: string; Ic: React.FC<IP>; on: string; warn?: boolean }> = {
  read:     { label: 'Чтение',   Ic: IcEye,      on: T.green },
  trade:    { label: 'Торговля', Ic: IcZap,      on: T.green },
  futures:  { label: 'Futures',  Ic: IcWallet,   on: T.blue },
  withdraw: { label: 'Вывод',    Ic: IcDownload, on: T.red, warn: true },
}

function PermChip({ k, on }: { k: string; on: boolean }) {
  const m = PERM_META[k]; if (!m) return null
  const { Ic } = m
  const color = on ? (m.warn ? T.red : m.on) : T.dim
  const bg  = on ? (m.warn ? T.redSoft : 'rgba(91,140,255,.10)') : 'rgba(255,255,255,.03)'
  const bd  = on ? (m.warn ? T.redBd  : 'rgba(91,140,255,.20)') : T.border
  return (
    <div style={{
      display: 'inline-flex', alignItems: 'center', gap: 5,
      padding: '4px 9px 4px 7px', background: bg, border: `1px solid ${bd}`,
      borderRadius: 999, fontSize: 11, fontWeight: 600, color, opacity: on ? 1 : 0.55,
    }}>
      <Ic s={11} w={2.2} c={color} />
      {m.label}
      {on && !m.warn && <IcCheckMini s={10} w={2.6} c={color} />}
    </div>
  )
}

/* ─── helpers ────────────────────────────────────────────────────────────── */
const fmt$ = (n: number | null | undefined) =>
  n == null ? '—' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function daysLeft(iso?: string): number | null {
  if (!iso) return null
  return Math.floor((new Date(iso).getTime() - Date.now()) / 86_400_000)
}
function fmtDate(iso?: string): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' })
}

function getStatus(acc: ExchangeAccount, verify?: VerifyResult): KeyStatus {
  if (!acc.is_active) return 'paused'
  if (verify?.ok === false) return 'error'
  if (acc.expires_at) {
    const d = daysLeft(acc.expires_at)
    if (d !== null && d < 21) return 'expiring'
  }
  return 'active'
}

/* ─── sub-components ─────────────────────────────────────────────────────── */
function KeyRowAction({ Ic, label, danger = false, onClick, disabled = false }: {
  Ic: React.FC<IP>; label: string; danger?: boolean; onClick?: () => void; disabled?: boolean
}) {
  return (
    <button onClick={onClick} disabled={disabled} style={{
      display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 11px 7px 9px',
      background: danger ? 'rgba(248,113,113,.08)' : 'rgba(255,255,255,.04)',
      border: `1px solid ${danger ? 'rgba(248,113,113,.20)' : T.border}`,
      color: danger ? T.red : T.body, borderRadius: 8, fontSize: 12, fontWeight: 600,
      cursor: disabled ? 'not-allowed' : 'pointer', fontFamily: 'inherit',
      opacity: disabled ? 0.5 : 1,
    }}>
      <Ic s={12} w={2} c={danger ? T.red : T.body} />
      {label}
    </button>
  )
}

function Detail({ label, value, mono: isMono = false, accent, extra }: {
  label: string; value: string; mono?: boolean; accent?: string; extra?: React.ReactNode
}) {
  return (
    <div style={{ padding: '10px 12px', background: T.panel }}>
      <div style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: 1.2, fontWeight: 600 }}>{label}</div>
      <div style={{
        marginTop: 4, fontSize: 12, color: accent ?? T.body, fontWeight: 500,
        fontFamily: isMono ? "'JetBrains Mono', monospace" : 'inherit',
        display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'space-between',
      }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{value}</span>
        {extra}
      </div>
    </div>
  )
}

function LogLine({ t, m, c, code }: { t: string; m: string; c: string; code: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: T.body }}>
      <span style={{ color: T.faint }}>{t}</span>
      <span style={{ color: c, fontWeight: 600 }}>●</span>
      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: T.body }}>{m}</span>
      <span style={{ color: T.dim, flexShrink: 0 }}>{code}</span>
    </div>
  )
}

/* ─── KeyCard ────────────────────────────────────────────────────────────── */
type AccountListItem =
  | { kind: 'real'; account: ExchangeAccount }
  | { kind: 'paper'; account: PaperAccount }

interface KeyCardProps {
  item: AccountListItem
  balance: BalanceResult | null
  verify: VerifyResult | null
  latency: number | null
  expanded: boolean
  testing: boolean
  onToggle: () => void
  onTest?: () => void
  onDelete?: () => void
  onRotate?: () => void
  onPause?: () => void
  onSaveRisk?: (values: RiskSettingsInput) => Promise<void>
}

/* ─── RiskSettingsSection ────────────────────────────────────────────────── */
function InfoTip({ text }: { text: string }) {
  const [show, setShow] = useState(false)
  return (
    <span
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', cursor: 'help' }}
    >
      <span style={{
        width: 13, height: 13, borderRadius: '50%', background: 'rgba(255,255,255,.08)',
        border: `1px solid ${T.border}`, color: T.dim, fontSize: 9, fontWeight: 700,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
      }}>?</span>
      {show && (
        <span style={{
          position: 'absolute', bottom: '140%', left: '50%', transform: 'translateX(-50%)',
          width: 230, padding: '8px 10px', background: '#11161f', border: `1px solid ${T.border}`,
          borderRadius: 8, fontSize: 11, fontWeight: 400, color: T.body, lineHeight: 1.5,
          boxShadow: '0 8px 24px -8px rgba(0,0,0,.6)', zIndex: 200, whiteSpace: 'normal',
        }}>
          {text}
        </span>
      )}
    </span>
  )
}

function RiskField({ label, tip, value, onChange, disabled }: { label: string; tip: string; value: number; onChange: (v: number) => void; disabled?: boolean }) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 4 }}>
        <span style={{ fontSize: 10, color: T.dim }}>{label}</span>
        <InfoTip text={tip} />
      </div>
      <input
        type="number" min={0} max={100} step={1}
        value={value}
        onChange={e => onChange(Number(e.target.value))}
        disabled={disabled}
        style={{
          width: '100%', background: '#0e1320', color: T.text,
          border: `1px solid ${T.border}`, borderRadius: 8, padding: '7px 10px',
          fontSize: 12, fontFamily: 'inherit', outline: 'none', colorScheme: 'dark',
          opacity: disabled ? 0.45 : 1, cursor: disabled ? 'not-allowed' : 'text',
        }}
      />
    </div>
  )
}

function RiskSettingsSection({ acc, onSave }: { acc: ExchangeAccount; onSave: (values: RiskSettingsInput) => Promise<void> }) {
  const [warnPct, setWarnPct]         = useState(acc.margin_warn_pct)
  const [pausePct, setPausePct]       = useState(acc.margin_pause_pct)
  const [notionalPct, setNotionalPct] = useState(acc.max_symbol_notional_pct)
  const [enabled, setEnabled]         = useState(acc.risk_guard_enabled)
  const [saving, setSaving]           = useState(false)

  useEffect(() => {
    setWarnPct(acc.margin_warn_pct)
    setPausePct(acc.margin_pause_pct)
    setNotionalPct(acc.max_symbol_notional_pct)
    setEnabled(acc.risk_guard_enabled)
  }, [acc.margin_warn_pct, acc.margin_pause_pct, acc.max_symbol_notional_pct, acc.risk_guard_enabled])

  const dirty = warnPct !== acc.margin_warn_pct || pausePct !== acc.margin_pause_pct ||
    notionalPct !== acc.max_symbol_notional_pct || enabled !== acc.risk_guard_enabled
  // Thresholds only need to be valid when the guard is actually enabled — while disabled
  // they're not enforced, so a stale/invalid combination shouldn't block turning it off.
  const invalid = enabled && (pausePct < warnPct || notionalPct <= 0)

  async function handleSave() {
    if (invalid) return
    setSaving(true)
    try {
      await onSave({ margin_warn_pct: warnPct, margin_pause_pct: pausePct, max_symbol_notional_pct: notionalPct, risk_guard_enabled: enabled })
    } finally {
      setSaving(false)
    }
  }

  const mmRate = acc.current_mm_rate_pct
  const paused = acc.risk_paused
  const mmColor = mmRate == null ? T.dim : mmRate >= pausePct ? T.red : mmRate >= warnPct ? T.orange : T.green

  return (
    <div style={{
      marginTop: 14, padding: '12px 14px',
      background: 'rgba(0,0,0,.2)', border: `1px solid ${T.border}`, borderRadius: 10,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
        <IcShield s={14} c={T.dim} w={2} />
        <span style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: 1.2, fontWeight: 600 }}>
          Риск-настройки
        </span>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', userSelect: 'none' }}>
          <input
            type="checkbox"
            checked={enabled}
            onChange={e => setEnabled(e.target.checked)}
            style={{ width: 14, height: 14, cursor: 'pointer', accentColor: '#4a7dff' }}
          />
          <span style={{ fontSize: 11, fontWeight: 600, color: enabled ? T.dim : T.orange }}>
            {enabled ? 'Включено' : 'Выключено'}
          </span>
        </label>
        {mmRate != null && (
          <span style={{
            marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6,
            fontSize: 11, fontWeight: 700, color: mmColor,
          }}>
            {paused && <IcAlert s={11} c={T.red} w={2.2} />}
            margin ratio: {mmRate.toFixed(1)}%
            {paused && ' · вход приостановлен'}
          </span>
        )}
      </div>
      {!enabled && (
        <div style={{
          marginBottom: 10, padding: '6px 10px', borderRadius: 8,
          background: 'rgba(255,166,0,.08)', border: `1px solid ${T.orange}40`,
          fontSize: 11, color: T.orange, display: 'flex', alignItems: 'center', gap: 6,
        }}>
          <IcAlert s={12} c={T.orange} w={2} />
          Риск-контроль выключен — ни пауза по margin ratio, ни лимит на монету сейчас не действуют. Значения ниже сохранены, но не применяются.
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
        <RiskField
          label="Предупреждение, % margin ratio"
          tip="Порог margin ratio биржи (accountMMRate), при достижении которого в лог пишется предупреждение. Ничего не блокирует — это ранний сигнал, что счёт приближается к риску ликвидации. Также порог, ниже которого должна опуститься margin ratio, чтобы автоматически снять паузу входов (см. «Пауза входов»)."
          value={warnPct} onChange={setWarnPct} disabled={!enabled}
        />
        <RiskField
          label="Пауза входов, % margin ratio"
          tip="Порог margin ratio, при достижении которого движок перестаёт открывать НОВЫЕ уровни (DCA-входы) по всем стратегиям на этом аккаунте — до тех пор, пока margin ratio не опустится ниже порога «Предупреждение». Уже открытые позиции, а также их TP/SL не трогает и не закрывает."
          value={pausePct} onChange={setPausePct} disabled={!enabled}
        />
        <RiskField
          label="Лимит на монету, % от equity"
          tip="Максимальный суммарный объём (notional) позиции по одной монете — сложенный по ВСЕМ стратегиям на этот символ на аккаунте — относительно текущего equity. При превышении новые входы по этой монете блокируются, пока объём не сократится. Не влияет на закрытие/TP/SL."
          value={notionalPct} onChange={setNotionalPct} disabled={!enabled}
        />
      </div>
      {invalid && (
        <div style={{ marginTop: 8, fontSize: 11, color: T.orange }}>
          «Пауза» должна быть ≥ «Предупреждения», лимит на монету должен быть больше 0
        </div>
      )}
      <div style={{ marginTop: 10, display: 'flex', justifyContent: 'flex-end' }}>
        <button onClick={handleSave} disabled={!dirty || invalid || saving} style={{
          padding: '7px 14px',
          background: dirty && !invalid ? 'linear-gradient(180deg, #4a7dff 0%, #3a67e6 100%)' : 'rgba(255,255,255,.04)',
          color: dirty && !invalid ? '#fff' : T.dim, border: 0, borderRadius: 8,
          fontSize: 12, fontWeight: 600, cursor: dirty && !invalid && !saving ? 'pointer' : 'not-allowed',
          fontFamily: 'inherit', opacity: saving ? 0.6 : 1,
        }}>
          {saving ? 'Сохраняем…' : 'Сохранить'}
        </button>
      </div>
    </div>
  )
}

function KeyCard({ item, balance, verify, latency, expanded, testing, onToggle, onTest, onDelete, onRotate, onPause, onSaveRisk }: KeyCardProps) {
  const acc = item.account
  const paper = item.kind === 'paper' ? item.account : null
  const [tab, setTab] = useState<'activity' | 'audit' | 'bots'>('activity')
  const status = item.kind === 'real' ? getStatus(item.account, verify ?? undefined) : 'active'
  const isErr  = status === 'error'
  const isExp  = status === 'expiring'
  const equity = balance?.ok ? balance.equity : null
  const serverDown = isServerUnavailable(balance)
  const ip = (Array.isArray(verify?.ips) ? verify.ips : []).filter(value => typeof value === "string" && value.trim() && value.trim() !== '*')
  const ipCountLabel = ip?.length ? `${ip.length} IP в whitelist` : null

  const perms = {
    futures:  verify ? !!verify.permissions?.ContractTrade?.length || !!verify.permissions?.Derivatives?.length : false,
    withdraw: verify ? !!verify.permissions?.Wallet?.some(v => v.toLowerCase().includes('withdraw')) : false,
  }

  const expiresAt = item.kind === 'real' ? item.account.expires_at : undefined
  const expiresStr = fmtDate(expiresAt)
  const createdStr = fmtDate(item.kind === 'real' ? item.account.created_at : undefined)
  const expiringDays = daysLeft(expiresAt)

  return (
    <div role="listitem" style={{
      background: expanded ? 'linear-gradient(180deg, rgba(91,140,255,.05) 0%, rgba(255,255,255,.02) 100%)' : T.card,
      border: `1px solid ${expanded ? T.borderActv : isErr ? T.redBd : T.border}`,
      borderRadius: 14, overflow: 'hidden',
      boxShadow: expanded ? '0 12px 32px -16px rgba(91,140,255,.4)' : 'none',
      transition: 'border-color .15s, box-shadow .15s, background .15s',
    }}>
      {/* header */}
      <div onClick={onToggle} style={{ padding: '14px 16px', display: 'flex', alignItems: 'center', gap: 14, cursor: 'pointer' }}>
        <ExBadge id={acc.exchange} size={34} />
        <div style={{ minWidth: 0, flex: '1 1 auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ ...grotesk, fontSize: 15, fontWeight: 700, color: T.text, letterSpacing: -0.2 }}>
              {acc.label}
            </span>
            <span style={{
              fontSize: 11, color: T.dim, padding: '2px 7px',
              background: 'rgba(255,255,255,.04)', border: `1px solid ${T.border}`, borderRadius: 6, fontWeight: 500,
            }}>
              {EXCHANGES[acc.exchange.toLowerCase()]?.name ?? acc.exchange}
              {paper && ' · Виртуальный'}
            </span>
            <StatusPill status={status} />
          </div>
          {!paper && <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 14, color: T.dim, fontSize: 12, flexWrap: 'wrap' }}>
            <span style={{ ...mono, color: T.body }}>•••• •••• •••• ••••</span>
            {ipCountLabel ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <IcGlobe s={11} c={T.faint} /> {ipCountLabel}
              </span>
            ) : verify?.ok && acc.exchange.toLowerCase() !== 'binance' ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: T.orange }}>
                <IcAlert s={11} c={T.orange} /> без IP-whitelist
              </span>
            ) : null}
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <IcClock s={11} c={T.faint} /> {createdStr}
            </span>
          </div>}
          {verify && (
            <div style={{ marginTop: 7, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {([
                {
                  k: 'access',
                  Ic: verify.read_only ? IcEye : IcZap,
                  label: verify.read_only ? 'Только чтение' : 'Чтение и запись',
                  on: true,
                  warn: !!verify.read_only,
                },
                { k: 'futures',  Ic: IcWallet,   label: 'Деривативы', on: perms.futures,  warn: false },
                { k: 'withdraw', Ic: IcDownload, label: 'Вывод',      on: perms.withdraw, warn: true  },
              ] as const).map(({ k, Ic, label, on, warn }) => {
                const color = on ? (warn ? T.red : T.green) : T.faint
                return (
                  <span key={k} style={{
                    display: 'inline-flex', alignItems: 'center', gap: 3,
                    fontSize: 10, fontWeight: 600, color, opacity: on ? 1 : 0.5,
                  }}>
                    <Ic s={10} w={2.2} c={color} />
                    {label}
                  </span>
                )
              })}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: 1, fontWeight: 600 }}>{paper ? 'Баланс' : 'Equity'}</div>
            {serverDown ? (
              <div style={{ fontSize: 12, fontWeight: 600, color: T.orange }} title="Не удаётся связаться с биржей через наш сервер. Это не ошибка вашего ключа — данные появятся, когда связь восстановится.">
                Сервер недоступен
              </div>
            ) : (
              <div style={{ ...grotesk, fontSize: 17, fontWeight: 700, color: isErr ? T.dim : T.text, letterSpacing: -0.3 }}>
                {fmt$(equity)}
              </div>
            )}
          </div>
          <div style={{
            width: 30, height: 30, borderRadius: 8, background: 'rgba(255,255,255,.04)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', color: T.dim,
            transition: 'transform .15s', transform: expanded ? 'rotate(180deg)' : 'none',
          }}>
            <IcChev s={14} />
          </div>
        </div>
      </div>

      {/* error banner (collapsed) */}
      {isErr && !expanded && (
        <div style={{ padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 10, background: 'rgba(248,113,113,.06)', borderTop: `1px solid ${T.redBd}` }}>
          <IcAlert s={14} c={T.red} w={2} />
          <span style={{ fontSize: 12, color: T.red, fontWeight: 500 }}>Ошибка подключения — нажмите «Тест» для проверки</span>
        </div>
      )}
      {isExp && !expanded && (
        <div style={{ padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 10, background: 'rgba(247,166,0,.06)', borderTop: `1px solid ${T.orangeBd}` }}>
          <IcClock s={14} c={T.orange} w={2} />
          <span style={{ fontSize: 12, color: T.orange, fontWeight: 500 }}>
            Истекает через {expiringDays} дней — обновите ключ заранее
          </span>
        </div>
      )}

      {/* expanded body */}
      {expanded && (
        <div className="fadein" style={{ padding: '4px 16px 16px', borderTop: `1px solid ${T.border}` }}>
          {!paper && <>
          {/* permissions */}
          <div style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: 1.2, fontWeight: 600 }}>Права</span>
            {verify ? (
              <>
                <PermChip k="futures"  on={perms.futures} />
                <PermChip k="withdraw" on={perms.withdraw} />
                <span style={{ marginLeft: 'auto', fontSize: 11, color: T.dim }}>
                  <span style={{ color: T.green, fontWeight: 600 }}>✓</span> read & trade отключены — мы намеренно не запрашиваем эти права
                </span>
              </>
            ) : (
              <span style={{ fontSize: 12, color: T.dim }}>{testing ? 'Загружаем права…' : 'Нажмите «Тест подключения» для загрузки прав'}</span>
            )}
          </div>

          {/* details grid */}
          <div style={{
            marginTop: 14,
            display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
            gap: 1, background: T.border, border: `1px solid ${T.border}`, borderRadius: 10, overflow: 'hidden',
          }}>
            <Detail label="Создан"            value={createdStr} />
            <Detail label="Истекает"          value={expiresStr} accent={isExp ? T.orange : T.body} />
            <Detail label="Прокси"       mono  value={testing ? 'Загрузка…' : verify?.proxy_host || (verify?.ok ? 'прямое соединение' : '—')} accent={verify?.proxy_host ? T.body : T.dim} />
          </div>

          <div style={{
            marginTop: 10, padding: '12px 14px', background: T.panel,
            border: `1px solid ${T.border}`, borderRadius: 10,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: ip?.length ? 10 : 0 }}>
              <IcGlobe s={13} c={ip?.length ? T.green : T.dim} w={2} />
              <span style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: 1.2, fontWeight: 600 }}>
                IP whitelist прокси
              </span>
              <span style={{ marginLeft: 'auto', fontSize: 10, color: T.dim }}>
                {testing ? 'Загрузка…' : verify?.ips?.includes('*') ? 'Без ограничений' : ip?.length ? `${ip.length} IP` : verify?.ok ? acc.exchange.toLowerCase() === 'binance' ? 'список недоступен' : 'список пуст' : 'нажмите «Тест подключения»'}
              </span>
            </div>
            {ip?.length ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 7 }}>
                {ip.map((address, index) => (
                  <span key={`${address}-${index}`} style={{
                    display: 'inline-flex', alignItems: 'center', padding: '5px 8px',
                    border: `1px solid ${T.border}`, borderRadius: 7, background: 'rgba(255,255,255,.025)',
                    color: T.body, fontSize: 11, lineHeight: 1.4, fontFamily: "'JetBrains Mono', monospace",
                    overflowWrap: 'anywhere',
                  }}>{address}</span>
                ))}
              </div>
            ) : verify?.ok && !verify.ips?.includes('*') ? (
              <div style={{ fontSize: 11, color: T.orange }}>{acc.exchange.toLowerCase() === 'binance' ? 'Binance не передаёт список IP. Проверьте его в настройках ключа на бирже.' : 'Биржа не вернула IP-адреса в ответе проверки.'}</div>
            ) : null}
          </div>

          {item.kind === 'real' && onSaveRisk && <RiskSettingsSection acc={item.account} onSave={onSaveRisk} />}
          </>}
          {paper && (
            <div style={{ marginTop: 14, border: `1px solid ${T.border}`, borderRadius: 10, overflow: 'hidden' }}>
              <Detail label="Стартовый депозит" value={fmt$(paper.initial_balance)} mono />
            </div>
          )}

          {/* error block */}
          {isErr && (
            <div style={{
              marginTop: 14, padding: '12px 14px',
              background: 'rgba(248,113,113,.06)', border: `1px solid ${T.redBd}`, borderRadius: 10,
              display: 'flex', gap: 10,
            }}>
              <IcAlert s={16} c={T.red} w={2} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: T.red, marginBottom: 3 }}>Подключение прервано</div>
                <div style={{ fontSize: 12, color: T.body, lineHeight: 1.5 }}>
                  {verify?.message ?? 'Ошибка авторизации. Проверьте ключ или создайте новый.'}
                </div>
                <div style={{ marginTop: 8, display: 'flex', gap: 6 }}>
                  <button onClick={onRotate} style={{
                    padding: '6px 10px', background: T.red, color: '#1a0a0a', border: 0, borderRadius: 6,
                    fontSize: 11, fontWeight: 700, cursor: 'pointer',
                  }}>Обновить секрет</button>
                  <button style={{
                    padding: '6px 10px', background: 'transparent', color: T.body, border: `1px solid ${T.border}`,
                    borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer',
                  }}>Открыть гайд</button>
                </div>
              </div>
            </div>
          )}

          {/* tabs */}
          <div style={{ marginTop: 14 }}>
            <div style={{
              display: 'flex', gap: 2, padding: 3, background: 'rgba(0,0,0,.25)',
              border: `1px solid ${T.border}`, borderRadius: 8, width: 'fit-content',
            }}>
              {(['activity', 'audit', 'bots'] as const).filter(t => !paper || t !== 'audit').map(t => (
                <button key={t} onClick={() => setTab(t)} style={{
                  padding: '6px 12px',
                  background: tab === t ? 'rgba(123,140,255,.18)' : 'transparent',
                  color: tab === t ? T.text : T.dim,
                  border: 0, borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
                }}>
                  {t === 'activity' ? 'Активность' : t === 'audit' ? 'Аудит ключа' : `Боты · ${paper?.bot_name ? 1 : 0}`}
                </button>
              ))}
            </div>

            {tab === 'activity' && (
              <div className="fadein" style={{
                marginTop: 10, background: 'rgba(0,0,0,.25)', border: `1px solid ${T.border}`, borderRadius: 8,
                padding: '8px 10px', ...mono, fontSize: 11, display: 'flex', flexDirection: 'column', gap: 4,
              }}>
                {paper ? <span style={{ color: T.dim }}>Журнал доступен в терминале.</span> : <>
                <LogLine t="14:42:08" m="GET /v5/account/wallet-balance"   c={T.green} code="200 · 84ms" />
                <LogLine t="14:42:03" m="POST /v5/order/create · BNBUSDT"  c={T.green} code="200 · 121ms" />
                <LogLine t="14:41:42" m="GET /v5/position/list"            c={T.green} code="200 · 76ms" />
                <LogLine t="14:41:31" m="GET /v5/market/tickers · BTC"     c={T.green} code="200 · 62ms" />
                <LogLine t="14:40:55" m="GET /v5/account/wallet-balance"   c={T.green} code="200 · 91ms" />
                </>}
              </div>
            )}

            {tab === 'audit' && (
              <div className="fadein" style={{ marginTop: 10 }}>
                {!verify ? (
                  <div style={{
                    padding: '24px 16px', textAlign: 'center',
                    background: 'rgba(0,0,0,.2)', border: `1px dashed ${T.border}`, borderRadius: 8,
                    color: T.dim, fontSize: 12,
                  }}>
                    Запустите «Тест подключения» — права загрузятся автоматически
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {/* permission rows */}
                    {([
                      {
                        k: 'access',
                        Ic: verify.read_only ? IcEye : IcZap,
                        title: verify.read_only ? 'Только чтение' : 'Чтение и запись',
                        desc:  verify.read_only
                          ? 'Открытие ордеров недоступно — торговля невозможна'
                          : 'Баланс, ордера, история и открытие позиций',
                        on:   true,
                        warn: !!verify.read_only,
                      },
                      { k: 'futures',  Ic: IcWallet,   title: 'Деривативы',    desc: 'Фьючерсы, perp, опционы',   on: perms.futures,  warn: false },
                      { k: 'withdraw', Ic: IcDownload, title: 'Вывод средств', desc: 'Перевод на внешний адрес',   on: perms.withdraw, warn: true  },
                    ] as const).map(({ k, Ic, title, desc, on, warn }) => {
                      const color = on ? (warn ? T.red : T.green) : T.dim
                      const bg    = on ? (warn ? T.redSoft : 'rgba(65,210,139,.06)') : 'rgba(255,255,255,.02)'
                      const bd    = on ? (warn ? T.redBd  : T.greenBd)               : T.border
                      return (
                        <div key={k} style={{
                          display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px',
                          background: bg, border: `1px solid ${bd}`, borderRadius: 10,
                        }}>
                          <div style={{
                            width: 28, height: 28, borderRadius: 7, flexShrink: 0,
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            background: on ? (warn ? T.redSoft : 'rgba(65,210,139,.12)') : 'rgba(255,255,255,.04)',
                            border: `1px solid ${bd}`, color,
                          }}>
                            <Ic s={14} w={2} />
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 12, fontWeight: 600, color: on ? T.text : T.dim }}>{title}</div>
                            <div style={{ fontSize: 11, color: T.dim, marginTop: 1 }}>{desc}</div>
                          </div>
                          <div style={{
                            display: 'inline-flex', alignItems: 'center', gap: 4,
                            padding: '3px 9px', borderRadius: 999,
                            background: on ? (warn ? T.redSoft : 'rgba(65,210,139,.12)') : 'rgba(255,255,255,.04)',
                            border: `1px solid ${bd}`,
                            fontSize: 10, fontWeight: 700, color, flexShrink: 0,
                          }}>
                            {on
                              ? <IcCheckMini s={10} w={2.6} c={color} />
                              : <IcX s={9} w={2.2} c={T.dim} />}
                            {on ? 'Есть' : 'Нет'}
                          </div>
                        </div>
                      )
                    })}

                    {/* raw permissions from exchange */}
                    {verify.permissions && Object.keys(verify.permissions).length > 0 && (
                      <div style={{
                        padding: '10px 12px',
                        background: 'rgba(0,0,0,.2)', border: `1px solid ${T.border}`, borderRadius: 10,
                      }}>
                        <div style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: 1.2, fontWeight: 600, marginBottom: 8 }}>
                          Права биржи
                        </div>
                        {Object.entries(verify.permissions).map(([group, rights]) => (
                          <div key={group} style={{ display: 'flex', gap: 6, marginBottom: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                            <span style={{ ...mono, fontSize: 10, color: T.dim, minWidth: 110, flexShrink: 0 }}>{group}</span>
                            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                              {rights.map(r => (
                                <span key={r} style={{
                                  fontSize: 10, padding: '2px 6px',
                                  background: 'rgba(255,255,255,.04)', border: `1px solid ${T.border}`,
                                  borderRadius: 4, color: T.body, ...mono,
                                }}>{r}</span>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* withdraw warning */}
                    {perms.withdraw && (
                      <div style={{
                        padding: '10px 12px', display: 'flex', gap: 8, alignItems: 'flex-start',
                        background: T.redSoft, border: `1px solid ${T.redBd}`, borderRadius: 10,
                      }}>
                        <IcAlert s={14} c={T.red} w={2} />
                        <div style={{ fontSize: 11, color: T.red, lineHeight: 1.5 }}>
                          <b>Право на вывод включено.</b> Пересоздайте ключ без него — снизит риск при компрометации.
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {tab === 'bots' && (
              <div className="fadein" style={{ marginTop: 10 }}>
                <div style={{
                  padding: '24px 16px', textAlign: 'center',
                  background: 'rgba(0,0,0,.2)', border: `1px dashed ${T.border}`, borderRadius: 8,
                  color: T.dim, fontSize: 12,
                }}>
                  {paper?.bot_name || 'К аккаунту не привязан ни один бот.'}
                </div>
              </div>
            )}
          </div>

          {/* actions */}
          {!paper && <div style={{ marginTop: 14, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button onClick={onTest} disabled={testing} style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              padding: '8px 14px 8px 11px',
              background: testing ? 'rgba(91,140,255,.18)' : 'linear-gradient(180deg, #4a7dff 0%, #3a67e6 100%)',
              color: '#fff', border: 0, borderRadius: 8, fontSize: 12, fontWeight: 600,
              cursor: testing ? 'progress' : 'pointer', fontFamily: 'inherit',
              boxShadow: testing ? 'none' : '0 6px 16px -8px rgba(74,125,255,.6)',
            }}>
              <span style={{ display: 'inline-flex', animation: testing ? 'spin 1s linear infinite' : 'none' }}>
                <IcRefresh s={12} w={2.2} />
              </span>
              {testing ? 'Проверяем…' : 'Тест подключения'}
            </button>
            <KeyRowAction Ic={IcShield}  label="Изменить IP" />
            <KeyRowAction Ic={IcRefresh} label="Ротейт" onClick={onRotate} />
            <div style={{ flex: 1 }} />
            {status === 'paused'
              ? <KeyRowAction Ic={IcPlay}  label="Возобновить" onClick={onPause} />
              : <KeyRowAction Ic={IcPause} label="Приостановить" onClick={onPause} />
            }
            <KeyRowAction Ic={IcTrash} label="Удалить" danger onClick={onDelete} />
          </div>}
        </div>
      )}
    </div>
  )
}


function Step({ n, title, hint, children }: { n: number; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 8 }}>
        <span style={{
          width: 18, height: 18, borderRadius: 5, background: 'rgba(123,140,255,.15)',
          color: '#b8c8ff', fontSize: 10, fontWeight: 700, ...mono,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        }}>{n}</span>
        <span style={{ fontSize: 13, color: T.text, fontWeight: 600 }}>{title}</span>
        {hint && <span style={{ fontSize: 11, color: T.dim }}>{hint}</span>}
      </div>
      {children}
    </div>
  )
}

const fieldInput: CSSProperties = {
  width: '100%', background: '#0e1320', color: T.text,
  border: `1px solid ${T.border}`, borderRadius: 8, padding: '9px 12px',
  fontSize: 13, fontFamily: 'inherit', outline: 'none', colorScheme: 'dark',
}

function SaveAccountButton({ disabled, onClick, children }: { disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} style={{
      flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '10px 0',
      background: disabled ? 'rgba(255,255,255,.04)' : 'linear-gradient(180deg, #4a7dff 0%, #3a67e6 100%)',
      color: disabled ? T.faint : '#fff',
      border: disabled ? `1px solid ${T.border}` : 0, borderRadius: 8, fontSize: 12, fontWeight: 700,
      cursor: disabled ? 'not-allowed' : 'pointer', fontFamily: 'inherit',
      boxShadow: disabled ? 'none' : '0 6px 16px -8px rgba(74,125,255,.6)',
    }}>
      {children}
    </button>
  )
}

/* ─── AddKeyPanel ─────────────────────────────────────────────────────────── */
function AddKeyPanel({ onSubmit, onPaperCreated }: {
  onPaperCreated: (account: PaperAccount) => void
  onSubmit: (data: { exchange: string; label: string; apiKey: string; secret: string; ip: string }) => Promise<void>
}) {
  const [mode, setMode] = useState<'real' | 'paper'>('real')
  const [deposit, setDeposit] = useState('1000')
  const [paperError, setPaperError] = useState('')
  const [label, setLabel]           = useState('')
  const amount = Number(deposit)
  const canCreatePaper = label.trim().length > 0 && label.trim().length <= 80 && amount >= 1 && amount <= 100000000
  async function createPaper() {
    if (!canCreatePaper || saving) return
    setSaving(true)
    setPaperError('')
    try {
      const { data } = await apiClient.post<PaperAccount>('/paper-accounts', {
        exchange, label: label.trim(), initial_balance: amount,
      })
      onPaperCreated(data)
    } catch (error) {
      setPaperError(error instanceof Error ? error.message : 'Не удалось создать аккаунт')
    } finally {
      setSaving(false)
    }
  }

  const [exchange, setExchange]     = useState('bybit')
  const [apiKey, setApiKey]         = useState('')
  const [secret, setSecret]         = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [ip, setIp]                 = useState('')
  const [testState, setTestState]   = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle')
  const [testMsg, setTestMsg]       = useState<string | null>(null)
  const [testResult, setTestResult] = useState<VerifyResult>()
  const [saving, setSaving]         = useState(false)
  const [howToOpen, setHowToOpen]   = useState(false)

  const SUPPORTED = Object.entries(EXCHANGES).filter(([, e]) => e.supported)
  const filled = apiKey.length > 4 && secret.length > 4
  const credentialsLocked = testState === 'testing' || saving

  function handleExchange(id: string) {
    setExchange(id)
    setTestState('idle')
    setTestMsg(null)
  }

  async function runTest() {
    if (!filled) return
    setTestState('testing')
    setTestMsg(null)
    setTestResult(undefined)
    let tempId: string | null = null
    try {
      const acc = await createAccount({ exchange, label: '__verify__', api_key: apiKey, secret })
      tempId = acc.id
      const result = await verifyAccount(tempId)
      if (result.ok) {
        setTestResult(result)
        setTestState('ok')
      } else {
        setTestState('fail')
        setTestMsg(result.message ?? 'Ошибка авторизации')
      }
    } catch {
      setTestState('fail')
      setTestMsg('Не удалось связаться с биржей')
    } finally {
      if (tempId) {
        try { await deleteAccount(tempId) } catch { /* ignore */ }
      }
    }
  }

  async function handleSubmit() {
    if (testState !== 'ok') return
    setSaving(true)
    try {
      await onSubmit({ exchange, label, apiKey, secret, ip })
      setLabel(''); setApiKey(''); setSecret(''); setIp(''); setTestState('idle')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={{ background: T.panel, border: `1px solid ${T.border}`, borderRadius: 14, overflow: 'hidden' }}>
      {/* header */}
      <div style={{
        padding: '14px 16px', display: 'flex', alignItems: 'center', gap: 10,
        borderBottom: `1px solid ${T.border}`,
        background: 'linear-gradient(180deg, rgba(91,140,255,.06) 0%, transparent 100%)',
      }}>
        <div style={{
          width: 28, height: 28, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'linear-gradient(135deg, rgba(91,140,255,.3), rgba(193,77,255,.2))',
          border: '1px solid rgba(123,140,255,.3)', color: '#b8c8ff',
        }}>
          <IcPlus s={14} w={2.4} />
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ ...grotesk, fontSize: 14, fontWeight: 700, color: T.text }}>Создать аккаунт</div>
          <div style={{ fontSize: 11, color: T.dim, marginTop: 1 }}>{mode === 'real' ? 'Подключение к бирже через API-ключ' : 'Симуляция торговли на рыночных котировках'}</div>
        </div>
      </div>

      {/* form */}
      <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div role="group" aria-label="Тип аккаунта" className="grid grid-cols-2 gap-2">
          {(['real', 'paper'] as const).map(option => (
            <button key={option} type="button" aria-pressed={mode === option}
              disabled={saving || testState === 'testing'}
              onClick={() => { setMode(option); setPaperError('') }}
              className={mode === option ? 'rounded-md bg-blue-600 px-3 py-2 text-sm text-white' : 'rounded-md border border-white/10 px-3 py-2 text-sm text-slate-300'}>
              {option === 'real' ? 'Реальный' : 'Виртуальный'}
            </button>
          ))}
        </div>
        {/* Step 1 — exchange */}
        <Step n={1} title="Биржа">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 6 }}>
            {SUPPORTED.map(([id, e]) => {
              const sel = id === exchange
              return (
                <button key={id} disabled={credentialsLocked} onClick={() => handleExchange(id)} style={{
                  display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6,
                  padding: '10px 4px',
                  background: sel ? `linear-gradient(180deg, ${e.color}2e, ${e.color}0a)` : 'rgba(255,255,255,.02)',
                  border: `1px solid ${sel ? e.color + '4d' : T.border}`,
                  borderRadius: 10, cursor: 'pointer', color: sel ? T.text : T.body,
                  boxShadow: sel ? `inset 0 1px 0 rgba(255,255,255,.08), 0 6px 14px -10px ${e.color}80` : 'none',
                  transition: 'all .12s',
                }}>
                  <ExBadge id={id} size={22} />
                  <span style={{ fontSize: 11, fontWeight: 600 }}>{e.name}</span>
                </button>
              )
            })}
          </div>
        </Step>

        {/* Step 2 — label */}
        <Step n={2} title="Название" hint="отобразится в списке">
          <input
            value={label} onChange={e => setLabel(e.target.value)}
            placeholder={`напр. «main · ${EXCHANGES[exchange]?.name ?? exchange}»`}
            style={fieldInput}
          />
        </Step>

        {mode === 'paper' ? (
          <>
            <Step n={3} title="Стартовый депозит">
              <input aria-label="Стартовый депозит, USDT" type="number" min={1} max={100000000}
                step={0.01} value={deposit} onChange={e => setDeposit(e.target.value)} style={fieldInput} />
              <div className="mt-1 text-xs text-slate-400">USDT</div>
            </Step>
            {paperError && <p role="alert" className="text-sm text-red-300">{paperError}</p>}
            <SaveAccountButton onClick={createPaper} disabled={saving || !canCreatePaper}>
              {saving ? 'Сохранение…' : 'Создать виртуальный аккаунт'}
            </SaveAccountButton>
          </>
        ) : <>
        {/* Step 3 — key + secret */}
        <Step n={3} title="Ключ и секрет">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 11, color: T.dim, fontWeight: 600 }}>API key</div>
            <input
              aria-label="API key" disabled={credentialsLocked} value={apiKey} onChange={e => { setApiKey(e.target.value); setTestState('idle'); setTestMsg(null) }}
              placeholder="вставьте публичный ключ"
              style={{ ...fieldInput, ...mono, fontSize: 12 }}
            />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
            <div style={{ fontSize: 11, color: T.dim, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
              API secret
              <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4, color: T.faint, fontSize: 10 }}>
                <IcLock s={10} /> хранится в AES-256
              </span>
            </div>
            <div style={{ position: 'relative' }}>
              <input
                type={showSecret ? 'text' : 'password'}
                aria-label="API secret" disabled={credentialsLocked} value={secret} onChange={e => { setSecret(e.target.value); setTestState('idle'); setTestMsg(null) }}
                placeholder="секрет"
                style={{ ...fieldInput, ...mono, fontSize: 12, paddingRight: 38 }}
              />
              <button onClick={() => setShowSecret(v => !v)} style={{
                position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)',
                background: 'transparent', border: 0, color: T.dim, cursor: 'pointer', padding: 6,
              }}>
                {showSecret ? <IcEyeOff s={14} /> : <IcEye s={14} />}
              </button>
            </div>
          </div>
        </Step>

        {/* Step 4 — IP */}
        <Step n={4} title="IP-whitelist" hint="рекомендуем">
          <div style={{ position: 'relative' }}>
            <input
              value={ip} onChange={e => setIp(e.target.value)}
              placeholder="185.94.32.0/24 (наши IP)"
              style={{ ...fieldInput, ...mono, fontSize: 12, paddingRight: 90 }}
            />
            <button onClick={() => setIp('185.94.32.0/24')} style={{
              position: 'absolute', right: 5, top: 5, bottom: 5,
              padding: '0 10px', background: 'rgba(91,140,255,.12)',
              border: '1px solid rgba(91,140,255,.25)', color: '#b8c8ff',
              borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
            }}>наши IP</button>
          </div>
        </Step>

        {testState === 'ok' && testResult && <KeyVerificationSummary result={testResult} />}

        {/* test + save */}
        <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <button onClick={runTest} disabled={!filled || credentialsLocked} style={{
              width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '10px 0',
              background: !filled ? 'rgba(255,255,255,.02)' : testState === 'ok' ? T.greenSoft : testState === 'fail' ? T.redSoft : 'rgba(255,255,255,.04)',
              color: !filled ? T.faint : testState === 'ok' ? T.green : testState === 'fail' ? T.red : T.body,
              border: `1px solid ${testState === 'ok' ? T.greenBd : testState === 'fail' ? T.redBd : T.border}`,
              borderRadius: 8, fontSize: 12, fontWeight: 600,
              cursor: filled && testState !== 'testing' ? 'pointer' : 'not-allowed', fontFamily: 'inherit',
            }}>
              {testState === 'idle'    && <><IcRefresh s={12} w={2.2} /> Проверить ключ</>}
              {testState === 'testing' && <><span style={{ display: 'inline-flex', animation: 'spin 1s linear infinite' }}><IcRefresh s={12} w={2.2} /></span> Подключаемся…</>}
              {testState === 'ok'      && <><IcCheck s={12} w={2} /> Подключение успешно</>}
              {testState === 'fail'    && <><IcAlert s={12} w={2} /> Ключ не принят</>}
            </button>
            {testState === 'fail' && testMsg && (
              <div style={{ fontSize: 11, color: T.red, paddingLeft: 2 }}>{testMsg}</div>
            )}
          </div>
          <SaveAccountButton onClick={handleSubmit} disabled={testState !== 'ok' || saving}>
            {saving ? 'Сохранение…' : 'Сохранить ключ'}
          </SaveAccountButton>
        </div>

        {/* collapsible guide */}
        <div style={{ borderTop: `1px solid ${T.border}`, marginTop: 4 }}>
          <button onClick={() => setHowToOpen(v => !v)} style={{
            width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '12px 0',
            background: 'transparent', border: 0, cursor: 'pointer', color: T.dim,
            fontFamily: 'inherit', fontSize: 12, fontWeight: 600, textAlign: 'left',
          }}>
            <IcInfo s={14} c={T.dim} />
            <span style={{ flex: 1 }}>Как создать ключ на бирже?</span>
            <span style={{
              display: 'inline-flex', transition: 'transform .15s',
              transform: howToOpen ? 'rotate(180deg)' : 'none', color: T.faint,
            }}>
              <IcChev s={14} />
            </span>
          </button>
          {howToOpen && (
            <div className="fadein" style={{ paddingBottom: 4 }}>
              <HowTo exchange={exchange} naked />
            </div>
          )}
        </div>
        </>}
      </div>
    </div>
  )
}

/* ─── HowTo ───────────────────────────────────────────────────────────────── */
function HowTo({ exchange, naked = false }: { exchange: string; naked?: boolean }) {
  const ex = EXCHANGES[exchange] ?? EXCHANGES.bybit
  const steps = [
    { t: 'Зайдите в раздел API', d: `Профиль → API · ${ex.name}` },
    { t: 'Создайте новый ключ', d: 'Системный, без HMAC-привязки к устройству' },
    { t: 'Включите права: чтение и торговля', d: 'Spot, Derivatives — по необходимости' },
    { t: 'Запретите вывод средств', d: 'Мы не запрашиваем этого права' },
    { t: 'Привяжите наши IP', d: '185.94.32.0/24 — повышает безопасность' },
    { t: 'Скопируйте key + secret сюда', d: 'Secret показывается только при создании' },
  ]
  const inner = (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <ExBadge id={exchange} size={22} />
        <div style={{ flex: 1 }}>
          <div style={{ ...grotesk, fontSize: 13, fontWeight: 700, color: T.text }}>Как создать ключ на {ex.name}</div>
          <div style={{ fontSize: 11, color: T.dim, marginTop: 1 }}>~ 90 секунд · не отправляйте секрет в чат</div>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
        {steps.map((s, i) => (
          <div key={i} style={{ display: 'flex', gap: 12, padding: '8px 0', borderTop: i ? `1px dashed ${T.border}` : 'none' }}>
            <div style={{
              flexShrink: 0, width: 20, height: 20, borderRadius: 6,
              background: 'rgba(255,255,255,.04)', border: `1px solid ${T.border}`,
              color: T.body, fontSize: 11, fontWeight: 700, ...mono,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            }}>{i + 1}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 12, color: T.text, fontWeight: 600 }}>{s.t}</div>
              <div style={{ fontSize: 11, color: T.dim, marginTop: 1 }}>{s.d}</div>
            </div>
          </div>
        ))}
      </div>
      <div style={{
        marginTop: 12, padding: '10px 12px',
        background: 'rgba(65,210,139,.05)', border: `1px solid ${T.greenBd}`, borderRadius: 10,
        display: 'flex', gap: 10, alignItems: 'flex-start',
      }}>
        <IcShieldOk s={14} c={T.green} w={2} />
        <div style={{ fontSize: 11, color: T.body, lineHeight: 1.5 }}>
          <b style={{ color: T.green }}>Что мы никогда не делаем:</b> не запрашиваем «Withdraw», не отправляем ключ на третьи серверы,
          не показываем секрет после сохранения.
        </div>
      </div>
    </>
  )
  if (naked) return <>{inner}</>
  return (
    <div style={{ background: T.panel, border: `1px solid ${T.border}`, borderRadius: 14, padding: '14px 16px' }}>
      {inner}
    </div>
  )
}

/* ─── EmptyState ─────────────────────────────────────────────────────────── */
function EmptyState({ onAddKey }: { onAddKey: () => void }) {
  return (
    <div style={{
      background: 'linear-gradient(180deg, rgba(91,140,255,.04) 0%, rgba(255,255,255,.01) 100%)',
      border: `1px dashed ${T.borderHi}`, borderRadius: 16,
      padding: '48px 32px', display: 'flex', flexDirection: 'column', alignItems: 'center',
      textAlign: 'center', gap: 14,
    }}>
      <div style={{
        width: 64, height: 64, borderRadius: 18,
        background: 'linear-gradient(135deg, rgba(91,140,255,.25), rgba(193,77,255,.15))',
        border: '1px solid rgba(123,140,255,.30)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#b8c8ff',
        boxShadow: '0 20px 40px -20px rgba(91,140,255,.6)',
      }}>
        <IcKey s={28} w={1.8} />
      </div>
      <div>
        <h2 style={{ margin: 0, ...grotesk, fontSize: 20, fontWeight: 700, color: T.text, letterSpacing: -0.3 }}>
          Создайте первый торговый аккаунт
        </h2>
        <p style={{ margin: '8px auto 0', maxWidth: 440, fontSize: 13, color: T.dim, lineHeight: 1.5 }}>
          Выберите биржу и тип аккаунта в форме создания.
        </p>
      </div>
      <button onClick={onAddKey} style={{
        display: 'inline-flex', alignItems: 'center', gap: 7, padding: '10px 18px 10px 14px',
        background: 'linear-gradient(180deg, #4a7dff 0%, #3a67e6 100%)',
        color: '#fff', border: 0, borderRadius: 9, fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit',
        boxShadow: '0 10px 24px -10px rgba(74,125,255,.6)',
      }}>
        <IcPlus s={13} w={2.2} /> Создать аккаунт
      </button>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
        {Object.entries(EXCHANGES).slice(0, 6).map(([id, e]) => (
          <div key={id} title={e.supported ? undefined : 'Скоро будет доступно'} style={{
            display: 'inline-flex', alignItems: 'center', gap: 6,
            padding: '5px 10px 5px 5px', background: 'rgba(255,255,255,.03)',
            border: `1px solid ${T.border}`, borderRadius: 999, fontSize: 11,
            color: e.supported ? T.body : T.faint, fontWeight: 500,
            opacity: e.supported ? 1 : 0.6,
          }}>
            <span style={{ display: 'inline-flex', filter: e.supported ? 'none' : 'grayscale(1)' }}>
              <ExBadge id={id} size={16} />
            </span>
            {e.name}
          </div>
        ))}
        <span style={{ fontSize: 11, color: T.dim }}>+ ещё 2</span>
      </div>
      <p style={{ margin: 0, fontSize: 11, color: T.faint }}>
        Bybit и Binance уже доступны — остальные биржи скоро будут добавлены
      </p>
    </div>
  )
}

/* ─── Toolbar ────────────────────────────────────────────────────────────── */
function Toolbar({ search, setSearch, filter, setFilter, counts, onAddKey }: {
  search: string; setSearch: (v: string) => void
  filter: string; setFilter: (v: string) => void
  counts: Record<string, number>
  onAddKey: () => void
}) {
  const filters = [
    { id: 'all',    label: 'Все',               c: undefined },
    { id: 'active', label: 'Активные',           c: T.green },
    { id: 'issues', label: 'Требуют внимания',   c: T.orange },
    { id: 'paused', label: 'Остановленные',      c: T.dim },
  ]
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
      <div style={{ position: 'relative', flex: '1 1 240px', maxWidth: 340 }}>
        <input
          value={search} onChange={e => setSearch(e.target.value)}
          placeholder="Поиск по названию или бирже…"
          style={{
            width: '100%', background: 'rgba(0,0,0,.25)', color: T.text,
            border: `1px solid ${T.border}`, borderRadius: 8, padding: '8px 12px 8px 34px',
            fontSize: 12, fontFamily: 'inherit', outline: 'none',
          }}
        />
        <span style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}>
          <IcSearch s={13} c={T.dim} />
        </span>
      </div>
      <div style={{ display: 'flex', gap: 4, padding: 3, background: 'rgba(0,0,0,.25)', border: `1px solid ${T.border}`, borderRadius: 8 }}>
        {filters.map(f => (
          <button key={f.id} onClick={() => setFilter(f.id)} style={{
            display: 'inline-flex', alignItems: 'center', gap: 6,
            padding: '6px 10px',
            background: filter === f.id ? 'rgba(123,140,255,.18)' : 'transparent',
            color: filter === f.id ? T.text : T.dim,
            border: 0, borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
          }}>
            {f.label}
            <span style={{
              fontSize: 10, ...mono,
              color: filter === f.id ? (f.c ?? '#b8c8ff') : T.faint, fontWeight: 700,
            }}>{counts[f.id] ?? 0}</span>
          </button>
        ))}
      </div>
      <div style={{ flex: 1 }} />
      <button onClick={onAddKey} style={{
        display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 14px 8px 11px',
        background: 'linear-gradient(180deg, #4a7dff 0%, #3a67e6 100%)',
        color: '#fff', border: 0, borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
        boxShadow: '0 6px 16px -8px rgba(74,125,255,.6)',
      }}>
        <IcPlus s={12} w={2.2} /> Создать аккаунт
      </button>
    </div>
  )
}

/* ─── StatsStrip ─────────────────────────────────────────────────────────── */
function StatCard({ label, value, sub, accent, isMono = false }: {
  label: string; value: string | number; sub: string; accent?: string; isMono?: boolean
}) {
  return (
    <div style={{
      flex: '1 1 180px', background: T.panel, border: `1px solid ${T.border}`, borderRadius: 12,
      padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 4,
    }}>
      <div style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: 1.2, fontWeight: 600 }}>{label}</div>
      <div style={{
        fontFamily: isMono ? "'JetBrains Mono', monospace" : "'Space Grotesk', sans-serif",
        fontSize: isMono ? 18 : 22, fontWeight: 700, color: accent ?? T.text, letterSpacing: -0.4, lineHeight: 1.1,
      }}>{value}</div>
      <div style={{ fontSize: 11, color: T.dim }}>{sub}</div>
    </div>
  )
}

function StatsStrip({ accounts, paperAccounts, balances, paperBalances, verifyData }: {
  accounts: ExchangeAccount[]
  paperAccounts: PaperAccount[]
  balances: Record<string, BalanceResult>
  paperBalances: Record<string, BalanceResult>
  verifyData: Record<string, VerifyResult>
}) {
  const active = accounts.filter(a => a.is_active).length + paperAccounts.length
  const paperOnly = accounts.length === 0
  const displayedBalances = paperOnly ? paperBalances : balances
  const issues   = accounts.filter(a => {
    const v = verifyData[a.id]
    return (v && !v.ok) || (a.expires_at && (daysLeft(a.expires_at) ?? 999) < 21)
  }).length
  const equity   = Object.values(displayedBalances).reduce((s, b) => s + (b.ok && b.equity ? b.equity : 0), 0)
  // a partial sum would understate the total, and an all-zero one looks like an empty account
  const serverDown = Object.values(displayedBalances).some(isServerUnavailable)
  const exchanges = new Set([...accounts, ...paperAccounts].map(a => a.exchange.toLowerCase())).size

  return (
    <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 22 }}>
      <StatCard label="Всего аккаунтов"      value={accounts.length + paperAccounts.length} sub={`${exchanges} бирж`} />
      <StatCard label="Активных"               value={active}          sub="доступны для торговли"       accent={T.green} />
      <StatCard label="Требуют внимания"        value={issues}          sub={issues ? 'ошибка / истекает' : 'всё в порядке'} accent={issues ? T.orange : T.body} />
      <StatCard label={paperOnly ? 'Совокупный баланс' : 'Совокупный equity'}
        value={serverDown || (paperOnly && Object.keys(paperBalances).length < paperAccounts.length) ? '—' : fmt$(equity)}
        sub={serverDown ? 'сервер недоступен' : paperOnly ? 'по виртуальным счетам' : 'по реальным счетам'}
        accent={serverDown ? T.orange : undefined} />
      <StatCard label="Последняя синхронизация" value="авто"            sub="каждые 30s"            isMono />
    </div>
  )
}

/* ─── PageHead ────────────────────────────────────────────────────────────── */
function PageHead({ count }: { count: number }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 24, flexWrap: 'wrap', marginBottom: 22 }}>
      <div style={{ flex: '1 1 320px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
          <div style={{
            width: 28, height: 28, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'linear-gradient(135deg, rgba(91,140,255,.25), rgba(193,77,255,.18))',
            border: '1px solid rgba(123,140,255,.3)', color: '#b8c8ff',
          }}>
            <IcKey s={15} w={2} />
          </div>
          <h1 style={{ ...grotesk, fontSize: 24, fontWeight: 700, letterSpacing: -0.5, margin: 0, color: T.text }}>
            API ключи
          </h1>
          <span style={{
            ...mono, fontSize: 11, color: T.dim,
            padding: '3px 8px', background: 'rgba(255,255,255,.04)', border: `1px solid ${T.border}`, borderRadius: 6,
          }}>{count} подключено</span>
        </div>
        <p style={{ margin: 0, fontSize: 13, color: T.dim, maxWidth: 680, lineHeight: 1.5 }}>
          Подключите API-ключ биржи для реальной торговли или создайте виртуальный аккаунт с учебным балансом.
          Мы никогда не запрашиваем право на вывод и храним секрет в зашифрованном виде.
        </p>
      </div>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px',
        background: T.panel, border: `1px solid ${T.border}`, borderRadius: 12,
      }}>
        <IcShieldOk s={16} c={T.green} w={1.8} />
        <div style={{ fontSize: 12, color: T.body, lineHeight: 1.3 }}>
          <div style={{ fontWeight: 600, color: T.text }}>AES-256 · IP whitelist</div>
          <div style={{ color: T.dim, fontSize: 11 }}>данные зашифрованы на сервере</div>
        </div>
      </div>
    </div>
  )
}

/* ─── Modals ─────────────────────────────────────────────────────────────── */
function Modal({ open, onClose, children, width = 460 }: { open: boolean; onClose: () => void; children: React.ReactNode; width?: number }) {
  if (!open) return null
  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'rgba(8,10,16,.65)', backdropFilter: 'blur(6px)', padding: 20,
    }} onClick={onClose}>
      <div onClick={e => e.stopPropagation()} style={{
        width: '100%', maxWidth: width,
        background: T.panel, border: `1px solid ${T.borderHi}`, borderRadius: 16,
        boxShadow: '0 40px 80px -20px rgba(0,0,0,.7)',
        animation: 'modalIn .18s ease-out', overflow: 'hidden',
      }}>
        {children}
      </div>
    </div>
  )
}

function ConfirmDelete({ acc, onCancel, onConfirm }: {
  acc: ExchangeAccount; onCancel: () => void; onConfirm: () => void
}) {
  const [text, setText] = useState('')
  const phrase = 'УДАЛИТЬ'
  const can = text.trim().toUpperCase() === phrase
  return (
    <>
      <div style={{ padding: '18px 20px 14px', borderBottom: `1px solid ${T.border}`, display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{
          width: 36, height: 36, borderRadius: 10, background: T.redSoft, border: `1px solid ${T.redBd}`,
          display: 'flex', alignItems: 'center', justifyContent: 'center', color: T.red, flexShrink: 0,
        }}>
          <IcTrash s={18} w={2} />
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ ...grotesk, fontSize: 15, fontWeight: 700, color: T.text }}>Удалить API ключ</div>
          <div style={{ fontSize: 12, color: T.dim, marginTop: 2 }}>«{acc.label}» · {EXCHANGES[acc.exchange.toLowerCase()]?.name ?? acc.exchange}</div>
        </div>
        <button onClick={onCancel} style={{ background: 'transparent', border: 0, color: T.dim, cursor: 'pointer', padding: 6 }}>
          <IcX s={16} />
        </button>
      </div>
      <div style={{ padding: '16px 20px' }}>
        <p style={{ margin: '0 0 10px', fontSize: 13, color: T.body, lineHeight: 1.55 }}>
          Ключ будет удалён из платформы. Все стратегии и боты, использующие его, остановятся.
          На стороне биржи ключ <b style={{ color: T.text }}>останется активным</b> — удалите его в личном кабинете биржи.
        </p>
        <div style={{ fontSize: 11, color: T.dim, marginBottom: 6 }}>
          Введите <span style={{ ...mono, color: T.text, fontWeight: 600 }}>{phrase}</span> для подтверждения:
        </div>
        <input
          value={text} onChange={e => setText(e.target.value)} autoFocus
          style={{
            width: '100%', background: 'rgba(0,0,0,.3)', color: T.text,
            border: `1px solid ${can ? T.redBd : T.border}`, borderRadius: 8, padding: '9px 12px',
            fontSize: 13, ...mono, outline: 'none',
          }}
        />
      </div>
      <div style={{ padding: '12px 20px 18px', display: 'flex', gap: 8, justifyContent: 'flex-end', background: 'rgba(255,255,255,.01)' }}>
        <button onClick={onCancel} style={{
          padding: '9px 14px', background: 'rgba(255,255,255,.04)', color: T.body,
          border: `1px solid ${T.border}`, borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
        }}>Отмена</button>
        <button disabled={!can} onClick={onConfirm} style={{
          padding: '9px 14px',
          background: can ? '#d04545' : 'rgba(208,69,69,.20)',
          color: can ? '#fff' : 'rgba(252,165,165,.4)',
          border: 0, borderRadius: 8, fontSize: 12, fontWeight: 700,
          cursor: can ? 'pointer' : 'not-allowed', fontFamily: 'inherit',
          boxShadow: can ? '0 6px 16px -8px rgba(208,69,69,.7)' : 'none',
        }}>Удалить ключ</button>
      </div>
    </>
  )
}

function ConfirmRotate({ acc, onCancel, onConfirm }: {
  acc: ExchangeAccount; onCancel: () => void; onConfirm: (key: string, secret: string) => void
}) {
  const [newKey, setNewKey]     = useState('')
  const [newSecret, setNewSecret] = useState('')
  const [show, setShow]         = useState(false)
  const filled = newKey.length > 4 && newSecret.length > 4
  return (
    <>
      <div style={{ padding: '18px 20px 14px', borderBottom: `1px solid ${T.border}`, display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{
          width: 36, height: 36, borderRadius: 10,
          background: 'rgba(91,140,255,.15)', border: '1px solid rgba(91,140,255,.30)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#b8c8ff', flexShrink: 0,
        }}>
          <IcRefresh s={18} w={2} />
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ ...grotesk, fontSize: 15, fontWeight: 700, color: T.text }}>Ротейт ключа</div>
          <div style={{ fontSize: 12, color: T.dim, marginTop: 2 }}>«{acc.label}» · {EXCHANGES[acc.exchange.toLowerCase()]?.name ?? acc.exchange}</div>
        </div>
        <button onClick={onCancel} style={{ background: 'transparent', border: 0, color: T.dim, cursor: 'pointer', padding: 6 }}>
          <IcX s={16} />
        </button>
      </div>
      <div style={{ padding: '16px 20px' }}>
        <p style={{ margin: '0 0 14px', fontSize: 13, color: T.body, lineHeight: 1.55 }}>
          Создайте новую пару key/secret в личном кабинете {EXCHANGES[acc.exchange.toLowerCase()]?.name ?? acc.exchange} и вставьте сюда.
          Старая пара будет отозвана, стратегии переключатся на новую.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 11, color: T.dim, fontWeight: 600 }}>Новый API key</div>
            <input value={newKey} onChange={e => setNewKey(e.target.value)}
              placeholder="вставьте новый публичный ключ"
              style={{ ...fieldInput, ...mono, fontSize: 12 }} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 11, color: T.dim, fontWeight: 600 }}>Новый API secret</div>
            <div style={{ position: 'relative' }}>
              <input type={show ? 'text' : 'password'} value={newSecret} onChange={e => setNewSecret(e.target.value)}
                placeholder="новый секрет"
                style={{ ...fieldInput, ...mono, fontSize: 12, paddingRight: 38 }} />
              <button onClick={() => setShow(v => !v)} style={{
                position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)',
                background: 'transparent', border: 0, color: T.dim, cursor: 'pointer', padding: 6,
              }}>{show ? <IcEyeOff s={14} /> : <IcEye s={14} />}</button>
            </div>
          </div>
        </div>
        <div style={{
          marginTop: 14, padding: '10px 12px',
          background: 'rgba(65,210,139,.05)', border: `1px solid ${T.greenBd}`, borderRadius: 8,
          display: 'flex', gap: 8,
        }}>
          <IcShieldOk s={14} c={T.green} w={2} />
          <div style={{ fontSize: 11, color: T.body, lineHeight: 1.5 }}>
            Права, IP-whitelist и привязки ботов сохранятся. После сохранения старая пара перестанет работать.
          </div>
        </div>
      </div>
      <div style={{ padding: '12px 20px 18px', display: 'flex', gap: 8, justifyContent: 'flex-end', background: 'rgba(255,255,255,.01)' }}>
        <button onClick={onCancel} style={{
          padding: '9px 14px', background: 'rgba(255,255,255,.04)', color: T.body,
          border: `1px solid ${T.border}`, borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
        }}>Отмена</button>
        <button disabled={!filled} onClick={() => onConfirm(newKey, newSecret)} style={{
          padding: '9px 14px',
          background: filled ? 'linear-gradient(180deg, #4a7dff 0%, #3a67e6 100%)' : 'rgba(91,140,255,.20)',
          color: filled ? '#fff' : 'rgba(184,200,255,.5)',
          border: 0, borderRadius: 8, fontSize: 12, fontWeight: 700,
          cursor: filled ? 'pointer' : 'not-allowed', fontFamily: 'inherit',
          boxShadow: filled ? '0 6px 16px -8px rgba(74,125,255,.6)' : 'none',
        }}>Заменить ключ</button>
      </div>
    </>
  )
}

/* ─── Toast ──────────────────────────────────────────────────────────────── */
type ToastData = { kind: 'success' | 'info' | 'error'; title: string; desc?: string }

function Toast({ toast, onClose }: { toast: ToastData | null; onClose: () => void }) {
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(onClose, 4200)
    return () => clearTimeout(t)
  }, [toast, onClose])
  if (!toast) return null
  const map = {
    success: { c: T.green, bg: T.greenSoft, bd: T.greenBd, Ic: IcCheck },
    info:    { c: '#b8c8ff', bg: 'rgba(91,140,255,.12)', bd: 'rgba(91,140,255,.25)', Ic: IcInfo },
    error:   { c: T.red,   bg: T.redSoft,   bd: T.redBd,   Ic: IcAlert },
  }
  const m = map[toast.kind]
  const Ic = m.Ic
  return (
    <div style={{
      position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', zIndex: 200,
      display: 'flex', alignItems: 'center', gap: 10,
      padding: '12px 16px 12px 13px',
      background: T.panelHi, border: `1px solid ${m.bd}`, borderRadius: 12,
      boxShadow: '0 20px 40px -10px rgba(0,0,0,.6)',
      animation: 'slideUp .22s ease-out', maxWidth: 480,
    }}>
      <div style={{
        width: 28, height: 28, borderRadius: 8, background: m.bg, border: `1px solid ${m.bd}`,
        display: 'flex', alignItems: 'center', justifyContent: 'center', color: m.c, flexShrink: 0,
      }}>
        <Ic s={14} w={2} />
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 13, color: T.text, fontWeight: 600 }}>{toast.title}</div>
        {toast.desc && <div style={{ fontSize: 11, color: T.dim, marginTop: 1 }}>{toast.desc}</div>}
      </div>
      <button onClick={onClose} style={{ background: 'transparent', border: 0, color: T.dim, cursor: 'pointer', padding: 6 }}>
        <IcX s={14} />
      </button>
    </div>
  )
}

/* ─── AccountsPage ────────────────────────────────────────────────────────── */
export function AccountsPage() {
  const [accounts, setAccounts]     = useState<ExchangeAccount[]>([])
  const [balances, setBalances]     = useState<Record<string, BalanceResult>>({})
  const [verifyData, setVerifyData] = useState<Record<string, VerifyResult>>({})
  const [latencies, setLatencies]   = useState<Record<string, number>>({})
  const [loading, setLoading]       = useState(true)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [search, setSearch]         = useState('')
  const [filter, setFilter]         = useState('all')
  const [testing, setTesting]       = useState<string | null>(null)
  const [modal, setModal]           = useState<null | { type: 'delete' | 'rotate'; acc: ExchangeAccount }>(null)
  const [toast, setToast]           = useState<ToastData | null>(null)
  const [addKeyOpen, setAddKeyOpen] = useState(false)
  const [paperAccounts, setPaperAccounts] = useState<PaperAccount[]>([])
  const [paperBalances, setPaperBalances] = useState<Record<string, BalanceResult>>({})
  const [paperLoading, setPaperLoading] = useState(true)
  const [paperError, setPaperError] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    apiClient.get<PaperAccount[]>('/paper-accounts', { signal: controller.signal })
      .then(async ({ data }) => {
        if (controller.signal.aborted) return
        setPaperAccounts(data)
        setPaperLoading(false)
        const entries = await Promise.allSettled(data.map(async account => {
          const { data: state } = await apiClient.get<{ deposit: number; realized: number }>(
            `/paper-accounts/${account.id}/trading`, { signal: controller.signal },
          )
          return [account.id, { ok: true, equity: state.deposit + state.realized }] as const
        }))
        if (!controller.signal.aborted) {
          setPaperBalances(previous => ({
            ...previous,
            ...Object.fromEntries(entries.flatMap(entry => entry.status === 'fulfilled' ? [entry.value] : [])),
          }))
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setPaperError(true)
        setPaperLoading(false)
      })
    return () => controller.abort()
  }, [])

  const showToast = useCallback((t: ToastData) => { setToast(t) }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const accs = await listAccounts()
      setAccounts(accs)
      const bals: Record<string, BalanceResult> = {}
      await Promise.allSettled(accs.map(async a => {
        try { bals[a.id] = await getAccountBalance(a.id) } catch { /* skip */ }
      }))
      setBalances(bals)
    } catch {
      setAccounts([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const checking = useRef(new Set<string>())
  useEffect(() => {
    if (expandedId && accounts.some(account => account.id === expandedId)) void handleTest({ id: expandedId }, true)
  }, [expandedId])

  async function handleTest(acc: Pick<ExchangeAccount, 'id'>, quiet = false) {
    if (checking.current.has(acc.id)) return
    checking.current.add(acc.id)
    setTesting(acc.id)
    const t0 = Date.now()
    try {
      const result = await verifyAccount(acc.id)
      const lat = Date.now() - t0
      setVerifyData(v => ({ ...v, [acc.id]: result }))
      setLatencies(l => ({ ...l, [acc.id]: lat }))
      if (quiet) return
      if (result.ok) {
        showToast({ kind: 'success', title: 'Подключение успешно', desc: `${lat} ms · ключ активен` })
      } else {
        showToast({ kind: 'error', title: 'Ошибка подключения', desc: result.message ?? 'Проверьте ключ' })
      }
    } catch {
      showToast({ kind: 'error', title: 'Ошибка проверки', desc: 'Не удалось связаться с биржей' })
    } finally {
      checking.current.delete(acc.id)
      setTesting(id => id === acc.id ? null : id)
    }
  }

  async function handleAddKey(data: { exchange: string; label: string; apiKey: string; secret: string; ip: string }) {
    try {
      const newAcc = await createAccount({
        exchange: data.exchange,
        label: data.label || `${EXCHANGES[data.exchange]?.name ?? data.exchange} · ${new Date().toLocaleDateString('ru-RU')}`,
        api_key: data.apiKey,
        secret:  data.secret,
      })
      setAccounts(prev => [newAcc, ...prev])
      setExpandedId(newAcc.id)
      setAddKeyOpen(false)
      window.dispatchEvent(new Event('accounts-changed'))
      showToast({
        kind: 'success',
        title: `${EXCHANGES[data.exchange]?.name ?? data.exchange} подключён`,
        desc: `«${newAcc.label}» · ключ активен, баланс синхронизируется`,
      })
      // load balance for new account
      getAccountBalance(newAcc.id).then(b => setBalances(prev => ({ ...prev, [newAcc.id]: b }))).catch(() => {})
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error
      showToast({ kind: 'error', title: 'Ошибка добавления', desc: msg ?? 'Проверьте данные' })
      throw err
    }
  }

  async function handleToggle(acc: ExchangeAccount) {
    try {
      const updated = await toggleAccountActive(acc.id)
      setAccounts(prev => prev.map(a => a.id === updated.id ? updated : a))
      window.dispatchEvent(new Event('accounts-changed'))
      showToast({ kind: 'info', title: updated.is_active ? 'Ключ активирован' : 'Ключ приостановлен', desc: `«${acc.label}»` })
    } catch {
      showToast({ kind: 'error', title: 'Ошибка', desc: 'Не удалось изменить статус' })
    }
  }

  async function handleSaveRiskSettings(acc: ExchangeAccount, values: RiskSettingsInput) {
    await patchAccountRiskSettings(acc.id, values)
    setAccounts(prev => prev.map(a => a.id === acc.id ? { ...a, ...values } : a))
    showToast({ kind: 'info', title: 'Риск-настройки сохранены', desc: `«${acc.label}»` })
  }

  async function confirmDelete() {
    if (!modal || modal.type !== 'delete') return
    const acc = modal.acc
    try {
      await deleteAccount(acc.id)
      setAccounts(prev => prev.filter(a => a.id !== acc.id))
      if (expandedId === acc.id) setExpandedId(null)
      window.dispatchEvent(new Event('accounts-changed'))
      showToast({ kind: 'info', title: 'Ключ удалён', desc: `«${acc.label}» · ${EXCHANGES[acc.exchange.toLowerCase()]?.name ?? acc.exchange}` })
    } catch {
      showToast({ kind: 'error', title: 'Ошибка удаления' })
    }
    setModal(null)
  }

  async function confirmRotate(newKey: string, newSecret: string) {
    if (!modal || modal.type !== 'rotate') return
    const acc = modal.acc
    try {
      // create new account with same label, delete old
      const newAcc = await createAccount({ exchange: acc.exchange, label: acc.label, api_key: newKey, secret: newSecret })
      await deleteAccount(acc.id)
      setAccounts(prev => [newAcc, ...prev.filter(a => a.id !== acc.id)])
      setExpandedId(newAcc.id)
      window.dispatchEvent(new Event('accounts-changed'))
      showToast({ kind: 'success', title: 'Ключ обновлён', desc: 'Старая пара отозвана, стратегии переключились' })
    } catch {
      showToast({ kind: 'error', title: 'Ошибка ротейта' })
    }
    setModal(null)
  }

  const items: AccountListItem[] = useMemo(() => [
    ...accounts.map(account => ({ kind: 'real' as const, account })),
    ...paperAccounts.map(account => ({ kind: 'paper' as const, account })),
  ], [accounts, paperAccounts])

  const counts = useMemo(() => ({
    all:    accounts.length + paperAccounts.length,
    active: accounts.filter(a => a.is_active).length + paperAccounts.length,
    issues: accounts.filter(a => !a.is_active || (verifyData[a.id] && !verifyData[a.id].ok)).length,
    paused: accounts.filter(a => !a.is_active).length,
  }), [accounts, paperAccounts.length, verifyData])

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    return items.filter(item => {
      const a = item.account
      if (q && !`${a.label} ${a.exchange}`.toLowerCase().includes(q)) return false
      if (item.kind === 'paper') return filter === 'all' || filter === 'active'
      const active = item.account.is_active
      if (filter === 'active') return active
      if (filter === 'paused') return !active
      if (filter === 'issues') return !active || verifyData[a.id]?.ok === false
      return true
    })
  }, [items, verifyData, search, filter])

  return (
    <div style={{ color: T.body, fontFamily: "'Inter', system-ui, sans-serif", maxWidth: 1280, margin: '0 auto' }}>
      <PageHead count={items.length} />
      {paperError && <p role="alert" style={{ color: T.red }}>Не удалось загрузить виртуальные аккаунты</p>}

      {loading || (paperLoading && !accounts.length) ? (
        <div style={{ padding: '60px 0', textAlign: 'center', color: T.dim, fontSize: 13 }}>
          <span style={{ display: 'inline-flex', animation: 'spin 1s linear infinite', marginRight: 8 }}>
            <IcRefresh s={16} c={T.dim} />
          </span>
          Загрузка…
        </div>
      ) : (
        <>
          {items.length > 0 && (
            <StatsStrip accounts={accounts} paperAccounts={paperAccounts}
              balances={balances} paperBalances={paperBalances} verifyData={verifyData} />
          )}
          {items.length === 0 ? (
            <EmptyState onAddKey={() => setAddKeyOpen(true)} />
          ) : (
            <>
              <Toolbar search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} counts={counts} onAddKey={() => setAddKeyOpen(true)} />
              <div role="list" aria-label="Торговые аккаунты" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {visible.map(item => {
                  const id = item.account.id
                  const common = {
                    item, expanded: expandedId === id, onToggle: () => setExpandedId(expandedId === id ? null : id),
                  }
                  if (item.kind === 'paper') {
                    return <KeyCard key={id} {...common} balance={paperBalances[id] ?? null} verify={null} latency={null} testing={false} />
                  }
                  const acc = item.account
                  return (
                    <KeyCard
                      key={id}
                      {...common}
                      balance={balances[id] ?? null}
                      verify={verifyData[id] ?? null}
                      latency={latencies[id] ?? null}
                      testing={testing === id || checking.current.has(id)}
                      onTest={() => handleTest(acc)}
                      onDelete={() => setModal({ type: 'delete', acc })}
                      onRotate={() => setModal({ type: 'rotate', acc })}
                      onPause={() => handleToggle(acc)}
                      onSaveRisk={(values) => handleSaveRiskSettings(acc, values)}
                    />
                  )
                })}
                {visible.length === 0 && (
                  <div style={{
                    padding: '40px 20px', textAlign: 'center', color: T.dim, fontSize: 13,
                    background: T.card, border: `1px dashed ${T.border}`, borderRadius: 12,
                  }}>
                    По фильтру ничего не найдено.
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      <Modal open={addKeyOpen} onClose={() => setAddKeyOpen(false)} width={600}>
        <AddKeyPanel onSubmit={handleAddKey} onPaperCreated={account => {
          setPaperAccounts(prev => [account, ...prev])
          setPaperBalances(prev => ({ ...prev, [account.id]: { ok: true, equity: account.initial_balance } }))
          setExpandedId(account.id)
          window.dispatchEvent(new Event('paper-accounts-changed'))
          setAddKeyOpen(false)
          showToast({ kind: 'success', title: 'Виртуальный аккаунт создан', desc: 'Запустить AI-Bot можно в разделе «Боты»' })
        }} />
      </Modal>

      <Modal open={!!modal} onClose={() => setModal(null)}>
        {modal?.type === 'delete' && (
          <ConfirmDelete acc={modal.acc} onCancel={() => setModal(null)} onConfirm={confirmDelete} />
        )}
        {modal?.type === 'rotate' && (
          <ConfirmRotate acc={modal.acc} onCancel={() => setModal(null)} onConfirm={confirmRotate} />
        )}
      </Modal>

      <Toast toast={toast} onClose={() => setToast(null)} />

      <style>{`
        @keyframes pulse   { 0%,100%{opacity:1} 50%{opacity:.35} }
        @keyframes spin    { to{transform:rotate(360deg)} }
        @keyframes fadeIn  { from{opacity:0;transform:translateY(4px)} to{opacity:1;transform:none} }
        @keyframes slideUp { from{opacity:0;transform:translate(-50%,12px)} to{opacity:1;transform:translate(-50%,0)} }
        @keyframes modalIn { from{opacity:0;transform:scale(.96) translateY(8px)} to{opacity:1;transform:none} }
        .fadein { animation: fadeIn .18s ease-out; }
        input::placeholder { color: #5b6479; }
      `}</style>
    </div>
  )
}
