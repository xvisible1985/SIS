import { useState, useEffect, useMemo, useCallback, useRef, type CSSProperties } from 'react'
import { useNavigate } from 'react-router-dom'
import { getDashboard, getDashboardDeposit, type DepositDay, type DashboardData, type DailyPnL, type EquityPoint, type DashboardPeriod } from '../api/dashboard'
import { getAccountPositions, listAccounts, clearAccountStats } from '../api/accounts'
import { getPaperDashboard, getPaperDeposit } from '../api/paperPortfolio'
import { useSelectedAccount } from '../contexts/AccountContext'
import { listStrategies } from '../api/strategies'
import { PilotPairCard } from '../components/strategies/PilotPairOverview'
import type { Position, ExchangeAccount, Strategy } from '../types'
import { T, mono, grotesk, fmt$, fmtPct, Card, NoData, useIsMobile } from '../components/dashboard/shared'
import { TradeRowHeader, TradeRow } from '../components/dashboard/TradeRow'
import { groupDepositDays, drawdownOf, returnPct, type Drawdown, type DepositGroup, type DepositSlice } from '../components/dashboard/depositGroups'

// GET /accounts/:id/positions returns the raw exchange shape — no sizeUsdt field, and
// entry price comes through as avgPrice, not entryPrice (same gap already worked around
// in QuickStartPage.tsx's PosCard). Compute them the same way usePositionsWs.ts's
// mapPosition does for the WS-fed Terminal path, or every $-based figure derived from
// these positions here (Dashboard's position size/entry columns, asset allocation donut)
// stays stuck at 0.
function withComputedFields(p: Position): Position {
  const raw = p as unknown as Record<string, string | undefined>
  const entry = parseFloat(raw.entryPrice ?? raw.avgPrice ?? '0')
  const mark = parseFloat(p.markPrice || '0')
  const size = parseFloat(p.size || '0')
  const pnl = parseFloat(p.unrealisedPnl || '0')
  return {
    ...p,
    entryPrice: String(entry),
    sizeUsdt: size * (mark > 0 ? mark : entry),
    unrealisedPnlPct: entry > 0 && size > 0 ? ((pnl / (size * entry)) * 100).toFixed(2) : '0',
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function fmtPrice(v: number): string {
  return v < 10 ? v.toFixed(4) : v < 1000 ? v.toFixed(2) : v.toLocaleString('en-US')
}
function fmtDay(iso: string): string {
  // iso is either a plain "2026-06-03" or a full RFC3339 timestamp
  // ("2026-06-03T00:00:00+03:00", as sent by the backend for daily_pnl/equity_series) —
  // slicing to the date prefix first keeps this correct for both.
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}.${m}.${y}`
}
/** Short x-axis label: "06.03" for day, "14:00" for hour. */
function periodShortLabel(day: string, granularity: 'day' | 'hour'): string {
  if (granularity === 'hour') return day.slice(11, 13) + ':00'
  // "2026-06-03T00:00:00+03:00" → "06.03"
  const parts = day.slice(0, 10).split('-')
  return `${parts[1]}.${parts[2]}`
}
/** Full label for date-range headers: "03.06.2026" for day, "14:00" for hour. */
function periodFullLabel(day: string, granularity: 'day' | 'hour'): string {
  if (granularity === 'hour') return day.slice(11, 13) + ':00'
  return fmtDay(day)
}

// ─── Mobile hook (CSS matchMedia — same breakpoint as Tailwind md:768px) ─────
// ─── Catmull-Rom → cubic Bezier ───────────────────────────────────────────────
function smoothPath(pts: [number, number][]): string {
  if (pts.length < 2) return ''
  let d = `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[i + 2] ?? p2
    const c1x = p1[0] + (p2[0] - p0[0]) / 6
    const c1y = p1[1] + (p2[1] - p0[1]) / 6
    const c2x = p2[0] - (p3[0] - p1[0]) / 6
    const c2y = p2[1] - (p3[1] - p1[1]) / 6
    d += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p2[0].toFixed(2)},${p2[1].toFixed(2)}`
  }
  return d
}

// ─── Chart: Sparkline ─────────────────────────────────────────────────────────
function Sparkline({ data, width = 80, height = 24, color = T.green, strokeW = 1.4 }: {
  data: number[]; width?: number; height?: number; color?: string; strokeW?: number
}) {
  const id = useMemo(() => 'sp' + Math.random().toString(36).slice(2, 7), [])
  if (!data || data.length < 2) return <svg width={width} height={height} />
  const min = Math.min(...data), max = Math.max(...data), range = (max - min) || 1
  const step = width / (data.length - 1)
  const pts: [number, number][] = data.map((v, i) => [i * step, height - ((v - min) / range) * (height - 4) - 2])
  const line = smoothPath(pts)
  return (
    <svg width={width} height={height} style={{ display: 'block' }}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity=".28" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L${width},${height} L0,${height} Z`} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke={color} strokeWidth={strokeW} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ─── Chart: Area (for hero) ───────────────────────────────────────────────────
function AreaChart({ data, width = 540, height = 170, color = '#b8c8ff', fullHeight = false }: {
  data: number[]; width?: number; height?: number; color?: string; fullHeight?: boolean
}) {
  const id = useMemo(() => 'ac' + Math.random().toString(36).slice(2, 7), [])
  if (!data || data.length < 2) return <div style={{ flex: fullHeight ? 1 : undefined, height: fullHeight ? undefined : height }} />
  const min = Math.min(...data) * 0.992, max = Math.max(...data) * 1.005
  const range = max - min || 1
  const step = width / (data.length - 1)
  const pts: [number, number][] = data.map((v, i) => [i * step, height - ((v - min) / range) * (height - 12) - 6])
  const line = smoothPath(pts)
  const last = pts[pts.length - 1]
  const clipId = id + 'c'
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" preserveAspectRatio="none"
      style={{ display: 'block', ...(fullHeight ? { height: '100%', flex: 1 } : { height }) }}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity=".4" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
        <clipPath id={clipId}>
          <rect x="0" y="0" width={0} height={height}>
            <animate attributeName="width" from={0} to={width} dur="1.1s"
              calcMode="spline" keySplines="0.25 0.46 0.45 0.94" fill="freeze" />
          </rect>
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <path d={`${line} L${width},${height} L0,${height} Z`} fill={`url(#${id})`} />
        <path d={line} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <circle cx={last[0]} cy={last[1]} r="6" fill={color} opacity="0">
        <animate attributeName="opacity" from="0" to=".2" begin="0.95s" dur="0.25s" fill="freeze" />
      </circle>
      <circle cx={last[0]} cy={last[1]} r="3.5" fill={color} opacity="0">
        <animate attributeName="opacity" from="0" to="1" begin="0.95s" dur="0.25s" fill="freeze" />
      </circle>
      <circle cx={last[0]} cy={last[1]} r="1.8" fill="#0c1018" opacity="0">
        <animate attributeName="opacity" from="0" to="1" begin="0.95s" dur="0.25s" fill="freeze" />
      </circle>
    </svg>
  )
}

// ─── Chart: Daily PnL bars ────────────────────────────────────────────────────
function DailyBarsChart({ items, xLabels }: { items: DailyPnL[]; xLabels: string[] }) {
  const id = useMemo(() => 'db' + Math.random().toString(36).slice(2, 7), [])
  const vals = items.map(d => d.pnl)
  const W = 780, H = 200
  const pad = { t: 14, r: 10, b: 26, l: 48 }
  const w = W - pad.l - pad.r, h = H - pad.t - pad.b
  const max = Math.max(...vals.map(Math.abs), 0.01)
  const barW = (w / Math.max(vals.length, 1)) * 0.7
  const gap = (w / Math.max(vals.length, 1)) * 0.3
  const zeroY = pad.t + h / 2
  const clipId = id + 'c'

  if (vals.length === 0) {
    return <NoData height={H} />
  }
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" style={{ display: 'block' }}>
      <defs>
        <clipPath id={clipId}>
          <rect x={pad.l} y="0" width={0} height={H}>
            <animate attributeName="width" from={0} to={w} dur="1.1s"
              calcMode="spline" keySplines="0.25 0.46 0.45 0.94" fill="freeze" />
          </rect>
        </clipPath>
      </defs>
      <line x1={pad.l} x2={pad.l + w} y1={zeroY} y2={zeroY} stroke={T.borderHi} />
      {[max, max / 2, -max / 2, -max].map((v, i) => (
        <g key={i}>
          <line x1={pad.l} x2={pad.l + w} y1={zeroY - (v / max) * (h / 2)} y2={zeroY - (v / max) * (h / 2)} stroke={T.border} strokeDasharray="2 4" />
          <text x={pad.l - 6} y={zeroY - (v / max) * (h / 2) + 4} fill={T.faint} fontSize="10" fontFamily="'JetBrains Mono',monospace" textAnchor="end">
            {v >= 0 ? '+' : ''}{Math.round(v)}
          </text>
        </g>
      ))}
      <g clipPath={`url(#${clipId})`}>
        {vals.map((v, i) => {
          const x = pad.l + i * (barW + gap) + gap / 2
          const bh = Math.abs(v) / max * (h / 2)
          const y = v >= 0 ? zeroY - bh : zeroY
          return (
            <rect key={i} x={x} y={y} width={barW} height={Math.max(bh, 1.5)}
              fill={v >= 0 ? T.green : T.red} opacity={0.9} rx="1.5" />
          )
        })}
      </g>
      {xLabels.map((l, i) => (
        <text key={i} x={pad.l + (w * i) / Math.max(xLabels.length - 1, 1)} y={pad.t + h + 18}
          fill={T.faint} fontSize="10" fontFamily="'Inter',sans-serif" textAnchor="middle">{l}</text>
      ))}
    </svg>
  )
}

// ─── Deposit series: merge equity_series onto the daily_pnl x-axis ───────────
// equity_series is not guaranteed to have a snapshot in every daily_pnl bucket (a bucket
// might have trades but no balance fetch, or vice versa) — forward-fill from the last known
// snapshot, and back-fill any leading gap with the first known snapshot, so the resulting
// series is always fully defined and the line never has a gap.
function mergeEquityToDailyBuckets(dailyPnL: DailyPnL[], equitySeries: EquityPoint[]): number[] {
  const equityByDay = new Map(equitySeries.map(e => [e.day, e.equity]))
  let last = equitySeries.length > 0 ? equitySeries[0].equity : 0
  return dailyPnL.map(d => {
    const v = equityByDay.get(d.day)
    if (v != null) last = v
    return last
  })
}

