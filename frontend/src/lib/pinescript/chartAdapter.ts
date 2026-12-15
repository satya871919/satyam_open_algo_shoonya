/**
 * Adapts a compiled PineScriptProgram + runtime output to openalgo-charts'
 * IndicatorDescriptor interface.
 */

import type {
  Bar,
  IndicatorDescriptor,
  IndicatorDrawing,
  IndicatorInput,
  IndicatorLevel,
  IndicatorMarker,
  IndicatorPlot,
  IndicatorSettings,
  IndicatorTableSpec,
  TableCell,
  TablePosition,
} from 'openalgo-charts'
import { executePineProgram, type RuntimeBar, type RuntimeOutput } from './runtime'
import type { Expr, Instrument, PineInputSpec, PineScriptProgram, Stmt } from './types'

function calleePath(expr: Expr): string {
  if (expr.kind === 'ident') return expr.name
  if (expr.kind === 'member') return `${calleePath(expr.object)}.${expr.property}`
  return ''
}

function mapInputs(inputs: readonly PineInputSpec[]): IndicatorInput[] {
  return inputs.map((inp) => {
    const common = {
      key: inp.id,
      label: inp.title,
      ...(inp.group ? { group: inp.group } : {}),
      ...(inp.tooltip ? { tooltip: inp.tooltip } : {}),
    }
    if (inp.type === 'bool') {
      return { ...common, type: 'boolean', default: Boolean(inp.default) }
    }
    if (inp.type === 'color') {
      return { ...common, type: 'color', default: String(inp.default || '#2962ff') }
    }
    if (inp.type === 'int' || inp.type === 'float') {
      return {
        ...common,
        type: 'number',
        default: Number(inp.default) || 0,
        ...(inp.min !== undefined ? { min: inp.min } : {}),
        ...(inp.max !== undefined ? { max: inp.max } : {}),
        ...(inp.step !== undefined ? { step: inp.step } : {}),
      }
    }
    return { ...common, type: 'text', default: String(inp.default ?? '') }
  })
}

function extractStaticPlots(stmts: readonly Stmt[]): IndicatorPlot[] {
  const plots: IndicatorPlot[] = []
  let idx = 0

  const visitExpr = (e: Expr): void => {
    if (e.kind === 'call') {
      const fn = calleePath(e.callee)
      if (fn === 'plot') {
        const kw = new Map(e.args.filter((a) => a.name).map((a) => [a.name!, a.value]))
        const pos = e.args.filter((a) => !a.name)
        const titleExpr = kw.get('title') ?? pos[1]?.value
        const styleExpr = kw.get('style')
        const lwExpr = kw.get('linewidth')
        const title = titleExpr?.kind === 'string' ? titleExpr.value : `Plot ${idx + 1}`
        const styleStr = styleExpr ? calleePath(styleExpr) : ''
        const type = styleStr.includes('histogram') || styleStr.includes('columns') ? 'histogram' : 'line'
        const lineWidth = lwExpr?.kind === 'number' ? lwExpr.value : 2
        plots.push({
          key: `plot_${idx}`,
          type,
          title,
          style: { color: '#2962ff', lineWidth } as IndicatorPlot['style'],
        })
        idx += 1
      }
      for (const a of e.args) visitExpr(a.value)
    } else if (e.kind === 'binary') {
      visitExpr(e.left)
      visitExpr(e.right)
    } else if (e.kind === 'unary') {
      visitExpr(e.arg)
    } else if (e.kind === 'ternary') {
      visitExpr(e.cond)
      visitExpr(e.thenExpr)
      visitExpr(e.elseExpr)
    }
  }

  const visitStmts = (list: readonly Stmt[]): void => {
    for (const s of list) {
      if (s.kind === 'expr') visitExpr(s.expr)
      else if (s.kind === 'var_decl') visitExpr(s.init)
      else if (s.kind === 'assign') visitExpr(s.value)
      else if (s.kind === 'if') s.branches.forEach((b) => visitStmts(b.body))
      else if (s.kind === 'for' || s.kind === 'for_in' || s.kind === 'while') visitStmts(s.body)
      else if (s.kind === 'switch') s.cases.forEach((c) => visitStmts(c.body))
    }
  }

  visitStmts(stmts)
  return plots
}

function toAnchor(bars: readonly Bar[], x: number, price: number, xloc: string) {
  if (xloc.includes('bar_time')) {
    return { time: Math.round(x / 1000) as Bar['time'], price }
  }
  const idx = Math.max(0, Math.min(bars.length - 1, Math.round(x)))
  const bar = bars[idx]
  return { time: (bar?.time ?? 0) as Bar['time'], price }
}

function mapTablePos(pos: string): TablePosition {
  if (pos.includes('top_left')) return 'top-left'
  if (pos.includes('top_center')) return 'top-center'
  if (pos.includes('bottom_left')) return 'bottom-left'
  if (pos.includes('bottom_center')) return 'bottom-center'
  if (pos.includes('bottom_right')) return 'bottom-right'
  return 'top-right'
}

