import { DrawingController, TREND_LINE } from 'openalgo-charts/draw'
import { describe, expect, it } from 'vitest'

type Listener = (payload: unknown) => void

function createGapChartMock(options?: { logScale?: boolean }) {
  const listeners = new Map<string, Set<Listener>>()
  const primitives: unknown[] = []

  // 20 bars: bars 0..9 on Day 1 (t = 1000..3700, 5-min bars),
  // then a huge overnight gap, then bars 10..19 on Day 2 (t = 65200..67900).
  const barTimes: number[] = []
  for (let i = 0; i < 10; i++) barTimes.push(1000 + i * 300)
  for (let i = 10; i < 20; i++) barTimes.push(65200 + (i - 10) * 300)

  const barSpacing = 20 // 20 px per bar
  const leftAxisWidth = 0

  const timeToIndexFloat = (t: number): number => {
    if (t <= barTimes[0]) return (t - barTimes[0]) / 300
    const last = barTimes.length - 1
    if (t >= barTimes[last]) return last + (t - barTimes[last]) / 300
    for (let i = 0; i < last; i++) {
      const t0 = barTimes[i]
      const t1 = barTimes[i + 1]
      if (t >= t0 && t <= t1) {
        return i + (t - t0) / (t1 - t0)
      }
    }
    return 0
  }

  const indexToTimeFloat = (idx: number): number => {
    if (idx <= 0) return barTimes[0] + idx * 300
    const last = barTimes.length - 1
    if (idx >= last) return barTimes[last] + (idx - last) * 300
    const lo = Math.floor(idx)
    const frac = idx - lo
    return barTimes[lo] + frac * (barTimes[lo + 1] - barTimes[lo])
  }

  const priceToCoordinate = (price: number): number => {
    if (options?.logScale) {
      return 500 - 200 * Math.log(price / 100)
    }
    return 500 - (price - 100) * 2
  }

  const coordinateToPrice = (y: number): number => {
    if (options?.logScale) {
      return 100 * Math.exp((500 - y) / 200)
    }
    return 100 + (500 - y) / 2
  }

  const timeToCoordinate = (time: number): number =>
    timeToIndexFloat(time) * barSpacing + leftAxisWidth

  const coordinateToTime = (x: number): number => indexToTimeFloat((x - leftAxisWidth) / barSpacing)

  const chart = {
    isDestroyed: false,
    dataLayer: {
      baseIndex: 0,
      indexToTime: (idx: number) => barTimes[idx],
      timeToIndexFloat,
      indexToTimeFloat,
    },
    timeToCoordinate,
    coordinateToTime,
    priceToCoordinate,
    coordinateToPrice,
    drawingState: () => null,
    setDrawingState: () => {},
    getDataContext: () => ({ symbol: 'NIFTY', interval: '5m' }),
    addPrimitive: (p: unknown) => {
      primitives.push(p)
    },
    removePrimitive: (p: unknown) => {
      const idx = primitives.indexOf(p)
      if (idx >= 0) primitives.splice(idx, 1)
    },
    on: (event: string, fn: Listener) => {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(fn)
      return () => set?.delete(fn)
    },
    emit: (event: string, payload?: unknown) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(payload)
      }
    },
    panePlotRect: () => ({ x: 0, y: 0, width: 800, height: 600 }),
  }

  return { chart, barTimes, timeToIndexFloat }
}

describe('DrawingController rigid body drag', () => {
  it('preserves bar-index width and pixel height when dragging a trendline across an overnight gap', () => {
    const { chart, barTimes, timeToIndexFloat } = createGapChartMock()
    const controller = new DrawingController(chart as never, {
      clipboard: null,
    })

    // Place a trendline on Day 2: bar 11 -> bar 15 (4 bars wide, +20 price)
    const drawing = controller.add({
      tool: TREND_LINE.id,
      points: [
        { time: barTimes[11], price: 150 },
        { time: barTimes[15], price: 170 },
      ],
    })

    const initialBarSpan =
      timeToIndexFloat(drawing.points[1].time) - timeToIndexFloat(drawing.points[0].time)
    const initialPxWidth =
      chart.timeToCoordinate(drawing.points[1].time) -
      chart.timeToCoordinate(drawing.points[0].time)
    const initialPxHeight =
      chart.priceToCoordinate(drawing.points[1].price) -
      chart.priceToCoordinate(drawing.points[0].price)

    expect(initialBarSpan).toBeCloseTo(4, 6)

    // Drag the trendline body from bar 13 (midpoint) across the overnight gap to bar 5 on Day 1
    // and shift price down by 30
    const fromTime = barTimes[13]
    const toTime = barTimes[5]
    const fromX = chart.timeToCoordinate(fromTime)
    const toX = chart.timeToCoordinate(toTime)
    const fromY = chart.priceToCoordinate(160)
    const toY = chart.priceToCoordinate(130)

    chart.emit('drag', {
      id: `draw:${drawing.id}`,
      paneIndex: 0,
      time: toTime,
      price: 130,
      fromTime,
      fromPrice: 160,
      x: toX,
      y: toY,
      fromX,
      fromY,
    })
    chart.emit('drag:end')

    const updated = controller.get(drawing.id)!
    const finalBarSpan =
      timeToIndexFloat(updated.points[1].time) - timeToIndexFloat(updated.points[0].time)
    const finalPxWidth =
      chart.timeToCoordinate(updated.points[1].time) -
      chart.timeToCoordinate(updated.points[0].time)
    const finalPxHeight =
      chart.priceToCoordinate(updated.points[1].price) -
      chart.priceToCoordinate(updated.points[0].price)

    expect(finalBarSpan).toBeCloseTo(initialBarSpan, 6)
    expect(finalPxWidth).toBeCloseTo(initialPxWidth, 6)
    expect(finalPxHeight).toBeCloseTo(initialPxHeight, 6)
    // Midpoint moved from bar 13 to bar 5 (-8 bars), so endpoints moved from 11..15 to 3..7
    expect(timeToIndexFloat(updated.points[0].time)).toBeCloseTo(3, 6)
    expect(timeToIndexFloat(updated.points[1].time)).toBeCloseTo(7, 6)

    controller.destroy()
  })

  it('preserves visual pixel height when dragging a trendline on a logarithmic price scale', () => {
    const { chart, barTimes } = createGapChartMock({ logScale: true })
    const controller = new DrawingController(chart as never, {
      clipboard: null,
    })

    const drawing = controller.add({
      tool: TREND_LINE.id,
      points: [
        { time: barTimes[2], price: 100 },
        { time: barTimes[6], price: 150 },
      ],
    })

    const initialPxHeight =
      chart.priceToCoordinate(drawing.points[1].price) -
      chart.priceToCoordinate(drawing.points[0].price)

    chart.emit('drag', {
      id: `draw:${drawing.id}`,
      paneIndex: 0,
      time: barTimes[4],
      price: 250,
      fromTime: barTimes[4],
      fromPrice: 125,
    })
    chart.emit('drag:end')

    const updated = controller.get(drawing.id)!
    const finalPxHeight =
      chart.priceToCoordinate(updated.points[1].price) -
      chart.priceToCoordinate(updated.points[0].price)

    expect(finalPxHeight).toBeCloseTo(initialPxHeight, 6)
    controller.destroy()
  })
})