// ─── Legend for the deposit/drawdown chart ────────────────────────────────────
function ChartLegend() {
  const items = [
    { label: 'Депозит', color: T.blue },
    { label: 'Свободный', color: T.green },
    { label: 'Просадка', color: T.red },
  ]
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
      {items.map(it => (
        <span key={it.label} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 10, fontWeight: 600, color: T.dim }}>
          <span style={{ width: 7, height: 7, borderRadius: 2, background: it.color, display: 'inline-block' }} />
          {it.label}
        </span>
      ))}
    </div>
  )
}

// ─── Chart: Deposit / Free deposit / Drawdown (hero) ──────────────────────────
function DepositChart({ dailyPnL, equitySeries, granularity }: {
  dailyPnL: DailyPnL[]; equitySeries: EquityPoint[]; granularity: 'day' | 'hour'
}) {
  const id = useMemo(() => 'dep' + Math.random().toString(36).slice(2, 7), [])

  const deposit = useMemo(() => mergeEquityToDailyBuckets(dailyPnL, equitySeries), [dailyPnL, equitySeries])
  const { free, drawdown } = useMemo(() => {
    let peak = -Infinity
    const free: number[] = []
    const drawdown: number[] = []
    for (const v of deposit) {
      if (v > peak) peak = v
      const dd = peak - v
      drawdown.push(dd)
      free.push(v - dd)
    }
    return { free, drawdown }
  }, [deposit])

  if (deposit.length < 2) return <NoData height={140} />

  const W = 400, H = 210
  const pad = { t: 10, r: 8, b: 20, l: 40 }
  const ddH = 30, ddGap = 8
  const mainH = H - pad.t - pad.b - ddH - ddGap
  const mainTop = pad.t
  const ddTop = mainTop + mainH + ddGap
  const ddBottom = ddTop + ddH
  const cw = W - pad.l - pad.r

  const allMin = Math.min(...deposit, ...free)
  const allMax = Math.max(...deposit, ...free)
  const vRange = Math.max(allMax - allMin, 0.01)
  const yMin = allMin - vRange * 0.08
  const yMax = allMax + vRange * 0.08
  const yRange = yMax - yMin

  const maxDD = Math.max(...drawdown, 0.01)
  const step = deposit.length > 1 ? cw / (deposit.length - 1) : 0

  const toMainPts = (arr: number[]): [number, number][] =>
    arr.map((v, i) => [pad.l + i * step, mainTop + mainH - ((v - yMin) / yRange) * mainH])
  const depositPts = toMainPts(deposit)
  const freePts = toMainPts(free)
  const ddPts: [number, number][] = drawdown.map((v, i) => [pad.l + i * step, ddBottom - (v / maxDD) * ddH])

  const depositPath = smoothPath(depositPts)
  const freePath = smoothPath(freePts)
  const ddPath = smoothPath(ddPts)

  const yTicks = 3
  const lastIdx = dailyPnL.length - 1
  const xIdxs = [0, Math.floor(lastIdx * 0.25), Math.floor(lastIdx * 0.5), Math.floor(lastIdx * 0.75), lastIdx]
  const xLabels = [...new Set(xIdxs)].map(i => ({ i, label: periodShortLabel(dailyPnL[i].day, granularity) }))

  const clipId = id + 'c'
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" preserveAspectRatio="none" style={{ display: 'block', height: '100%', flex: 1 }}>
      <defs>
        <clipPath id={clipId}>
          <rect x="0" y="0" width={0} height={H}>
            <animate attributeName="width" from={0} to={W} dur="1.1s"
              calcMode="spline" keySplines="0.25 0.46 0.45 0.94" fill="freeze" />
          </rect>
        </clipPath>
      </defs>
      {Array.from({ length: yTicks + 1 }).map((_, i) => {
        const v = yMin + (yRange * i) / yTicks
        const y = mainTop + mainH - ((v - yMin) / yRange) * mainH
        return (
          <g key={i}>
            <line x1={pad.l} x2={pad.l + cw} y1={y} y2={y} stroke={T.border} strokeDasharray="2 4" />
            <text x={pad.l - 6} y={y + 3} fill={T.faint} fontSize="9" fontFamily="'JetBrains Mono',monospace" textAnchor="end">
              {fmt$(v, 0)}
            </text>
          </g>
        )
      })}
      <g clipPath={`url(#${clipId})`}>
        <path d={freePath} fill="none" stroke={T.green} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        <path d={depositPath} fill="none" stroke={T.blue} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        <path d={ddPath} fill="none" stroke={T.red} strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      {xLabels.map(({ i, label }) => (
        <text key={i} x={pad.l + i * step} y={H - 4} fill={T.faint} fontSize="9" fontFamily="'Inter',sans-serif" textAnchor="middle">{label}</text>
      ))}
    </svg>
  )
}

// ─── Chart: Donut ─────────────────────────────────────────────────────────────
function DonutChart({ segs, size = 130, thick = 15 }: {
  segs: { pct: number; color: string }[]; size?: number; thick?: number
}) {
  const r = size / 2 - thick / 2
  const c = 2 * Math.PI * r
  const total = segs.reduce((s, x) => s + x.pct, 0) || 1
  let offset = 0
  return (
    <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
      <circle cx={size / 2} cy={size / 2} r={r} stroke={T.border} strokeWidth={thick} fill="none" />
      {segs.map((s, i) => {
        const frac = s.pct / total
        const dash = c * frac - 2.5
        const el = (
          <circle key={i} cx={size / 2} cy={size / 2} r={r}
            stroke={s.color} strokeWidth={thick} fill="none"
            strokeDasharray={`${dash} ${c - dash}`}
            strokeDashoffset={-c * offset}
            strokeLinecap="butt" />
        )
        offset += frac
        return el
      })}
    </svg>
  )
}

// ─── Primitives ───────────────────────────────────────────────────────────────
function Lbl({ children }: { children: React.ReactNode }) {
  return <div style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: '1.3px', fontWeight: 600 }}>{children}</div>
}

function SHead({ title, sub, right }: { title: string; sub?: string; right?: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 12 }}>
      <h2 style={{ margin: 0, ...grotesk, fontSize: 14, fontWeight: 700, color: T.text, letterSpacing: '-0.2px' }}>{title}</h2>
      {sub && <span style={{ fontSize: 11, color: T.dim }}>{sub}</span>}
      <div style={{ flex: 1 }} />
      {right}
    </div>
  )
}

function Pill({ c = T.body, bg = 'rgba(255,255,255,.04)', bd = T.border, children }: {
  c?: string; bg?: string; bd?: string; children: React.ReactNode
}) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 8px', background: bg, border: `1px solid ${bd}`, color: c, borderRadius: 999, fontSize: 11, fontWeight: 600 }}>
      {children}
    </span>
  )
}

function Delta({ val, pct, size = 'md' }: { val?: number | null; pct?: number | null; size?: 'sm' | 'md' | 'lg' }) {
  const v = val ?? pct ?? 0
  const up = v >= 0
  const c = up ? T.green : T.red
  const bg = up ? 'rgba(65,210,139,.14)' : 'rgba(248,113,113,.14)'
  const bd = up ? 'rgba(65,210,139,.28)' : 'rgba(248,113,113,.30)'
  const fs = size === 'lg' ? 13 : size === 'sm' ? 11 : 12
  const pd = size === 'lg' ? '4px 11px 4px 8px' : size === 'sm' ? '2px 7px 2px 5px' : '3px 9px 3px 6px'
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: pd, background: bg, border: `1px solid ${bd}`, color: c, borderRadius: 999, fontSize: fs, fontWeight: 700, ...mono }}>
      <svg width={fs - 1} height={fs - 1} viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
        {up ? <path d="M7 17L17 7M9 7h8v8" /> : <path d="M17 7L7 17M7 9v8h8" />}
      </svg>
      {val != null && <>{up ? '+' : ''}{fmt$(val)}</>}
      {pct != null && <>{val != null ? ' · ' : ''}{fmtPct(pct)}</>}
    </span>
  )
}

function StatBox({ label, value, good, bad, warn }: { label: string; value: string; good?: boolean; bad?: boolean; warn?: boolean }) {
  const c = bad ? T.red : warn ? T.orange : good ? T.green : T.text
  return (
    <div style={{ padding: '9px 11px', background: 'rgba(255,255,255,.03)', border: `1px solid ${T.border}`, borderRadius: 9 }}>
      <div style={{ fontSize: 10, color: T.dim, textTransform: 'uppercase', letterSpacing: '1px', fontWeight: 600 }}>{label}</div>
      <div style={{ ...mono, fontSize: 15, fontWeight: 700, marginTop: 3, color: c }}>{value}</div>
    </div>
  )
}

function SmRow({ label, value, c = T.body }: { label: string; value: string; c?: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
      <span style={{ fontSize: 12, color: T.dim }}>{label}</span>
      <span style={{ ...mono, fontSize: 13, fontWeight: 600, color: c }}>{value}</span>
    </div>
  )
}

// ─── Period tabs ──────────────────────────────────────────────────────────────
type Period = DashboardPeriod
const PERIODS: { id: Period; label: string }[] = [
  { id: '1d',  label: '1 день'  },
  { id: '7d',  label: '7 дней'  },
  { id: '30d', label: '30 дней' },
  { id: '90d', label: '90 дней' },
  { id: '1y',  label: '1 год'   },
  { id: 'all', label: 'Всё'     },
]

const PERIOD_SHORT: Record<Period, string> = { '1d': '1д', '7d': '7д', '30d': '30д', '90d': '90д', '1y': '1г', 'all': 'Всё' }

function PeriodTabs({ value, onChange, isMobile = false }: { value: Period; onChange: (p: Period) => void; isMobile?: boolean }) {
  return (
    <div style={{ overflowX: isMobile ? 'auto' : 'visible', WebkitOverflowScrolling: 'touch' as CSSProperties['WebkitOverflowScrolling'] }}>
      <div style={{ display: 'flex', gap: 2, padding: 3, background: 'rgba(0,0,0,.25)', border: `1px solid ${T.border}`, borderRadius: 10, ...(isMobile ? { width: 'max-content' } : {}) }}>
        {PERIODS.map(p => (
          <button key={p.id} onClick={() => onChange(p.id)} style={{
            padding: isMobile ? '6px 10px' : '7px 14px', border: 0, borderRadius: 7,
            fontSize: isMobile ? 11 : 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
            background: value === p.id ? 'rgba(123,140,255,.18)' : 'transparent',
            color: value === p.id ? T.text : T.dim, whiteSpace: 'nowrap',
          }}>{isMobile ? PERIOD_SHORT[p.id] : p.label}</button>
        ))}
      </div>
    </div>
  )
}

