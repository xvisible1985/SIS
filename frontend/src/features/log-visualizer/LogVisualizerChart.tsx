// frontend/src/features/log-visualizer/LogVisualizerChart.tsx

import { useEffect, useRef } from 'react'
import {
  createChart, CandlestickSeries, createSeriesMarkers,
  ColorType, type IChartApi, type ISeriesApi, type IPriceLine, type Logical,
} from 'lightweight-charts'
import type { LVCandle, MergedEvent, LayerSettings } from './types'
import { filterEvents } from './utils'
import { archiveCycleMarks, type ArchiveCycleRange } from './archiveCycleMarks'

interface Props {
  candles:       LVCandle[]
  events:        MergedEvent[]
  layerSettings: LayerSettings
  archiveViewport?: { intervalMs: number; focusTime?: number; cycleStart: number; cycleEnd: number; boundaries?: ArchiveCycleRange[]; onSelect: (time: number) => void }
}

export function LogVisualizerChart({ candles, events, layerSettings, archiveViewport }: Props) {
  const containerRef  = useRef<HTMLDivElement>(null)
  const chartRef      = useRef<IChartApi | null>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const seriesRef     = useRef<ISeriesApi<'Candlestick'> | null>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const markersRef    = useRef<any>(null)
  const priceLinesRef = useRef<IPriceLine[]>([])

  // Initialize chart once on mount
  useEffect(() => {
    if (!containerRef.current) return

    const chart = createChart(containerRef.current, {
      width:  containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
      layout: {
        background: { type: ColorType.Solid, color: '#0a0a0f' },
        textColor: '#9ca3af',
      },
      grid: {
        vertLines: { color: '#1a1a2e' },
        horzLines: { color: '#1a1a2e' },
      },
      rightPriceScale: { borderColor: '#2d2d3d' },
      timeScale: {
        borderColor: '#2d2d3d',
        timeVisible: true,
      },
      crosshair: { mode: 1 },
    })
    chartRef.current = chart

    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#00DC82', downColor: '#ef4444',
      borderUpColor: '#00DC82', borderDownColor: '#ef4444',
      wickUpColor: '#00DC82', wickDownColor: '#ef4444',
      lastValueVisible: false,
      priceLineVisible: false,
    })
    seriesRef.current = series
    markersRef.current = createSeriesMarkers(series)

    // Resize observer
    const ro = new ResizeObserver(() => {
      if (containerRef.current) {
        chart.applyOptions({
          width:  containerRef.current.clientWidth,
          height: containerRef.current.clientHeight,
        })
      }
    })
    ro.observe(containerRef.current)

    return () => {
      ro.disconnect()
      chart.remove()
      chartRef.current      = null
      seriesRef.current     = null
      markersRef.current    = null
      priceLinesRef.current = []
    }
  }, [])

  // Update candle data when slice changes
  useEffect(() => {
    if (!seriesRef.current || candles.length === 0) return
    const data = candles.map(c => ({
      time:  Math.floor(c.t / 1000) as import('lightweight-charts').Time,
      open:  c.o, high: c.h, low: c.l, close: c.c,
    }))
    seriesRef.current.setData(data)
  }, [candles])

  const intervalMs = archiveViewport?.intervalMs
  const focusTime = archiveViewport?.focusTime
  const cycleStart = archiveViewport?.cycleStart
  const cycleEnd = archiveViewport?.cycleEnd
  const onSelect = archiveViewport?.onSelect
  const boundaries = archiveViewport?.boundaries

  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !intervalMs || !candles.length) return
    const scale = chart.timeScale()
    if (focusTime === undefined) {
      const first = cycleStart === undefined ? -1 : candles.findIndex(bar => bar.t + intervalMs > cycleStart)
      const next = cycleEnd === undefined ? -1 : candles.findIndex(bar => bar.t > cycleEnd)
      const last = next < 0 ? candles.length - 1 : next - 1
      if (first < 0 || last < first) {
        scale.fitContent()
      } else {
        const padding = Math.max(12, Math.ceil((last - first + 1) * 0.1))
        scale.setVisibleLogicalRange({ from: first - padding, to: last + padding })
      }
      return
    }
    const index = candles.findIndex(bar => focusTime >= bar.t && focusTime < bar.t + intervalMs)
    if (index >= 0) scale.setVisibleLogicalRange({ from: index - 20, to: index + 20 })
  }, [candles, intervalMs, focusTime, cycleStart, cycleEnd])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !onSelect) return
    const listener: Parameters<IChartApi['subscribeClick']>[0] = event => {
      if (typeof event.time === 'number') onSelect(event.time * 1000)
    }
    chart.subscribeClick(listener)
    return () => chart.unsubscribeClick(listener)
  }, [onSelect])

  useEffect(() => {
    const chart = chartRef.current
    const overlay = overlayRef.current
    if (!chart || !overlay || !intervalMs || !boundaries?.length) return
    const ctx = overlay.getContext('2d')
    if (!ctx) return
    const scale = chart.timeScale()
    const marks = archiveCycleMarks(candles, boundaries, intervalMs)
    const draw = () => {
      const ratio = window.devicePixelRatio || 1
      const width = overlay.clientWidth
      const height = overlay.clientHeight
      const pixelWidth = Math.round(width * ratio)
      const pixelHeight = Math.round(height * ratio)
      if (overlay.width !== pixelWidth) overlay.width = pixelWidth
      if (overlay.height !== pixelHeight) overlay.height = pixelHeight
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
      ctx.clearRect(0, 0, width, height)
      const paneWidth = scale.width()
      const paneHeight = height - scale.height()
      if (paneWidth <= 0 || paneHeight <= 0) return
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, 0, paneWidth, paneHeight)
      ctx.clip()
      ctx.setLineDash([5, 5])
      ctx.lineWidth = 1
      ctx.font = '11px system-ui'
      let lastLabelX = -Infinity
      for (const mark of marks) {
        const coordinate = scale.logicalToCoordinate(mark.index as Logical)
        if (coordinate === null || coordinate < 0 || coordinate >= paneWidth) continue
        const x = Math.round(coordinate) + 0.5
        ctx.strokeStyle = mark.kind === 'start' ? 'rgba(107, 151, 255, .86)' : 'rgba(140, 157, 189, .64)'
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, paneHeight)
        ctx.stroke()
        if (mark.kind === 'start' && x - lastLabelX >= 45) {
          ctx.fillStyle = '#b8ccff'
          ctx.fillText(`№ ${mark.cycleNum}`, x + 4, 17)
          lastLabelX = x
        }
      }
      ctx.restore()
    }
    const observer = new ResizeObserver(draw)
    observer.observe(overlay)
    scale.subscribeVisibleLogicalRangeChange(draw)
    scale.subscribeSizeChange(draw)
    draw()
    return () => {
      observer.disconnect()
      scale.unsubscribeVisibleLogicalRangeChange(draw)
      scale.unsubscribeSizeChange(draw)
    }
  }, [boundaries, candles, intervalMs])

  // Update event markers when list or layer settings change
  useEffect(() => {
    if (!markersRef.current) return
    const visible = filterEvents(events, layerSettings)
    const markerTimes = intervalMs ? new Set(candles.map(bar => bar.t)) : null
    const markers = visible.flatMap(ev => {
      const markerTime = intervalMs ? Math.floor(ev.tsMs / intervalMs) * intervalMs : ev.tsMs
      if (markerTimes && !markerTimes.has(markerTime)) return []
      type MarkerPos   = 'aboveBar' | 'belowBar' | 'inBar'
      type MarkerShape = 'arrowUp' | 'arrowDown' | 'circle'

      let position: MarkerPos
      let shape: MarkerShape
      let color: string
      let text: string | undefined

      if (ev.kind === 'level' && ev.level) {
        const isBuy = ev.level.side === 'Buy'
        position = isBuy ? 'belowBar' : 'aboveBar'
        shape    = isBuy ? 'arrowUp'  : 'arrowDown'
        color    = isBuy ? '#34d399'  : '#f87171'
        text     = ev.markerText ?? `L${ev.level.levelIdx}`
      } else {
        position = 'inBar'
        shape    = 'circle'
        color    = ev.log?.level === 'error' ? '#f87171'
                 : ev.log?.level === 'warn'  ? '#fbbf24' : '#94a3b8'
        text     = undefined
      }

      return {
        time: Math.floor(markerTime / 1000) as import('lightweight-charts').Time,
        position,
        color,
        shape,
        text,
        size: 1,
      }
    })
    markersRef.current.setMarkers(markers)
  }, [events, layerSettings, candles, intervalMs])

  // Rebuild price lines when events change or showPriceLines is toggled.
  // Only depends on layerSettings.showPriceLines (not the full object) because
  // price lines are only controlled by that flag — other layer settings don't affect them.
  useEffect(() => {
    const series = seriesRef.current
    if (!series) return

    // Remove all existing price lines
    priceLinesRef.current.forEach(pl => series.removePriceLine(pl))
    priceLinesRef.current = []

    if (!layerSettings.showPriceLines) return

    priceLinesRef.current = events
      .filter(ev => ev.kind === 'level' && ev.level)
      .map(ev =>
        series.createPriceLine({
          price:            ev.level!.filledPrice,
          color:            ev.level!.side === 'Buy' ? '#34d399' : '#f87171',
          lineWidth:        1,
          lineStyle:        2,    // LineStyle.Dashed
          axisLabelVisible: true,
          title:            `L${ev.level!.levelIdx}`,
        })
      )
  }, [events, layerSettings.showPriceLines])

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="h-full w-full" />
      {boundaries?.length ? <canvas ref={overlayRef} aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 h-full w-full" /> : null}
    </div>
  )
}