function mapLineStyle(style: string): 'solid' | 'dashed' | 'dotted' {
  if (style.includes('dashed')) return 'dashed'
  if (style.includes('dotted')) return 'dotted'
  return 'solid'
}

export function createPineChartDescriptor(
  program: PineScriptProgram,
  options: {
    id: string
    category?: string
    instrument?: Instrument
  }
): IndicatorDescriptor {
  const staticPlots = extractStaticPlots(program.statements)
  const inputs = mapInputs(program.inputs)

  let lastBars: readonly Bar[] | null = null
  let lastSettingsKey = ''
  let lastOutput: RuntimeOutput | null = null

  const runCached = (bars: readonly Bar[], settings: Readonly<IndicatorSettings>): RuntimeOutput => {
    const key = JSON.stringify(settings)
    if (lastBars === bars && lastSettingsKey === key && lastOutput) {
      return lastOutput
    }
    const runtimeBars: RuntimeBar[] = bars.map((b) => ({
      time: Number(b.time),
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume ?? 0,
    }))
    lastOutput = executePineProgram(program, runtimeBars, settings, options.instrument)
    lastBars = bars
    lastSettingsKey = key
    return lastOutput
  }

  return {
    id: options.id,
    name: program.title || options.id,
    category: options.category ?? 'Pine Script',
    placement: program.overlay ? 'onchart' : 'pane',
    hasSource: true,
    markerAnchor: 'price',
    inputs,
    plots: staticPlots,
    calc(bars, settings) {
      const out = runCached(bars, settings)
      const result: Record<string, (number | null)[]> = {}
      for (const p of staticPlots) {
        const match = out.plots.find((op) => op.id === p.key)
        result[p.key] = match ? match.values : new Array(bars.length).fill(null)
      }
      return result
    },
    markers({ bars, settings }) {
      const out = runCached(bars, settings)
      return out.markers.map(
        (m): IndicatorMarker => ({
          time: m.time as IndicatorMarker['time'],
          position: m.position,
          shape: m.shape === 'arrowUp' ? 'arrowUp' : m.shape === 'arrowDown' ? 'arrowDown' : 'circle',
          color: m.color,
          text: m.text,
          size: 'normal' as IndicatorMarker['size'],
        })
      )
    },
    draws({ bars, settings }) {
      if (bars.length === 0) return []
      const out = runCached(bars, settings)
      const drawings: IndicatorDrawing[] = []

      for (const line of out.lines) {
        drawings.push({
          kind: 'line',
          from: toAnchor(bars, line.x1, line.y1, line.xloc),
          to: toAnchor(bars, line.x2, line.y2, line.xloc),
          color: line.color,
          lineWidth: line.width,
          lineStyle: mapLineStyle(line.style),
          extendLeft: line.extend.includes('left') || line.extend.includes('both'),
          extendRight: line.extend.includes('right') || line.extend.includes('both'),
        })
      }

      for (const box of out.boxes) {
        drawings.push({
          kind: 'box',
          from: toAnchor(bars, box.left, box.top, box.xloc),
          to: toAnchor(bars, box.right, box.bottom, box.xloc),
          color: box.border_color,
          fillColor: box.bgcolor,
          lineWidth: box.border_width,
          ...(box.text ? { text: box.text, textColor: box.text_color } : {}),
        })
      }

      for (const lbl of out.labels) {
        if (!lbl.text) continue
        drawings.push({
          kind: 'label',
          at: toAnchor(bars, lbl.x, lbl.y, lbl.xloc),
          text: lbl.text,
          color: lbl.color,
          textColor: lbl.textcolor,
          ...(lbl.tooltip ? { tooltip: lbl.tooltip } : {}),
        })
      }

      return drawings
    },
    tables({ bars, settings }) {
      if (bars.length === 0) return []
      const out = runCached(bars, settings)
      return out.tables.map((t): IndicatorTableSpec => {
        const rows: TableCell[][] = []
        for (let r = 0; r < t.rows; r += 1) {
          const rowCells: TableCell[] = []
          for (let c = 0; c < t.columns; c += 1) {
            const cell = t.cells.get(`${r},${c}`)
            rowCells.push({
              text: cell?.text ?? '',
              ...(cell?.bgcolor ? { bgColor: cell.bgcolor } : {}),
              ...(cell?.text_color ? { textColor: cell.text_color } : {}),
            })
          }
          rows.push(rowCells)
        }
        return {
          id: t.id,
          rows,
          options: {
            position: mapTablePos(t.position),
            borderColor: t.border_color,
          },
        }
      })
    },
    background({ bars, settings }) {
      return runCached(bars, settings).bgColors
    },
    barColors({ bars, settings }) {
      return runCached(bars, settings).barColors
    },
    levels(ctx) {
      const bars = ctx.bars ?? []
      const out = runCached(bars, ctx.settings ?? {})
      return out.hlines.map(
        (h): IndicatorLevel => ({
          price: h.price,
          color: h.color,
          lineStyle: mapLineStyle(h.linestyle),
          lineWidth: h.linewidth,
          title: h.title,
        })
      )
    },
  }
}