// ─── Hero card ────────────────────────────────────────────────────────────────
function HeroCard({ data, period, equity, equityPending = false, equityChange, isMobile = false }: {
  equityPending?: boolean; data: DashboardData; period: Period; equity: number | null; equityChange: { usd: number; pct: number } | null; isMobile?: boolean
}) {
  const { stats, daily_pnl, recent_trades } = data
  const pLabel = PERIODS.find(p => p.id === period)?.label ?? period

  const cumSeries = useMemo(() => {
    let acc = 0
    const base = Math.max(stats.total_pnl * 0.1, 0)
    return daily_pnl.map(d => { acc += d.pnl; return base + acc })
  }, [daily_pnl, stats.total_pnl])

  const rr = useMemo(() => {
    const wins = recent_trades.filter(t => (t.pnl ?? 0) > 0)
    const losses = recent_trades.filter(t => (t.pnl ?? 0) < 0)
    if (wins.length === 0 || losses.length === 0) return null
    const avgW = wins.reduce((s, t) => s + (t.pnl ?? 0), 0) / wins.length
    const avgL = Math.abs(losses.reduce((s, t) => s + (t.pnl ?? 0), 0) / losses.length)
    return avgL > 0 ? avgW / avgL : null
  }, [recent_trades])

  if (isMobile) {
    return (
      <div style={{
        background: 'linear-gradient(135deg,#131a30 0%,#16182d 40%,#1f1932 100%)',
        border: '1px solid rgba(123,140,255,.22)', borderRadius: 14,
        boxShadow: '0 12px 40px -16px rgba(91,140,255,.4)',
        position: 'relative', overflow: 'hidden', padding: '16px',
      }}>
        <div style={{ position: 'absolute', top: -40, right: -40, width: 200, height: 200, pointerEvents: 'none', background: 'radial-gradient(circle,rgba(91,140,255,.3),transparent 60%)', filter: 'blur(16px)' }} />
        {/* Equity row */}
        <Lbl>{equityPending ? 'Equity · обновляется' : 'Equity'}</Lbl>
        <div style={{ ...grotesk, fontSize: 30, fontWeight: 700, color: '#fff', letterSpacing: '-0.8px', marginTop: 4, lineHeight: 1.05, display: 'flex', alignItems: 'baseline', gap: 6 }}>
          {equity != null ? fmt$(equity) : '—'}
          <span style={{ fontSize: 12, color: T.dim, fontFamily: 'Inter,sans-serif', fontWeight: 500 }}>USDT</span>
        </div>
        {!equityPending && <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
          {equityChange != null
            ? <Delta val={equityChange.usd} pct={equityChange.pct} size="md" />
            : <Delta val={stats.total_pnl} size="md" />
          }
          <span style={{ fontSize: 11, color: T.dim }}>за {pLabel}</span>
        </div>}
        {/* Key P&L rows */}
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 5, paddingBottom: 12, borderBottom: `1px solid rgba(255,255,255,.06)` }}>
          <SmRow label="Реализованный P&L" value={fmt$(stats.total_pnl)} c={stats.total_pnl >= 0 ? T.green : T.red} />
        </div>
      </div>
    )
  }

  return (
    <div style={{
      flex: 1,
      background: 'linear-gradient(135deg,#131a30 0%,#16182d 40%,#1f1932 100%)',
      border: '1px solid rgba(123,140,255,.22)', borderRadius: 18,
      boxShadow: '0 28px 70px -32px rgba(91,140,255,.4)',
      position: 'relative', overflow: 'hidden',
      display: 'grid', gridTemplateColumns: 'minmax(0,0.8fr) minmax(0,2.6fr) minmax(0,0.8fr)',
      gridTemplateRows: '1fr', minHeight: 275,
    }}>
      <div style={{ position: 'absolute', top: -60, right: 120, width: 340, height: 340, pointerEvents: 'none', background: 'radial-gradient(circle,rgba(91,140,255,.35),transparent 60%)', filter: 'blur(20px)' }} />
      <div style={{ position: 'absolute', bottom: -90, left: -80, width: 280, height: 280, pointerEvents: 'none', background: 'radial-gradient(circle,rgba(193,77,255,.22),transparent 60%)', filter: 'blur(24px)' }} />

      {/* LEFT */}
      <div style={{ padding: '22px 24px', position: 'relative', borderRight: '1px solid rgba(255,255,255,.05)' }}>
        <Lbl>{equityPending ? 'Equity · обновляется' : 'Equity'}</Lbl>
        <div style={{ ...grotesk, fontSize: 36, fontWeight: 700, color: '#fff', letterSpacing: '-1px', marginTop: 4, lineHeight: 1.05, display: 'flex', alignItems: 'baseline', gap: 8 }}>
          {equity != null ? fmt$(equity) : '—'}
          <span style={{ fontSize: 13, color: T.dim, fontFamily: 'Inter,sans-serif', fontWeight: 500 }}>USDT</span>
        </div>
        {!equityPending && <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
          {equityChange != null
            ? <Delta val={equityChange.usd} pct={equityChange.pct} size="lg" />
            : <Delta val={stats.total_pnl} size="lg" />
          }
          <span style={{ fontSize: 11, color: T.dim }}>за {pLabel}</span>
        </div>}
        <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <SmRow label="Реализованный P&L" value={fmt$(stats.total_pnl)} c={stats.total_pnl >= 0 ? T.green : T.red} />
          <SmRow label="Лучшая сделка" value={fmt$(stats.best_trade)} c={T.green} />
          <SmRow label="Худшая сделка" value={fmt$(stats.worst_trade)} c={T.red} />
        </div>
      </div>

      {/* CENTER */}
      <div style={{ padding: '22px 4px 12px 12px', position: 'relative', display: 'flex', flexDirection: 'column' }}>
        {(() => {
          const equitySeries = data.equity_series ?? []
          return (<>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '0 16px 8px', flexShrink: 0 }}>
              <Lbl>{equitySeries.length > 0 ? 'Кривая депозита' : 'Кривая P&L'}</Lbl>
              {equitySeries.length > 0
                ? <ChartLegend />
                : daily_pnl.length > 0 && (
                  <span style={{ ...mono, fontSize: 11, color: T.dim }}>
                    {periodFullLabel(daily_pnl[0].day, data.granularity)} — {periodFullLabel(daily_pnl[daily_pnl.length - 1].day, data.granularity)}
                  </span>
                )
              }
            </div>
            {equitySeries.length > 0
              ? <DepositChart dailyPnL={daily_pnl} equitySeries={equitySeries} granularity={data.granularity} />
              : cumSeries.length >= 2
                ? <AreaChart data={cumSeries} width={540} height={170} color="#b8c8ff" fullHeight />
                : <NoData height={140} />
            }
          </>)
        })()}
      </div>

      {/* RIGHT */}
      <div style={{ padding: '22px 24px', borderLeft: '1px solid rgba(255,255,255,.05)', position: 'relative' }}>
        <Lbl>Статистика</Lbl>
        <div style={{ marginTop: 10, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <StatBox label="Win Rate" value={`${stats.win_rate.toFixed(1)}%`}
            good={stats.win_rate >= 60} warn={stats.win_rate >= 45 && stats.win_rate < 60}
            bad={stats.win_rate < 45 && stats.total > 0} />
          <StatBox label="Profit Factor" value={stats.profit_factor >= 999 ? '∞' : stats.profit_factor.toFixed(2)}
            good={stats.profit_factor >= 1.5} warn={stats.profit_factor >= 1 && stats.profit_factor < 1.5}
            bad={stats.profit_factor < 1 && stats.total > 0} />
          <StatBox label="Сделок" value={String(stats.total)} />
          <StatBox label="Побед" value={`${stats.wins} / ${stats.losses}`} />
          <StatBox label="Ср. P&L" value={fmt$(stats.avg_pnl)} good={stats.avg_pnl > 0} bad={stats.avg_pnl < 0} />
          <StatBox label="R:R" value={rr != null ? rr.toFixed(2) : '—'} good={rr != null && rr >= 1.5} warn={rr != null && rr >= 1 && rr < 1.5} bad={rr != null && rr < 1} />
        </div>
      </div>
    </div>
  )
}

