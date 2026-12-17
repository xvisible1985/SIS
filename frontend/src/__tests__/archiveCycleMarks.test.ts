import { describe, expect, it } from 'vitest'
import { archiveCycleMarks } from '../features/log-visualizer/archiveCycleMarks'

describe('archive cycle boundaries', () => {
  it('distinguishes start and end within the same candle and sorts all cycles', () => {
    const candles = [{ t: 0 }, { t: 60_000 }, { t: 120_000 }]
    expect(archiveCycleMarks(candles, [
      { cycleNum: 2, start: 90_000, end: 150_000 },
      { cycleNum: 1, start: 15_000, end: 45_000 },
    ], 60_000)).toEqual([
      { cycleNum: 1, kind: 'start', index: 0.25 },
      { cycleNum: 1, kind: 'end', index: 0.75 },
      { cycleNum: 2, kind: 'start', index: 1.5 },
      { cycleNum: 2, kind: 'end', index: 2.5 },
    ])
  })

  it('omits unsupported timestamps and spaces marks over gaps in the source', () => {
    expect(archiveCycleMarks([{ t: 100 }, { t: 300 }], [
      { cycleNum: 1, start: 0, end: 200 },
      { cycleNum: 2, start: 400, end: 500 },
    ], 100)).toEqual([{ cycleNum: 1, kind: 'end', index: 0.5 }])
  })
})
