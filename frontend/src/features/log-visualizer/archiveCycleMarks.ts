import type { LVCandle } from './types'

export interface ArchiveCycleRange {
  cycleNum: number
  start: number
  end: number
}

export function archiveCycleMarks(candles: Pick<LVCandle, 't'>[], cycles: ArchiveCycleRange[], interval: number) {
  function logicalIndex(time: number): number | undefined {
    if (!Number.isFinite(time) || !candles.length || interval <= 0 ||
        time < candles[0].t || time >= candles[candles.length - 1].t + interval) return
    let low = 0
    let high = candles.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (candles[middle].t <= time) low = middle + 1
      else high = middle
    }
    const index = low - 1
    const opening = candles[index].t
    // Interpolate across gaps using their elapsed time rather than shifting a boundary into the next candle.
    const spacing = candles[index + 1] ? candles[index + 1].t - opening : interval
    return index + (time - opening) / spacing
  }

  return cycles.flatMap(cycle => {
    const start = logicalIndex(cycle.start)
    const end = logicalIndex(cycle.end)
    return [
      ...(start === undefined ? [] : [{ cycleNum: cycle.cycleNum, kind: 'start' as const, index: start }]),
      ...(end === undefined ? [] : [{ cycleNum: cycle.cycleNum, kind: 'end' as const, index: end }]),
    ]
  }).sort((a, b) => a.index - b.index)
}