// ─── Daily / Hourly Stats Strip ───────────────────────────────────────────────
function DailyStatsStrip({ data, isMobile = false }: { data: DashboardData; isMobile?: boolean }) {
  const { daily_pnl } = data
  const granularity = data.granularity
  const unit = granularity === 'hour' ? 'ч.' : 'дн.'

  const s = useMemo(() => {
    if (daily_pnl.length === 0) return null
    const best  = daily_pnl.reduce((a, b) => b.pnl > a.pnl ? b : a)
    const worst = daily_pnl.reduce((a, b) => b.pnl < a.pnl ? b : a)
    const avg   = daily_pnl.reduce((sum, d) => sum + d.pnl, 0) / daily_pnl.length
    const posCount = daily_pnl.filter(d => d.pnl > 0).length
    const posPct   = (posCount / daily_pnl.length) * 100
    // Current streak (backwards from last bucket)
    let streak = 0, streakUp: boolean | null = null
    for (let i = daily_pnl.length - 1; i >= 0; i--) {
      const up = daily_pnl[i].pnl >= 0
      if (streakUp === null) { streakUp = up; streak = 1 }
      else if (up === streakUp) streak++
      else break
    }
    // Max consecutive green buckets
    let maxWin = 0, cur = 0
    for (const d of daily_pnl) {
      if (d.pnl >= 0) { cur++; if (cur > maxWin) maxWin = cur } else cur = 0
    }
    return { best, worst, avg, posCount, posPct, streak, streakUp, maxWin }
  }, [daily_pnl])

  const items = !s ? [] : [
    {
      label: granularity === 'hour' ? 'Лучший час' : 'Лучший день',
      value: fmt$(s.best.pnl),
      accent: T.green,
      sub: periodShortLabel(s.best.day, granularity),
    },
    {
      label: granularity === 'hour' ? 'Худший час' : 'Худший день',
      value: fmt$(s.worst.pnl),
      accent: T.red,
      sub: periodShortLabel(s.worst.day, granularity),
    },
    {
      label: granularity === 'hour' ? 'Ср. P&L в час' : 'Ср. P&L в день',
      value: fmt$(s.avg),
      accent: s.avg >= 0 ? T.green : T.red,
      sub: `за ${daily_pnl.length} ${unit}`,
    },
    {
      label: granularity === 'hour' ? 'Зелёных часов' : 'Зелёных дней',
      value: `${s.posPct.toFixed(0)}%`,
      accent: s.posPct >= 60 ? T.green : s.posPct >= 45 ? T.orange : T.red,
      sub: `${s.posCount} из ${daily_pnl.length}`,
    },
    {
      label: 'Текущий стрик',
      value: s.streak > 0 && s.streakUp !== null ? `${s.streakUp ? '+' : '−'}${s.streak} ${unit}` : '—',
      accent: s.streakUp === true ? T.green : s.streakUp === false ? T.red : T.dim,
      sub: s.streakUp === true ? 'подряд зелёных' : 'подряд красных',
    },
    {
      label: 'Макс. стрик',
      value: s.maxWin > 0 ? `${s.maxWin} ${unit}` : '—',
      accent: T.blue,
      sub: 'лучшая серия побед',
    },
  ]

  const cols = isMobile ? 'repeat(2,1fr)' : 'repeat(6,1fr)'
  const valSize = isMobile ? 18 : 22
  return (
    <div style={{ display: 'grid', gridTemplateColumns: cols, gap: isMobile ? 8 : 12 }}>
      {daily_pnl.length === 0
        ? Array.from({ length: isMobile ? 4 : 6 }).map((_, i) => (
          <Card key={i} pad={isMobile ? '10px 12px' : '14px 16px'}>
            <Lbl>—</Lbl>
            <div style={{ ...grotesk, fontSize: valSize, fontWeight: 700, color: T.dim, marginTop: 8 }}>—</div>
          </Card>
        ))
        : (isMobile ? items.slice(0, 4) : items).map((it, i) => (
          <Card key={i} pad={isMobile ? '10px 12px' : '14px 16px'}>
            <Lbl>{it.label}</Lbl>
            <div style={{ ...grotesk, fontSize: valSize, fontWeight: 700, color: it.accent, letterSpacing: '-0.4px', marginTop: 6, lineHeight: 1.1 }}>
              {it.value}
            </div>
            <div style={{ marginTop: 4, fontSize: 10, color: T.dim }}>{it.sub}</div>
          </Card>
        ))
      }
    </div>
  )
}

// ─── Cumulative PnL big chart ─────────────────────────────────────────────────
function PnLCurveCard({ data, period }: { data: DashboardData; period: Period }) {
  const { daily_pnl } = data
  const pLabel = PERIODS.find(p => p.id === period)?.label ?? period
  const cumSeries = useMemo(() => { let acc = 0; return daily_pnl.map(d => { acc += d.pnl; return acc }) }, [daily_pnl])

  const xLabels = useMemo(() => {
    if (daily_pnl.length === 0) return []
    const n = daily_pnl.length
    const idxs = [0, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n - 1]
    return [...new Set(idxs)].map(i => periodShortLabel(daily_pnl[i]?.day ?? '', data.granularity))
  }, [daily_pnl, data.granularity])

  const W = 1400, H = 260
  const pad = { t: 18, r: 18, b: 30, l: 64 }
  const cw = W - pad.l - pad.r, ch = H - pad.t - pad.b
  const id = useMemo(() => 'eq' + Math.random().toString(36).slice(2, 7), [])

  const allMin = Math.min(...cumSeries, 0), allMax = Math.max(...cumSeries, 0)
  const vRange = Math.max(allMax - allMin, 0.01)
  const min = allMin - vRange * 0.06, max = allMax + vRange * 0.06
  const range = max - min

  const toPts = (arr: number[]): [number, number][] => {
    const step = arr.length > 1 ? cw / (arr.length - 1) : 0
    return arr.map((v, i) => [pad.l + i * step, pad.t + ch - ((v - min) / range) * ch])
  }
  const ePts = toPts(cumSeries)
  const ePath = ePts.length > 1 ? smoothPath(ePts) : ''
  const eLast = ePts[ePts.length - 1]
  const yTicks = 4

  return (
    <Card pad="18px 20px 14px">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <h2 style={{ margin: 0, ...grotesk, fontSize: 14, fontWeight: 700, color: T.text, letterSpacing: '-0.2px' }}>Кривая P&L</h2>
        <Pill c={T.blue} bg="rgba(91,140,255,.10)" bd="rgba(91,140,255,.25)">
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: T.blue, display: 'inline-block' }} />{' '}
          кумулятивный P&L
        </Pill>
        <div style={{ flex: 1 }} />
        <span style={{ ...mono, fontSize: 11, color: T.dim }}>
          за {pLabel}{daily_pnl.length > 0 ? ` · ${daily_pnl.length} ${data.granularity === 'hour' ? 'ч.' : 'дн.'} данных` : ''}
        </span>
      </div>
      {cumSeries.length >= 2 ? (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={280} preserveAspectRatio="none" style={{ display: 'block' }}>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={T.blue} stopOpacity=".28" />
              <stop offset="100%" stopColor={T.blue} stopOpacity="0" />
            </linearGradient>
            <clipPath id={id + 'c'}>
              <rect x="0" y="0" width={0} height={H}>
                <animate attributeName="width" from={0} to={W} dur="1.3s"
                  calcMode="spline" keySplines="0.25 0.46 0.45 0.94" fill="freeze" />
              </rect>
            </clipPath>
          </defs>
          {Array.from({ length: yTicks + 1 }).map((_, i) => {
            const v = min + (range * i) / yTicks
            const y = pad.t + ch - ((v - min) / range) * ch
            return (
              <g key={i}>
                <line x1={pad.l} x2={pad.l + cw} y1={y} y2={y} stroke={T.border} strokeDasharray="2 4" />
                <text x={pad.l - 10} y={y + 4} fill={T.faint} fontSize="11" fontFamily="'JetBrains Mono',monospace" textAnchor="end">
                  {v >= 0 ? '+' : ''}{Math.round(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}$
                </text>
              </g>
            )
          })}
          {xLabels.map((l, i) => (
            <text key={i} x={pad.l + (cw * i) / Math.max(xLabels.length - 1, 1)} y={pad.t + ch + 20}
              fill={T.faint} fontSize="11" fontFamily="'Inter',sans-serif" textAnchor="middle">{l}</text>
          ))}
          <g clipPath={`url(#${id + 'c'})`}>
            {allMin < 0 && allMax > 0 && (
              <line x1={pad.l} x2={pad.l + cw}
                y1={pad.t + ch - ((0 - min) / range) * ch}
                y2={pad.t + ch - ((0 - min) / range) * ch}
                stroke="rgba(255,255,255,.12)" strokeDasharray="4 4" />
            )}
            <path d={`${ePath} L${pad.l + cw},${pad.t + ch} L${pad.l},${pad.t + ch} Z`} fill={`url(#${id})`} />
            <path d={ePath} fill="none" stroke={T.blue} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
          </g>
          {eLast && (
            <>
              <circle cx={eLast[0]} cy={eLast[1]} r="7" fill={T.blue} opacity="0">
                <animate attributeName="opacity" from="0" to=".22" begin="1.1s" dur="0.3s" fill="freeze" />
              </circle>
              <circle cx={eLast[0]} cy={eLast[1]} r="4" fill={T.blue} opacity="0">
                <animate attributeName="opacity" from="0" to="1" begin="1.1s" dur="0.3s" fill="freeze" />
              </circle>
              <circle cx={eLast[0]} cy={eLast[1]} r="2" fill="#fff" opacity="0">
                <animate attributeName="opacity" from="0" to="1" begin="1.1s" dur="0.3s" fill="freeze" />
              </circle>
            </>
          )}
        </svg>
      ) : (
        <NoData height={280} text={data.stats.total === 0 ? 'Нет закрытых сделок за период' : 'Недостаточно данных'} />
      )}
    </Card>
  )
}

// ─── Daily / Hourly PnL card ──────────────────────────────────────────────────
function DailyBarsCard({ data }: { data: DashboardData }) {
  const { daily_pnl } = data
  const granularity = data.granularity
  const greenCnt = daily_pnl.filter(d => d.pnl >= 0).length
  const redCnt   = daily_pnl.filter(d => d.pnl < 0).length
  const xLabels  = useMemo(() => {
    if (daily_pnl.length === 0) return []
    const n = daily_pnl.length
    return [0, Math.floor(n * 0.33), Math.floor(n * 0.66), n - 1]
      .map(i => periodShortLabel(daily_pnl[i]?.day ?? '', granularity))
  }, [daily_pnl, granularity])
  return (
    <Card pad="16px 18px">
      <SHead
        title={granularity === 'hour' ? 'P&L по часам' : 'P&L по дням'}
        sub="по периоду"
        right={<div style={{ display: 'flex', gap: 6 }}>
          <Pill c={T.green} bg={T.greenSoft} bd={T.greenBd}>● {greenCnt}</Pill>
          <Pill c={T.red}   bg={T.redSoft}   bd={T.redBd}>● {redCnt}</Pill>
        </div>}
      />
      <DailyBarsChart items={daily_pnl} xLabels={xLabels} />
    </Card>
  )
}

// ─── Deposit card ─────────────────────────────────────────────────────────────
// Per-UTC-day deposit history of the selected account. Each day shows its real result
// (equity change without deposits/withdrawals) and exactly what it is made of; deposits and
// withdrawals are listed separately as funds movement. Single-account only.
type DepPartKey = 'realized_usd' | 'fees_usd' | 'funding_usd' | 'positions_usd'
const DEP_PARTS: { key: DepPartKey; label: string; hint: string; color: string }[] = [
  { key: 'realized_usd', label: 'Закрытые сделки', hint: 'Валовый PnL сделок, закрытых в эти сутки', color: '#5b8cff' },
  { key: 'fees_usd', label: 'Комиссии', hint: 'Торговые комиссии по закрытым сделкам', color: '#f7a600' },
  { key: 'funding_usd', label: 'Фандинг', hint: 'Выплаты и получения фандинга по закрытым сделкам', color: '#a78bfa' },
  { key: 'positions_usd', label: 'Открытые позиции', hint: 'Изменение плавающего PnL позиций, которые ещё в работе (и мелкие корректировки биржи)', color: '#5ad1e6' },
]

const sgn = (v: number) => (v >= 0 ? '+' : '') + fmt$(v)

type DepParts = Record<DepPartKey, number> & { deposits_usd: number; withdrawals_usd: number }

