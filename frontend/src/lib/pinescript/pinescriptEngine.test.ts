import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { compilePineScript, createPineChartDescriptor, executePineProgram, type RuntimeBar } from './index'

function makeBars(count = 120): RuntimeBar[] {
  const bars: RuntimeBar[] = []
  let price = 25000
  const baseTime = 1760000000
  for (let i = 0; i < count; i += 1) {
    const wave = Math.sin(i / 6) * 80 + (i % 7 === 0 ? 45 : -20)
    const open = price
    const close = price + wave
    const high = Math.max(open, close) + 25
    const low = Math.min(open, close) - 25
    bars.push({
      time: baseTime + i * 300,
      open,
      high,
      low,
      close,
      volume: 1000 + i * 10,
    })
    price = close
  }
  return bars
}

describe('Native Pine Script engine', () => {
  it('compiles and executes a Pine Script v6 indicator with group variables and plots', () => {
    const src = [
      '//@version=6',
      'indicator("EMA Cross", overlay=true)',
      'string GRP = "Moving Averages"',
      'int fastLen = input.int(9, "Fast", minval=1, group=GRP)',
      'int slowLen = input.int(21, "Slow", minval=1, group=GRP)',
      'fast = ta.ema(close, fastLen)',
      'slow = ta.ema(close, slowLen)',
      'plot(fast, "Fast", color=color.aqua)',
      'plot(slow, "Slow", color=color.orange)',
      'plotshape(ta.crossover(fast, slow), "Cross", style=shape.triangleup, location=location.belowbar, color=color.green)',
    ].join('\n')

    const compiled = compilePineScript('ema_cross.pine', src)
    expect(compiled.ok).toBe(true)
    expect(compiled.diagnostics).toEqual([])
    expect(compiled.program?.kind).toBe('study')
    expect(compiled.program?.inputs).toHaveLength(2)
    expect(compiled.program?.inputs[0]?.group).toBe('Moving Averages')

    const bars = makeBars(80)
    const out = executePineProgram(compiled.program!, bars)
    expect(out.plots).toHaveLength(2)
    expect(out.plots[0]?.values).toHaveLength(80)
    expect(out.plots[0]?.values[79]).not.toBeNull()
  })

  it('compiles and executes the user liquiddity.oscript Pine v6 script without OS3003/OS008 errors', () => {
    const scriptPath = path.resolve(__dirname, '../../../../strategies/pinescript/liquiddity.oscript')
    if (!fs.existsSync(scriptPath)) return
    const src = fs.readFileSync(scriptPath, 'utf8')

    const compiled = compilePineScript('liquiddity.pine', src)
    expect(compiled.diagnostics.filter((d) => d.severity === 'error')).toEqual([])
    expect(compiled.ok).toBe(true)
    expect(compiled.program?.title).toContain('Market Structure Target Tracker')
    expect(compiled.program?.inputs.length).toBeGreaterThan(10)

    const bars = makeBars(150)
    const out = executePineProgram(compiled.program!, bars, {}, { symbol: 'NIFTY', exchange: 'NSE' })
    expect(out.equity).toHaveLength(150)

    const descriptor = createPineChartDescriptor(compiled.program!, {
      id: 'pinescript:liquiddity',
    })
    expect(descriptor.placement).toBe('onchart')
    expect(descriptor.inputs.length).toBe(compiled.program!.inputs.length)
  })

  it('simulates strategy entries and exits with trades and equity curve', () => {
    const src = [
      '//@version=6',
      'strategy("Simple Cross", overlay=true)',
      'fast = ta.ema(close, 5)',
      'slow = ta.ema(close, 15)',
      'if ta.crossover(fast, slow)',
      '    strategy.entry("L", strategy.long, qty=2)',
      'if ta.crossunder(fast, slow)',
      '    strategy.close("L")',
    ].join('\n')

    const compiled = compilePineScript('simple_cross.pine', src)
    expect(compiled.ok).toBe(true)
    expect(compiled.program?.kind).toBe('strategy')

    const bars = makeBars(120)
    const out = executePineProgram(compiled.program!, bars)
    expect(out.equity).toHaveLength(120)
    expect(out.trades.length).toBeGreaterThan(0)
    expect(out.markers.length).toBeGreaterThan(0)
  })

  it('compiles and executes typed array parameters, while loops, and table.cell calls', () => {
    const src = [
      '//@version=6',
      'indicator("EV LSS", overlay=true)',
      'var float[] lvls = array.new_float(0)',
      'var bool[] sw = array.new_bool(0)',
      'f_trimLiq(float[] a, bool[] b, int maxN) =>',
      '    while array.size(a) > maxN',
      '        array.shift(a)',
      '        array.shift(b)',
      'array.push(lvls, high)',
      'array.push(sw, false)',
      'f_trimLiq(lvls, sw, 5)',
      'var table tbl = table.new(position.top_right, 2, 2)',
      'if barstate.islast',
      '    table.cell(tbl, 0, 0, "EV LSS", text_color=color.gray, text_size=size.small)',
    ].join('\n')

    const compiled = compilePineScript('ev_lss.pine', src)
    expect(compiled.diagnostics).toEqual([])
    expect(compiled.ok).toBe(true)

    const out = executePineProgram(compiled.program!, makeBars(20))
    expect(out.tables).toHaveLength(1)
  })

  it('supports Pine v5/v6 UDTs (type, method, enum), dot-methods, generic array.new<T>, map, and tuple for-in', () => {
    const src = [
      '//@version=6',
      'indicator("UDT and Dot Methods", overlay=true)',
      'enum Bias',
      '    bull = "Bullish"',
      '    bear = "Bearish"',
      'type Level',
      '    float price',
      '    bool hit = false',
      'method markHit(Level this) =>',
      '    this.hit := true',
      'var levels = array.new<Level>(0)',
      'var counts = map.new<string, int>()',
      'if bar_index % 5 == 0',
      '    lvl = Level.new(high)',
      '    levels.push(lvl)',
      '    counts.put(Bias.bull, nz(counts.get(Bias.bull), 0) + 1)',
      'for [i, l] in levels',
      '    if close > l.price',
      '        l.markHit()',
      'plot(levels.size(), "Levels")',
    ].join('\n')

    const compiled = compilePineScript('udt_methods.pine', src)
    expect(compiled.diagnostics).toEqual([])
    expect(compiled.ok).toBe(true)

    const out = executePineProgram(compiled.program!, makeBars(30))
    expect(out.plots[0]?.values[29]).toBeGreaterThan(0)
  })
})