// Segment bar: each component's share of the total movement (by magnitude).
function PartsBar({ parts }: { parts: Record<DepPartKey, number> }) {
  const items = DEP_PARTS.map(p => ({ ...p, v: parts[p.key] })).filter(p => Math.abs(p.v) >= 0.005)
  const total = items.reduce((s, p) => s + Math.abs(p.v), 0)
  if (total === 0) return <div style={{ height: 6, borderRadius: 3, background: 'rgba(255,255,255,.05)' }} />
  return (
    <div style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', gap: 2, background: 'rgba(255,255,255,.04)' }}>
      {items.map(p => (
        <div key={p.key} title={`${p.label}: ${sgn(p.v)}`} style={{ flex: Math.abs(p.v) / total, minWidth: 3, background: p.color, opacity: p.v < 0 ? 0.55 : 1 }} />
      ))}
    </div>
  )
}

function PartsGrid({ parts, trades, compact = false, includeFlows = false }: { parts: DepParts; trades?: number; compact?: boolean; includeFlows?: boolean }) {
  const flows = [
    { label: 'Ввод', v: parts.deposits_usd },
    { label: 'Вывод', v: -parts.withdrawals_usd },
  ].filter(f => Math.abs(f.v) >= 0.005)
  const items = [
    ...DEP_PARTS.map(p => ({ key: p.key, label: p.label, value: parts[p.key], color: p.color, hint: p.hint, trades: p.key === 'realized_usd' ? trades : undefined })),
    ...(includeFlows ? [
      { key: 'deposit-flow', label: 'Ввод', value: parts.deposits_usd, color: T.green, hint: 'Внесено за период', trades: undefined },
      { key: 'withdraw-flow', label: 'Вывод', value: -parts.withdrawals_usd, color: T.red, hint: 'Выведено за период', trades: undefined },
    ] : []),
  ]
  return (
    <div style={{ marginTop: 9 }}>
      <div style={{ display: 'grid', gridTemplateColumns: compact && includeFlows ? 'repeat(6, minmax(0, 1fr))' : 'repeat(2, minmax(0, 1fr))', gap: compact && includeFlows ? '5px 10px' : '5px 16px' }}>
        {items.map(p => {
          const v = p.value
          const zero = Math.abs(v) < 0.005
          return (
            <div key={p.key} title={p.hint} style={{ display: 'flex', alignItems: 'center', gap: compact ? 5 : 7, minWidth: 0 }}>
              <span style={{ width: 7, height: 7, borderRadius: 2, background: p.color, flexShrink: 0, opacity: zero ? 0.3 : 1 }} />
              <span style={{ fontSize: compact ? 12 : 11, color: T.dim, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {p.label}{p.key === 'realized_usd' && p.trades ? ` · ${p.trades}` : ''}
              </span>
              {!compact && <span style={{ flex: 1 }} />}
              <span style={{ ...mono, fontSize: compact ? 13 : 12, fontWeight: 600, color: zero ? T.faint : v > 0 ? T.green : T.red }}>{zero ? '—' : sgn(v)}</span>
            </div>
          )
        })}
      </div>
      {!includeFlows && flows.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 8, paddingTop: 7, borderTop: `1px dashed ${T.border}` }}>
          <span style={{ fontSize: 10, color: T.faint, textTransform: 'uppercase', letterSpacing: '1px', fontWeight: 600 }}>Движение средств</span>
          <span style={{ flex: 1 }} />
          {flows.map(f => (
            <span key={f.label} style={{ fontSize: 11, color: T.dim }}>
              {f.label} <span style={{ ...mono, fontWeight: 600, color: f.v > 0 ? T.green : T.red }}>{sgn(f.v)}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

const GROUP_TABS: { id: DepositGroup; label: string }[] = [
  { id: 'day', label: 'День' },
  { id: 'week', label: 'Неделя' },
  { id: 'month', label: 'Месяц' },
  { id: 'year', label: 'Год' },
]

// Dirty-deposit companion: clean balance + drawdown (floating loss of open positions).
function DrawdownStrip({ dd }: { dd: Drawdown | null }) {
  if (!dd) return null
  const inDd = dd.unrealized < -0.005
  const cell = (label: string, value: string, sub: string | null, color: string, hint: string) => (
    <div title={hint} style={{ flex: 1, minWidth: 0, padding: '7px 10px', background: 'rgba(255,255,255,.03)', border: `1px solid ${T.border}`, borderRadius: 8 }}>
      <div style={{ fontSize: 10, color: T.faint, textTransform: 'uppercase', letterSpacing: '.8px', fontWeight: 600, whiteSpace: 'nowrap' }}>{label}</div>
      <div style={{ ...mono, fontSize: 13, fontWeight: 700, color, marginTop: 3, whiteSpace: 'nowrap' }}>
        {value}{sub && <span style={{ fontSize: 11, fontWeight: 600, marginLeft: 6 }}>{sub}</span>}
      </div>
    </div>
  )
  return (
    <div data-testid="deposit-drawdown" style={{ display: 'flex', gap: 6, marginTop: 9 }}>
      {dd.clean != null && cell('Депозит', fmt$(dd.clean), null, T.body, 'Депозит без учёта плавающего PnL открытых позиций')}
      {cell(
        inDd ? 'Просадка на закрытие' : 'Плавающий PnL',
        inDd ? sgn(dd.unrealized) : dd.unrealized > 0.005 ? sgn(dd.unrealized) : 'нет',
        dd.unrealizedPct != null && Math.abs(dd.unrealized) > 0.005 ? fmtPct(dd.unrealizedPct) : null,
        inDd ? T.red : dd.unrealized > 0.005 ? T.green : T.dim,
        'Плавающий результат открытых позиций на последнем срезе; процент — от депозита',
      )}
      {dd.worstUsd != null && cell(
        'Макс. просадка',
        dd.worstUsd < -0.005 ? sgn(dd.worstUsd) : 'нет',
        dd.worstUsd < -0.005 && dd.worstPct != null ? fmtPct(dd.worstPct) : null,
        dd.worstUsd < -0.005 ? T.red : T.dim,
        'Худший плавающий результат за срез по 30-минутным замерам; процент — от депозита в тот момент',
      )}
    </div>
  )
}

function tradeCountWord(count: number): string {
  const lastTwo = count % 100
  const last = count % 10
  if (last === 1 && lastTwo !== 11) return 'сделка'
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return 'сделки'
  return 'сделок'
}
function DepositSliceCard({ s, modalView = false, dashboardView = false }: { s: DepositSlice; modalView?: boolean; dashboardView?: boolean }) {
  const pos = s.result_usd >= 0
  if (dashboardView) {
    return (
      <div data-testid="deposit-day" title={s.label + ' · ' + s.trades + ' ' + tradeCountWord(s.trades)}
        style={{ ...mono, display: 'grid', gridTemplateColumns: '1fr auto minmax(8ch,auto) minmax(6ch,auto)', alignItems: 'center', gap: 8, flexShrink: 0, minHeight: 38, lineHeight: '18px', padding: '0 8px', borderBottom: '1px solid ' + T.border, whiteSpace: 'nowrap', textAlign: 'right', fontSize: 11, color: T.dim }}>
        <div style={{ ...grotesk, textAlign: 'left', whiteSpace: 'normal', lineHeight: '17px' }}>
          <time dateTime={s.day} style={{ fontSize: 13, fontWeight: 700, color: T.text }}>{s.label}{s.sublabel && ' ' + s.sublabel}</time>{' '}
          <span style={{ fontSize: 11, color: T.dim, whiteSpace: 'nowrap' }}>({s.trades} {tradeCountWord(s.trades)})</span>
        </div>
        <strong style={{ fontSize: 13, color: T.text }}>{fmt$(s.equity_close)}</strong>
        <span style={{ fontSize: 12, fontWeight: 600, color: pos ? T.green : T.red }}>({sgn(s.result_usd)})</span>
        <span style={{ color: pos ? T.green : T.red }}>{fmtPct(s.result_pct)}</span>
      </div>
    )
  }
  if (modalView) {
    const flow = s.deposits_usd - s.withdrawals_usd
    const metric = (label: string, value: number) => (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '5px 8px', border: `1px solid ${T.border}`, borderRadius: 7, background: 'rgba(255,255,255,.025)', whiteSpace: 'nowrap' }}>
        <span style={{ fontSize: 11, color: T.dim }}>{label}</span>
        <b style={{ ...mono, fontSize: 11, fontWeight: 600, color: Math.abs(value) < 0.005 ? T.faint : value > 0 ? T.green : T.red }}>{Math.abs(value) < 0.005 ? '—' : sgn(value)}</b>
      </span>
    )
    return (
      <div data-testid="deposit-day" style={{ display: 'grid', gridTemplateColumns: 'minmax(140px,.9fr) minmax(460px,3.2fr) minmax(220px,1.4fr)', alignItems: 'center', gap: 14, minHeight: 58, padding: '8px 12px', borderBottom: `1px solid ${T.border}`, minWidth: 900 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ ...grotesk, fontSize: 13, fontWeight: 700, color: T.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {s.label}{s.sublabel && <span style={{ ...mono, fontSize: 10, color: T.faint, marginLeft: 6 }}>{s.sublabel}</span>}
            {s.live && <span style={{ marginLeft: 7, fontSize: 10, color: T.blue, textTransform: 'uppercase' }}>идёт</span>}
            {s.estimated && <span style={{ marginLeft: 6, fontSize: 10, color: T.faint }}>расчётно</span>}
          </div>
          <div style={{ fontSize: 11, color: T.dim, marginTop: 4 }}>{s.trades} {tradeCountWord(s.trades)}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }}>
          {metric('Комиссии', s.fees_usd)}
          {metric('Фандинг', s.funding_usd)}
          {metric('Позиции', s.positions_usd)}
          {Math.abs(flow) >= 0.005 && metric('Движение', flow)}
        </div>
        <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
          <div style={{ ...mono, fontSize: 13, fontWeight: 700, color: T.text }}>Депозит {fmt$(s.equity_close)} <span style={{ color: pos ? T.green : T.red }}>({sgn(s.result_usd)})</span></div>
          <div style={{ ...mono, fontSize: 11, fontWeight: 500, color: pos ? T.green : T.red, marginTop: 3 }}>{fmtPct(s.result_pct)}</div>
        </div>
      </div>
    )
  }
  return (
    <div data-testid="deposit-day" style={{ padding: '12px 14px', background: 'rgba(255,255,255,.03)', border: `1px solid ${T.border}`, borderRadius: 11 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ ...grotesk, fontSize: 14, fontWeight: 700, color: T.text, whiteSpace: 'nowrap' }}>
            {s.label}
            {s.live && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, color: T.blue, textTransform: 'uppercase', letterSpacing: '1px' }}>идёт</span>}
            {s.estimated && <span title="Баланс восстановлен по сделкам и переводам, не по реальному срезу" style={{ marginLeft: 8, fontSize: 10, color: T.faint }}>расчётно</span>}
          </div>
          <div style={{ ...mono, fontSize: 11, color: T.dim, marginTop: 3 }}>
            {s.sublabel && <span style={{ color: T.faint }}>{s.sublabel} · </span>}
            {fmt$(s.equity_open)} → {fmt$(s.equity_close)}
          </div>
        </div>
        <div style={{ flex: 1 }} />
        <div style={{ textAlign: 'right' }}>
          <div style={{ ...mono, fontSize: 16, fontWeight: 700, color: pos ? T.green : T.red }}>{sgn(s.result_usd)}</div>
          <div title="Доходность от капитала в работе (депозит на начало + внесённое)" style={{ ...mono, fontSize: 11, color: pos ? T.green : T.red, marginTop: 2 }}>{fmtPct(s.result_pct)}</div>
        </div>
      </div>
      <DrawdownStrip dd={s.drawdown} />
      <div style={{ marginTop: 9 }}><PartsBar parts={s} /></div>
      <PartsGrid parts={s} trades={s.trades} />
    </div>
  )
}

function depositSession() {
  try {
    const token = localStorage.getItem('token') ?? sessionStorage.getItem('token')
    if (!token) return ''
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const { sub, iat, exp } = JSON.parse(atob(payload))
    return sub && iat && exp * 1000 > Date.now() ? sub + ':' + iat : ''
  } catch { return '' }
}

function readDepositCache(key: string): DepositDay[] | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null')
    const age = Date.now() - saved?.time
    if (!(age >= 0 && age < 300000) || Math.floor(saved.time / 86400000) !== Math.floor(Date.now() / 86400000) || !Array.isArray(saved.days) || !saved.days.length) return null
    if (!saved.days.every((d: DepositDay) => d && typeof d.day === 'string' &&
      [d.equity_close, d.equity_open, d.result_usd, d.trades, d.deposits_usd, d.withdrawals_usd,
        d.fees_usd, d.funding_usd, d.positions_usd].every(Number.isFinite))) return null
    return saved.days
  } catch { return null }
}

function useDepositHistory(accountId: string, paper: boolean, period: Period, enabled: boolean,
  load: (p: Period) => Promise<DepositDay[]>) {
  const session = depositSession()
  const key = ['sis.deposit.v1', session, paper ? 'paper' : 'live', accountId, period].join(':')
  const active = enabled && !!accountId
  const cached = useMemo(() => active && session ? readDepositCache(key) : null, [active, session, key])
  const [response, setResponse] = useState<{ key: string; days: DepositDay[]; failed: boolean } | null>(null)
  useEffect(() => {
    setResponse(null)
    if (!active) return
    let alive = true
    load(period).then(days => {
      if (!alive || session !== depositSession()) return
      setResponse({ key, days, failed: false })
      if (session) {
        try {
          sessionStorage.setItem(key, JSON.stringify({ time: Date.now(), days }))
        } catch { /* Storage may be disabled or full. */ }
      }
    }).catch(() => {
      if (alive) setResponse({ key, days: [], failed: true })
    })
    return () => { alive = false }
  }, [key, session, active, period, load])
  const current = response?.key === key ? response : null
  return { days: current?.days ?? cached, failed: !!current?.failed, refreshing: !current && !!cached }
}

function DepositCard({ period, accountId, paper }: { period: Period; accountId: string; paper: boolean }) {
  const [expanded, setExpanded] = useState(false)
  // The expanded view has its own time filter: how results are sliced (day/week/month) over the
  // account's whole recorded history, independent of the dashboard's period tabs.
  const [group, setGroup] = useState<DepositGroup>('day')
  const loadDays = useCallback((requestedPeriod: Period) => paper
    ? getPaperDeposit(accountId, requestedPeriod)
    : getDashboardDeposit(requestedPeriod, accountId), [accountId, paper])

  const mini = useDepositHistory(accountId, paper, period, true, loadDays)
  const full = useDepositHistory(accountId, paper, 'all', expanded && period !== 'all', loadDays)
  const history = period === 'all' ? mini : full

  useEffect(() => {
    if (!expanded) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setExpanded(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded])

  const renderBody = ({ days: src, failed }: typeof mini, mode: DepositGroup, modalLayout = false) => {
    if (!accountId) return <NoData height={200} />
    if (src === null) return <div style={{ color: T.dim, fontSize: 12 }}>Загрузка…</div>
    if (src.length === 0) {
      return (
        <div style={{ color: T.dim, fontSize: 12 }}>
          {failed ? 'Не удалось загрузить историю депозита' : 'Данные накапливаются — первый срез появится в течение 30 минут'}
        </div>
      )
    }
    const slices = groupDepositDays(src, mode).reverse()
    return (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', ...(modalLayout ? { border: `1px solid ${T.border}`, borderRadius: 10, overflow: 'auto' } : {}) }}>

          {slices.map(s => <DepositSliceCard key={s.day} s={s} modalView={modalLayout} dashboardView={!modalLayout} />)}
        </div>
      </div>
    )
  }

  const head = (inModal: boolean) => (
    <SHead title="Депозит" sub={(inModal ? history : mini).refreshing ? "Обновляется… · UTC" : "без плавающего PnL · UTC"}
      right={
        <button
          title={inModal ? 'Закрыть' : 'Развернуть'}
          aria-label={inModal ? 'Закрыть' : 'Развернуть'}
          onClick={() => setExpanded(!inModal)}
          style={{ width: 24, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'transparent', border: `1px solid ${T.border}`, borderRadius: 7, color: T.dim, cursor: 'pointer', padding: 0 }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            {inModal ? <path d="M6 6l12 12M18 6L6 18" /> : <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />}
          </svg>
        </button>
      }
    />
  )

  return (
    <>
      <Card pad="16px 18px" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {head(false)}
        {renderBody(mini, 'day')}
      </Card>
      {expanded && (
        <div
          data-testid="deposit-modal"
          onClick={() => setExpanded(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(8,10,16,.65)', backdropFilter: 'blur(6px)', padding: 8 }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{ width: '100%', maxWidth: 1160, height: '85vh', display: 'flex', flexDirection: 'column', background: T.panel, border: `1px solid ${T.borderHi}`, borderRadius: 16, boxShadow: '0 40px 80px -20px rgba(0,0,0,.7)', padding: '16px 18px', overflow: 'hidden' }}
          >
            {head(true)}
            <div role="tablist" aria-label="Срез по времени" style={{ display: 'inline-flex', alignSelf: 'flex-start', gap: 2, padding: 3, marginBottom: 12, background: 'rgba(255,255,255,.04)', border: `1px solid ${T.border}`, borderRadius: 9 }}>
              {GROUP_TABS.map(t => (
                <button
                  key={t.id}
                  role="tab"
                  aria-selected={group === t.id}
                  onClick={() => setGroup(t.id)}
                  style={{ padding: '5px 14px', border: 'none', borderRadius: 7, cursor: 'pointer', fontSize: 12, fontWeight: 600, background: group === t.id ? 'rgba(91,140,255,.22)' : 'transparent', color: group === t.id ? T.text : T.dim }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {renderBody(history, group, true)}
          </div>
        </div>
      )}
    </>
  )
}

// ─── Open Positions card ──────────────────────────────────────────────────────
function OpenPositionsCard({ positions, accountLabel, isMobile = false }: { positions: Position[]; accountLabel: string; isMobile?: boolean }) {
  const totalPnl = positions.reduce((s, p) => s + parseFloat(p.unrealisedPnl), 0)
  const colsFull = 'minmax(0,1fr) 48px 72px 72px 72px 80px'
  const colsMob  = 'minmax(0,1fr) 36px 74px'
  const cols = isMobile ? colsMob : colsFull
  return (
    <Card pad="0" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div style={{ padding: '12px 14px 10px', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, ...grotesk, fontSize: 13, fontWeight: 700, color: T.text }}>Открытые позиции</h2>
        <span style={{ fontSize: 10, color: T.dim }}>{positions.length} · {accountLabel}</span>
        <div style={{ flex: 1 }} />
        {positions.length > 0 && (
          <Pill c={!Number.isFinite(totalPnl) ? T.dim : totalPnl >= 0 ? T.green : T.red}
            bg={!Number.isFinite(totalPnl) ? 'rgba(255,255,255,.04)' : totalPnl >= 0 ? T.greenSoft : T.redSoft}
            bd={!Number.isFinite(totalPnl) ? T.border : totalPnl >= 0 ? T.greenBd : T.redBd}>
            {Number.isFinite(totalPnl) ? `${totalPnl >= 0 ? '+' : ''}${fmt$(totalPnl)}` : '—'}
          </Pill>
        )}
      </div>
      {positions.length === 0 ? (
        <div style={{ borderTop: `1px solid ${T.border}` }}>
          <NoData text="Нет открытых позиций" />
        </div>
      ) : (
        <div style={{ borderTop: `1px solid ${T.border}`, flex: 1, overflowY: 'auto' }}>
          <div style={{
            display: 'grid', gridTemplateColumns: cols,
            padding: '8px 12px', fontSize: 10, color: T.dim,
            textTransform: 'uppercase', letterSpacing: '1.2px', fontWeight: 600,
            borderBottom: `1px solid ${T.border}`,
            position: 'sticky', top: 0, background: T.panel, zIndex: 1,
          }}>
            <div>Символ</div>
            <div></div>
            {!isMobile && <div style={{ textAlign: 'right' }}>Размер</div>}
            {!isMobile && <div style={{ textAlign: 'right' }}>Вход</div>}
            {!isMobile && <div style={{ textAlign: 'right' }}>Mark</div>}
            <div style={{ textAlign: 'right' }}>P&L</div>
          </div>
          {positions.slice(0, 10).map((p, i) => {
            const isLong = p.side === 'Buy'
            const pnl = parseFloat(p.unrealisedPnl)
            const hasPnl = Number.isFinite(pnl)
            return (
              <div key={i} style={{
                display: 'grid', gridTemplateColumns: cols,
                padding: isMobile ? '9px 12px' : '10px 16px', fontSize: 12, alignItems: 'center',
                borderBottom: i === positions.length - 1 ? 'none' : `1px solid ${T.border}`,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                  <span style={{ ...mono, fontWeight: 700, color: T.text, fontSize: isMobile ? 11 : 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {isMobile ? p.symbol.replace('USDT','') : p.symbol}
                  </span>
                  {!isMobile && <span style={{ ...mono, fontSize: 9, color: T.dim, padding: '1px 4px', background: 'rgba(255,255,255,.04)', borderRadius: 3, fontWeight: 600 }}>{p.leverage}x</span>}
                </div>
                <div>
                  <span style={{
                    display: 'inline-flex', padding: '2px 5px', borderRadius: 3, fontSize: 9, fontWeight: 700,
                    background: isLong ? T.greenSoft : T.redSoft,
                    border: `1px solid ${isLong ? T.greenBd : T.redBd}`,
                    color: isLong ? T.green : T.red, textTransform: 'uppercase',
                  }}>{isLong ? 'L' : 'S'}</span>
                </div>
                {!isMobile && <div style={{ ...mono, fontSize: 11, color: T.body, textAlign: 'right' }}>{fmt$(p.sizeUsdt, 0)}</div>}
                {!isMobile && <div style={{ ...mono, fontSize: 11, color: T.body, textAlign: 'right' }}>{fmtPrice(parseFloat(p.entryPrice || '0'))}</div>}
                {!isMobile && <div style={{ ...mono, fontSize: 11, color: T.text, textAlign: 'right', fontWeight: 600 }}>{p.markPrice ? fmtPrice(parseFloat(p.markPrice)) : '—'}</div>}
                <div style={{ textAlign: 'right' }}>
                  <div style={{ ...mono, fontSize: isMobile ? 11 : 12, fontWeight: 700, color: hasPnl ? (pnl >= 0 ? T.green : T.red) : T.dim }}>{hasPnl ? `${pnl >= 0 ? '+' : ''}${fmt$(pnl)}` : '—'}</div>
                  <div style={{ ...mono, fontSize: 10, color: pnl >= 0 ? T.green : T.red, marginTop: 1 }}>
                    {p.unrealisedPnlPct ? (parseFloat(p.unrealisedPnlPct) >= 0 ? '+' : '') + parseFloat(p.unrealisedPnlPct).toFixed(2) + '%' : ''}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Card>
  )
}

// ─── Asset Allocation card ────────────────────────────────────────────────────
function AssetAllocationCard({ positions }: { positions: Position[] }) {
  const totalSize = positions.reduce((s, p) => s + (p.sizeUsdt ?? 0), 0)
  const COLORS = ['#f7a600', '#9aa6ff', '#c14dff', '#f0b90b', '#5be0a0', '#5b8cff', '#fca5a5', '#7b8aa6']
  const assetMap: Record<string, number> = {}
  for (const p of positions) {
    const sym = p.symbol.replace('USDT', '').replace('USDC', '')
    assetMap[sym] = (assetMap[sym] ?? 0) + (p.sizeUsdt ?? 0)
  }
  const assets = Object.entries(assetMap)
    .sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([sym, value], i) => ({ sym, value, pct: totalSize > 0 ? (value / totalSize) * 100 : 0, color: COLORS[i % COLORS.length] }))

  return (
    <Card pad="16px 18px">
      <SHead title="Позиции по активам" sub={fmt$(totalSize, 0) + ' в работе'} />
      {assets.length === 0 ? (
        <NoData text="Нет открытых позиций" />
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div style={{ position: 'relative', width: 130, height: 130, flexShrink: 0 }}>
            <DonutChart segs={assets} size={130} thick={15} />
            <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
              <div style={{ fontSize: 9, color: T.dim, textTransform: 'uppercase', letterSpacing: '1px', fontWeight: 600 }}>Всего</div>
              <div style={{ ...grotesk, fontSize: 13, fontWeight: 700, color: T.text, marginTop: 1 }}>{fmt$(totalSize, 0)}</div>
            </div>
          </div>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {assets.map((a, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <div style={{ width: 7, height: 7, borderRadius: 2, background: a.color, flexShrink: 0 }} />
                <div style={{ fontSize: 12, color: T.body, fontWeight: 600, minWidth: 34 }}>{a.sym}</div>
                <div style={{ flex: 1, height: 3, background: 'rgba(255,255,255,.04)', borderRadius: 2, overflow: 'hidden' }}>
                  <div style={{ width: `${Math.min(100, a.pct)}%`, height: '100%', background: a.color, opacity: .7 }} />
                </div>
                <div style={{ ...mono, fontSize: 10, color: T.dim, minWidth: 28, textAlign: 'right' }}>{a.pct.toFixed(0)}%</div>
                <div style={{ ...mono, fontSize: 10, color: T.body, minWidth: 48, textAlign: 'right', fontWeight: 500 }}>{fmt$(a.value, 0)}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  )
}

// ─── Recent Trades card (standalone) ─────────────────────────────────────────
function RecentTradesCard({ data, period, isMobile = false }: { data: DashboardData; period: Period; isMobile?: boolean }) {
  const { recent_trades } = data
  const navigate = useNavigate()
  return (
    <Card pad="0" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div style={{ padding: '12px 14px 10px', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        <h2 style={{ margin: 0, ...grotesk, fontSize: 13, fontWeight: 700, color: T.text }}>Последние сделки</h2>
        <span style={{ fontSize: 10, color: T.dim }}>{recent_trades.length}</span>
        <div style={{ flex: 1 }} />
        <button
          type="button"
          onClick={() => navigate(`/dashboard/trades?period=${period}`)}
          title="Показать все сделки"
          aria-label="Показать все сделки"
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            width: 24, height: 24, padding: 0, borderRadius: 7,
            background: 'rgba(255,255,255,.04)', border: `1px solid ${T.border}`,
            color: T.dim, cursor: 'pointer',
          }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
          </svg>
        </button>
      </div>
      {recent_trades.length === 0 ? (
        <div style={{ borderTop: `1px solid ${T.border}` }}>
          <NoData text="Нет закрытых сделок" />
        </div>
      ) : (
        <div style={{ borderTop: `1px solid ${T.border}`, flex: 1, overflowY: 'auto' }}>
          <TradeRowHeader isMobile={isMobile} />
          {recent_trades.map((t, i) => (
            <TradeRow key={t.id} t={t} isMobile={isMobile} isLast={i === recent_trades.length - 1} />
          ))}
        </div>
      )}
    </Card>
  )
}

// ─── Bots Leaderboard card (standalone) ──────────────────────────────────────
function BotsCard({ data, period }: { data: DashboardData; period: Period }) {
  const { bot_stats } = data
  const pLabel = PERIODS.find(p => p.id === period)?.label ?? period
  return (
    <Card pad="16px 18px">
      <SHead title="Лидерборд ботов" sub={`P&L за ${pLabel}`} />
      {bot_stats.length === 0 ? (
        <NoData text="Нет ботов" />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(220px,1fr))', gap: 8 }}>
          {bot_stats.map((b) => {
            const up = b.pnl >= 0
            const isActive = b.status === 'active' || b.status === 'running'
            const wr = b.trades > 0 ? Math.round(b.wins / b.trades * 100) : 0
            return (
              <div key={b.bot_id} style={{
                display: 'grid', gridTemplateColumns: '22px minmax(0,1fr) 80px', gap: 10, alignItems: 'center',
                padding: '8px 10px', background: 'rgba(255,255,255,.02)',
                border: `1px solid ${T.border}`, borderRadius: 10,
              }}>
                <div style={{
                  width: 22, height: 22, borderRadius: 7,
                  background: isActive ? T.greenSoft : 'rgba(255,255,255,.04)',
                  border: `1px solid ${isActive ? T.greenBd : T.border}`,
                  color: isActive ? T.green : T.dim,
                  display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11,
                }}>
                  {isActive ? '⚡' : '⏸'}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13, color: T.text, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{b.name}</div>
                  <div style={{ fontSize: 10, color: T.dim, marginTop: 1 }}>{b.trades} сд · WR {wr}%</div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ ...mono, fontSize: 13, fontWeight: 700, color: up ? T.green : T.red }}>{up ? '+' : ''}{fmt$(b.pnl)}</div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Card>
  )
}

// ─── RiskBanner ───────────────────────────────────────────────────────────────
// Surfaces per-account margin-ratio risk (configurable in AccountsPage's risk-settings
// section) proactively, without requiring the user to open and expand an account card.
function RiskBanner({ accounts }: { accounts: ExchangeAccount[] }) {
  const navigate = useNavigate()

  const paused = accounts.filter(a => a.risk_paused)
  const warning = accounts.filter(a =>
    !a.risk_paused && a.current_mm_rate_pct != null && a.current_mm_rate_pct >= a.margin_warn_pct
  )
  if (paused.length === 0 && warning.length === 0) return null

  const danger = paused.length > 0
  const list = danger ? paused : warning
  const names = list.map(a => a.label).join(', ')

  return (
    <div
      onClick={() => navigate('/accounts')}
      style={{
        marginBottom: 12, padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 10,
        background: danger ? T.redSoft : 'rgba(247,166,0,.10)',
        border: `1px solid ${danger ? T.redBd : 'rgba(247,166,0,.30)'}`,
        borderRadius: 10, color: danger ? T.red : T.orange, fontSize: 13, cursor: 'pointer',
      }}
    >
      <span style={{ fontSize: 15, flexShrink: 0 }}>{danger ? '🔴' : '⚠️'}</span>
      <span style={{ flex: 1 }}>
        {danger
          ? <>Риск-пауза по счёту{list.length > 1 ? 'ам' : 'у'} <b>{names}</b> — новые входы (DCA/уровни) остановлены, margin ratio достиг порога паузы.</>
          : <>Margin ratio по счёту{list.length > 1 ? 'ам' : 'у'} <b>{names}</b> приближается к порогу паузы.</>}
      </span>
      <span style={{ fontSize: 11, fontWeight: 600, flexShrink: 0, textDecoration: 'underline' }}>Открыть аккаунты →</span>
    </div>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────
export function DashboardPage() {
  const { selectedAccountId, selectedPaperId, liveEquity, equityPending, liveEquityChange } = useSelectedAccount()
  return <DashboardContent key={selectedPaperId ? 'paper:' + selectedPaperId : 'live:' + selectedAccountId}
    selectedAccountId={selectedPaperId ? '' : selectedAccountId} selectedPaperId={selectedPaperId} equityPending={equityPending} liveEquity={liveEquity} liveEquityChange={liveEquityChange} />
}

function DashboardContent({ selectedAccountId, selectedPaperId, equityPending, liveEquity, liveEquityChange }: { equityPending: boolean; selectedAccountId: string; selectedPaperId: string; liveEquity: number | null; liveEquityChange: { usd: number; pct: number } | null }) {
  const navigate = useNavigate()
  const isMobile = useIsMobile()
  const [period, setPeriod] = useState<Period>('30d')
  const [animKey, setAnimKey] = useState(0)
  const [data, setData] = useState<DashboardData | null>(null)
  const [paperLabel, setPaperLabel] = useState('')
  const [equity, setEquity] = useState<number | null>(null)
  const displayedEquity = selectedPaperId ? equity : liveEquity
  const equityChange = liveEquityChange
  const [positions, setPositions] = useState<Position[]>([])
  const [accounts, setAccounts] = useState<ExchangeAccount[]>([])
  const [strategies, setStrategies] = useState<Strategy[]>([])

  useEffect(() => {
    if (!selectedAccountId) return
    let cancelled = false
    const refresh = () => listStrategies().then(list => {
      if (!cancelled) setStrategies(Array.isArray(list) ? list : [])
    }).catch(() => {
      if (!cancelled) setStrategies([])
    })
    void refresh()
    const timer = setInterval(refresh, 15_000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [selectedAccountId])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadDash = useCallback(async (p: Period) => {
    try {
      if (selectedPaperId) {
        const paper = await getPaperDashboard(selectedPaperId, p)
        setData(paper.data)
        setEquity(paper.equity)
        setPositions(paper.positions)
        setPaperLabel(paper.label)
        setError(null)
        return
      }
      const d = await getDashboard(p, selectedAccountId || undefined)
      // Guard: if the server returned HTML or an unexpected shape, don't crash
      if (!d || typeof d !== 'object' || !d.stats || !Array.isArray(d.daily_pnl)) {
        setError('Бэкенд вернул неожиданный ответ — убедитесь что api-gateway пересобран')
        return
      }
      setData(d)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Ошибка загрузки')
    }
  }, [selectedAccountId, selectedPaperId])

  const loadAccount = useCallback(async (id: string) => {
    if (!id) return
    try {
      const posRes = await getAccountPositions(id)
      if (posRes.ok && posRes.positions) {
        setPositions(posRes.positions.filter(p => parseFloat(p.size || '0') > 0).map(withComputedFields))
      }
    } catch { /* silent */ }
  }, [])

  useEffect(() => {
    setLoading(true)
    Promise.all([
      loadDash(period),
      selectedPaperId ? Promise.resolve() : listAccounts().then(a => {
        if (a.length === 0) { /* welcome modal disabled — see /quick-start */ }
        setAccounts(a.filter(x => x.is_active))
      }).catch(() => {}),
    ]).finally(() => setLoading(false))
  }, [])

  // loadDash already ran once above on mount — this effect exists for LATER changes
  // (period tab switch, or selectedAccountId resolving asynchronously from Layout's
  // account auto-select shortly after mount, which gives loadDash a new identity).
  // Without the skip-first-run guard this fired loadDash a second time immediately on
  // mount too, and a third time once the account resolved — each successful loadDash
  // used to bump animKey, remounting the whole dashboard (key={animKey} below) and
  // replaying its entrance animation, which is what caused the page to visibly
  // flash/blink several times right after navigating to it.
  const dashEffectMounted = useRef(false)
  useEffect(() => {
    if (!dashEffectMounted.current) { dashEffectMounted.current = true; return }
    loadDash(period)
  }, [period, loadDash])
  useEffect(() => { loadAccount(selectedAccountId) }, [selectedAccountId, loadAccount])

  // Switching accounts (not the initial mount/auto-select, which the effect above and
  // the mount effect already cover) must not leave the PREVIOUS account's data/equity/
  // positions on screen while the new account's fetch is in flight — that's a visible
  // flash of another account's numbers. Re-show the existing loading spinner instead,
  // hiding stale data until the new account's data has actually landed. Runs alongside
  // (not instead of) the two effects above — they already trigger the refetch; this one
  // only manages the loading-state wrapper around it.
  const accountSwitchMounted = useRef(false)
  useEffect(() => {
    if (!accountSwitchMounted.current) { accountSwitchMounted.current = true; return }
    if (!selectedAccountId) return
    let cancelled = false
    setLoading(true)
    Promise.all([loadDash(period), loadAccount(selectedAccountId)]).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only react to account changes; period/loadDash/loadAccount are read fresh, not change triggers here
  }, [selectedAccountId])

  const handleRefresh = async () => {
    setRefreshing(true)
    await Promise.all([loadDash(period), loadAccount(selectedAccountId)])
    // Only the explicit refresh button replays the entrance animation now — automatic
    // loads (mount, period switch, account resolving) update data in place instead, so
    // they no longer remount/flash the whole dashboard (key={animKey} below).
    setAnimKey(k => k + 1)
    setRefreshing(false)
  }

  const [clearingStats, setClearingStats] = useState(false)
  const handleClearStats = async () => {
    if (!selectedAccountId) return
    if (!window.confirm('Скрыть всю статистику ДО текущего момента для этого аккаунта? Сами сделки в истории не удаляются — только перестают учитываться в дашборде.')) return
    setClearingStats(true)
    try {
      await clearAccountStats(selectedAccountId)
      const accs = await listAccounts()
      setAccounts(accs.filter(x => x.is_active))
      await loadDash(period)
    } catch {
      setError('Не удалось очистить статистику')
    } finally {
      setClearingStats(false)
    }
  }

  const selectedAcc = accounts.find(a => a.id === selectedAccountId)
  const accLabel = paperLabel || selectedAcc?.label || 'Аккаунт не выбран'

  return (
    <div className="sis-dashboard" style={{ color: T.body }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: isMobile ? 14 : 20, flexWrap: 'wrap' }}>
        <div>
          <h1 style={{ margin: 0, ...grotesk, fontSize: isMobile ? 18 : 22, fontWeight: 700, letterSpacing: '-0.5px', color: T.text }}>Дашборд</h1>
          <div style={{ fontSize: 11, color: T.dim, marginTop: 3, display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: T.green, boxShadow: `0 0 8px ${T.green}`, display: 'inline-block' }} />
            {accLabel}
            {selectedAcc?.stats_cleared_at && (
              <span title={new Date(selectedAcc.stats_cleared_at).toLocaleString('ru-RU')}>
                · статистика очищена {new Date(selectedAcc.stats_cleared_at).toLocaleDateString('ru-RU')}
              </span>
            )}
          </div>
        </div>
        <div style={{ flex: 1 }} />
        <PeriodTabs value={period} onChange={setPeriod} isMobile={isMobile} />
        <button
          onClick={handleClearStats}
          disabled={clearingStats || !selectedAccountId}
          title="Скрыть статистику до текущего момента для этого аккаунта (сделки в истории не удаляются)"
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 6,
            height: 34, padding: '0 12px',
            background: T.panel, border: `1px solid ${T.border}`,
            borderRadius: 10, color: T.dim, cursor: clearingStats || !selectedAccountId ? 'not-allowed' : 'pointer',
            opacity: clearingStats || !selectedAccountId ? 0.5 : 1,
            fontSize: 12, fontWeight: 600, flexShrink: 0, fontFamily: 'inherit',
          }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h18" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
          </svg>
          {clearingStats ? 'Очищаем…' : 'Очистить статистику'}
        </button>
        <button onClick={handleRefresh} disabled={refreshing} style={{
          width: 34, height: 34, background: T.panel, border: `1px solid ${T.border}`,
          borderRadius: 10, color: T.body, cursor: 'pointer', display: 'flex',
          alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        }}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"
            style={{ animation: refreshing ? 'spin 1s linear infinite' : 'none' }}>
            <path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" />
          </svg>
        </button>
      </div>

      {error && (
        <div style={{ marginBottom: 12, padding: '10px 14px', background: T.redSoft, border: `1px solid ${T.redBd}`, borderRadius: 10, color: T.red, fontSize: 13 }}>
          {error}
        </div>
      )}

      <RiskBanner accounts={accounts} />
      <PilotPairCard accountId={selectedAccountId} strategies={strategies} />

      {loading ? (
        <div style={{ textAlign: 'center', padding: '60px 0', color: T.dim }}>
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={T.blue} strokeWidth={2} strokeLinecap="round" style={{ animation: 'spin 1s linear infinite' }}>
            <path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" />
          </svg>
          <div style={{ marginTop: 12, fontSize: 14 }}>Загрузка данных…</div>
        </div>
      ) : data ? (
        <div key={animKey} style={{ animation: 'dashFadeIn 0.4s ease-out' }}>
          {isMobile ? (
            /* ── Mobile layout: single column ── */
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <HeroCard data={data} period={period} equity={displayedEquity} equityPending={equityPending && !selectedPaperId} equityChange={equityChange} isMobile />
              <RecentTradesCard data={data} period={period} isMobile />
              <PnLCurveCard data={data} period={period} />
              <OpenPositionsCard positions={positions} accountLabel={accLabel} isMobile />
              <DailyBarsCard data={data} />
              <AssetAllocationCard positions={positions} />
              <BotsCard data={data} period={period} />
            </div>
          ) : (
            /* ── Desktop layout ── */
            <>
              <div style={{ display: 'grid', gridTemplateColumns: '7fr 3fr', gap: 14, marginBottom: 18, alignItems: 'stretch' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <HeroCard data={data} period={period} equity={displayedEquity} equityPending={equityPending && !selectedPaperId} equityChange={equityChange} />
                  <DailyStatsStrip data={data} />
                </div>
                <RecentTradesCard data={data} period={period} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gridAutoRows: '360px', gap: 14, marginBottom: 18 }}>
                <PnLCurveCard data={data} period={period} />
                <DailyBarsCard data={data} />
                <DepositCard period={period} accountId={selectedPaperId || selectedAccountId} paper={!!selectedPaperId} />
                <OpenPositionsCard positions={positions} accountLabel={accLabel} />
                <AssetAllocationCard positions={positions} />
                <BotsCard data={data} period={period} />
              </div>
            </>
          )}
        </div>
      ) : null}

      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
        main:has(.sis-dashboard) { background-color: #182132; }
        @keyframes dashFadeIn {
          from { opacity: 0; transform: translateY(12px); }
          to   { opacity: 1; transform: translateY(0); }
        }
      `}</style>
    </div>
  )
}
