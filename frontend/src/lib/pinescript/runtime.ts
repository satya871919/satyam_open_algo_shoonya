/**
 * Native Pine Script (v4/v5/v6) bar-by-bar interpreter & strategy simulator.
 */

import {
  colorFromGradient,
  colorNew,
  formatNumber,
  formatRgbaHex,
  highestAt,
  isNa,
  lowestAt,
  NAMED_COLORS,
  pivotHighAt,
  pivotLowAt,
  smaAt,
  stdevAt,
  toBool,
  toNum,
  wmaAt,
} from './builtins'
import type { CallArg, Expr, Instrument, PineScriptProgram, Stmt } from './types'

export interface RuntimeBar {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume?: number
}

export interface PlotOutput {
  id: string
  title: string
  color: string
  linewidth: number
  style: string
  values: (number | null)[]
  colors?: (string | null)[]
}

export interface FillOutput {
  plot1: string
  plot2: string
  color: string
}

export interface MarkerOutput {
  barIndex: number
  time: number
  position: 'aboveBar' | 'belowBar' | 'inBar'
  shape: 'arrowUp' | 'arrowDown' | 'circle' | 'square' | 'triangleUp' | 'triangleDown' | 'diamond' | 'labelUp' | 'labelDown'
  color: string
  text: string
  size?: string
}

export interface PineLine {
  __kind: 'line'
  id: string
  x1: number
  y1: number
  x2: number
  y2: number
  xloc: string
  color: string
  width: number
  style: string
  extend: string
  deleted: boolean
}

export interface PineBox {
  __kind: 'box'
  id: string
  left: number
  top: number
  right: number
  bottom: number
  xloc: string
  bgcolor: string
  border_color: string
  border_width: number
  text: string
  text_color: string
  text_size: string
  deleted: boolean
}

export interface PineLabel {
  __kind: 'label'
  id: string
  x: number
  y: number
  xloc: string
  yloc: string
  text: string
  color: string
  textcolor: string
  style: string
  size: string
  tooltip: string
  deleted: boolean
}

export interface PineTableCell {
  text: string
  bgcolor?: string
  text_color?: string
  text_size?: string
  text_halign?: string
  text_valign?: string
}

export interface PineTable {
  __kind: 'table'
  id: string
  position: string
  columns: number
  rows: number
  bgcolor: string
  border_color: string
  border_width: number
  frame_color: string
  frame_width: number
  cells: Map<string, PineTableCell>
  deleted: boolean
}

export interface PineChartPoint {
  __kind: 'chart.point'
  index: number
  time: number
  price: number
}

export interface HLineOutput {
  id: string
  price: number
  title: string
  color: string
  linestyle: string
  linewidth: number
}

export interface StrategyTrade {
  id: string
  side: 'long' | 'short'
  entryBar: number
  entryTime: number
  entryPrice: number
  exitBar: number
  exitTime: number
  exitPrice: number
  qty: number
  pnl: number
  returnPct: number
  comment?: string
}

export interface StrategyEquityPoint {
  barIndex: number
  time: number
  equity: number
  drawdown: number
}

export interface RuntimeOutput {
  plots: PlotOutput[]
  fills: FillOutput[]
  markers: MarkerOutput[]
  lines: PineLine[]
  boxes: PineBox[]
  labels: PineLabel[]
  tables: PineTable[]
  bgColors: (string | null)[]
  barColors: (string | null)[]
  hlines: HLineOutput[]
  trades: StrategyTrade[]
  equity: StrategyEquityPoint[]
  strategySummary: {
    netProfit: number
    totalTrades: number
    winningTrades: number
    losingTrades: number
    winRate: number
    maxDrawdown: number
    initialCapital: number
    finalEquity: number
  }
}

class BreakSignal {}
class ContinueSignal {}

interface Scope {
  vars: Map<string, unknown>
  parent?: Scope
}

function getVar(scope: Scope, name: string): unknown {
  let cur: Scope | undefined = scope
  while (cur) {
    if (cur.vars.has(name)) return cur.vars.get(name)
    cur = cur.parent
  }
  return undefined
}

function setExistingVar(scope: Scope, name: string, value: unknown): boolean {
  let cur: Scope | undefined = scope
  while (cur) {
    if (cur.vars.has(name)) {
      cur.vars.set(name, value)
      return true
    }
    cur = cur.parent
  }
  return false
}

function calleePath(expr: Expr): string {
  if (expr.kind === 'ident') return expr.name
  if (expr.kind === 'member') return `${calleePath(expr.object)}.${expr.property}`
  return ''
}

export function executePineProgram(
  program: PineScriptProgram,
  bars: readonly RuntimeBar[],
  inputOverrides: Readonly<Record<string, unknown>> = {},
  instrument?: Instrument
): RuntimeOutput {
  const n = bars.length
  const plotsMap = new Map<string, PlotOutput>()
  const plotIdByVar = new Map<string, string>()
  const fills: FillOutput[] = []
  const markers: MarkerOutput[] = []
  const lines: PineLine[] = []
  const boxes: PineBox[] = []
  const labels: PineLabel[] = []
  const tables: PineTable[] = []
  const hlines: HLineOutput[] = []
  const hlinesSeen = new Set<string>()
  const bgColors: (string | null)[] = new Array(n).fill(null)
  const barColors: (string | null)[] = new Array(n).fill(null)

  const trades: StrategyTrade[] = []
  const equityCurve: StrategyEquityPoint[] = []
  const initialCapital = 100000
  let realizedPnl = 0
  let peakEquity = initialCapital
  let maxDrawdown = 0
  let openPos = null as {
    id: string
    side: 'long' | 'short'
    qty: number
    entryPrice: number
    entryBar: number
    entryTime: number
    sl?: number
    tp?: number
  } | null

  const seriesHistory = new Map<string, unknown[]>()
  const callSeriesCache = new Map<string, unknown[]>()
  const taState = new Map<string, Record<string, unknown>>()
  const varDeclared = new Set<string>()
  const userFuncs = new Map<string, Extract<Stmt, { kind: 'func_decl' }>>()
  const userMethods = new Map<string, Extract<Stmt, { kind: 'func_decl' }>>()
  const userTypes = new Map<string, Extract<Stmt, { kind: 'type_decl' }>>()
  const userEnums = new Map<string, Record<string, string>>()

  // Pre-collect user functions, methods, types, and enums
  for (const s of program.statements) {
    if (s.kind === 'func_decl') {
      if (s.isMethod) userMethods.set(s.name, s)
      else userFuncs.set(s.name, s)
    } else if (s.kind === 'type_decl') {
      userTypes.set(s.name, s)
    } else if (s.kind === 'enum_decl') {
      const m: Record<string, string> = {}
      for (const mem of s.members) m[mem.name] = mem.title ?? mem.name
      userEnums.set(s.name, m)
    }
  }

  // Persistent top-level scope (holds `var` values across bars)
  const persistentScope: Scope = { vars: new Map() }
  let barIdx = 0
  let plotCounter = 0
  let objCounter = 0
  let callCounter = 0

  const recordSeries = (key: string, val: unknown): void => {
    let arr = seriesHistory.get(key)
    if (!arr) {
      arr = new Array(n).fill(null)
      seriesHistory.set(key, arr)
    }
    arr[barIdx] = val
  }

  const getSeriesAt = (key: string, offset: number): unknown => {
    const targetIdx = barIdx - offset
    if (targetIdx < 0 || targetIdx >= n) return null
    const arr = seriesHistory.get(key)
    return arr ? arr[targetIdx] : null
  }

  const builtinSeriesValue = (name: string, idx: number): unknown => {
    if (idx < 0 || idx >= n) return null
    const b = bars[idx]
    switch (name) {
      case 'open':
        return b.open
      case 'high':
        return b.high
      case 'low':
        return b.low
      case 'close':
        return b.close
      case 'volume':
        return b.volume ?? 0
      case 'time':
        return b.time * 1000
      case 'hl2':
        return (b.high + b.low) / 2
      case 'hlc3':
        return (b.high + b.low + b.close) / 3
      case 'ohlc4':
        return (b.open + b.high + b.low + b.close) / 4
      case 'hlcc4':
        return (b.high + b.low + b.close * 2) / 4
      case 'bar_index':
        return idx
      default:
        return undefined
    }
  }

  const resolveMember = (objName: string, prop: string): unknown => {
    if (objName === 'color') {
      return NAMED_COLORS[prop] ?? '#2962ff'
    }
    if (objName === 'barstate') {
      if (prop === 'isfirst') return barIdx === 0
      if (prop === 'islast') return barIdx === n - 1
      if (prop === 'isconfirmed') return true
      if (prop === 'ishistory') return barIdx < n - 1
      if (prop === 'isrealtime') return barIdx === n - 1
      if (prop === 'isnew') return true
    }
    if (objName === 'syminfo') {
      if (prop === 'ticker') return instrument?.symbol ?? 'SYMBOL'
      if (prop === 'prefix') return instrument?.exchange ?? 'NSE'
      if (prop === 'tickerid') return `${instrument?.exchange ?? 'NSE'}:${instrument?.symbol ?? 'SYMBOL'}`
      if (prop === 'mintick') return instrument?.tickSize ?? 0.05
      if (prop === 'pointvalue') return instrument?.pointValue ?? 1
      if (prop === 'type') return instrument?.instrumentType ?? 'stock'
    }
    if (objName === 'timeframe') {
      const iv = instrument?.interval ?? '5'
      if (prop === 'period') return iv
      if (prop === 'isintraday') return !/[DWM]/i.test(iv)
      if (prop === 'isdaily') return /^1?D$/i.test(iv)
      if (prop === 'isweekly') return /^1?W$/i.test(iv)
      if (prop === 'ismonthly') return /^1?M$/i.test(iv)
      if (prop === 'multiplier') return Number.parseInt(iv, 10) || 1
    }
    if (objName === 'strategy') {
      if (prop === 'position_size') return openPos ? (openPos.side === 'long' ? openPos.qty : -openPos.qty) : 0
      if (prop === 'position_avg_price') return openPos ? openPos.entryPrice : null
      if (prop === 'equity') {
        const b = bars[barIdx]
        const unreal = openPos
          ? (openPos.side === 'long' ? b.close - openPos.entryPrice : openPos.entryPrice - b.close) * openPos.qty
          : 0
        return initialCapital + realizedPnl + unreal
      }
      if (prop === 'netprofit') return realizedPnl
      if (prop === 'opentrades') return openPos ? 1 : 0
      if (prop === 'closedtrades') return trades.length
      if (prop === 'long') return 'long'
      if (prop === 'short') return 'short'
      if (prop === 'cash') return 'cash'
    }
    // Style/enum constants used as string tags
    if (
      [
        'shape',
        'location',
        'size',
        'plot',
        'hline',
        'line',
        'label',
        'box',
        'xloc',
        'yloc',
        'extend',
        'position',
        'text',
        'format',
        'display',
        'barmerge',
        'currency',
        'order',
      ].includes(objName)
    ) {
      return `${objName}.${prop}`
    }
    return undefined
  }

  const resolveArgs = (
    args: CallArg[],
    scope: Scope,
    paramNames: string[]
  ): { pos: unknown[]; kw: Map<string, unknown> } => {
    const pos: unknown[] = []
    const kw = new Map<string, unknown>()
    for (const a of args) {
      const val = evalExpr(a.value, scope)
      if (a.name) kw.set(a.name, val)
      else pos.push(val)
    }
    // Fill positional into kw if paramNames provided
    for (let i = 0; i < pos.length && i < paramNames.length; i += 1) {
      if (!kw.has(paramNames[i])) kw.set(paramNames[i], pos[i])
    }
    return { pos, kw }
  }

  const evalExprSeries = (expr: Expr, scope: Scope, siteKey: string): (number | null)[] => {
    let arr = callSeriesCache.get(siteKey) as (number | null)[] | undefined
    if (!arr) {
      arr = new Array(n).fill(null)
      callSeriesCache.set(siteKey, arr)
    }
    const val = toNum(evalExpr(expr, scope))
    arr[barIdx] = val
    return arr
  }

  const evalCall = (call: Extract<Expr, { kind: 'call' }>, scope: Scope): unknown => {
    const fn = calleePath(call.callee)
    const siteKey = `${fn}@${call.span.line}:${call.span.column}:${callCounter++}`

    // Indicator / strategy declarations are metadata-only at runtime
    if (fn === 'indicator' || fn === 'study' || fn === 'strategy') {
      return null
    }

    // Inputs: read from overrides or default
    if (fn === 'input' || fn.startsWith('input.')) {
      const { pos, kw } = resolveArgs(call.args, scope, ['defval', 'title'])
      const def = kw.get('defval') ?? pos[0] ?? null
      if (fn === 'input.source') {
        const srcName = typeof def === 'string' ? def : 'close'
        return builtinSeriesValue(srcName, barIdx) ?? bars[barIdx].close
      }
      return def
    }

    // Core helpers
    if (fn === 'na') {
      const val = call.args[0] ? evalExpr(call.args[0].value, scope) : null
      return isNa(val)
    }
    if (fn === 'nz') {
      const val = call.args[0] ? evalExpr(call.args[0].value, scope) : null
      const rep = call.args[1] ? evalExpr(call.args[1].value, scope) : 0
      return isNa(val) ? rep : val
    }
    if (fn === 'fixnan') {
      const val = toNum(call.args[0] ? evalExpr(call.args[0].value, scope) : null)
      const st = taState.get(siteKey) ?? {}
      if (val !== null) st.last = val
      taState.set(siteKey, st)
      return (st.last as number | null) ?? null
    }
    if (fn === 'iff') {
      const c = call.args[0] ? toBool(evalExpr(call.args[0].value, scope)) : false
      return c
        ? call.args[1]
          ? evalExpr(call.args[1].value, scope)
          : null
        : call.args[2]
          ? evalExpr(call.args[2].value, scope)
          : null
    }
    if (fn === 'int' || fn === 'float') {
      const v = call.args[0] ? evalExpr(call.args[0].value, scope) : null
      const num = toNum(v)
      return num === null ? null : fn === 'int' ? Math.trunc(num) : num
    }
    if (fn === 'bool') {
      return call.args[0] ? toBool(evalExpr(call.args[0].value, scope)) : false
    }
    if (fn === 'string') {
      const v = call.args[0] ? evalExpr(call.args[0].value, scope) : ''
      return isNa(v) ? '' : String(v)
    }

    // Color namespace
    if (fn === 'color.rgb') {
      const r = toNum(evalExpr(call.args[0]?.value, scope)) ?? 0
      const g = toNum(evalExpr(call.args[1]?.value, scope)) ?? 0
      const b = toNum(evalExpr(call.args[2]?.value, scope)) ?? 0
      const t = toNum(evalExpr(call.args[3]?.value, scope)) ?? 0
      return formatRgbaHex(r, g, b, t)
    }
    if (fn === 'color.new') {
      const base = evalExpr(call.args[0]?.value, scope)
      const t = toNum(evalExpr(call.args[1]?.value, scope)) ?? 0
      return colorNew(base, t)
    }
    if (fn === 'color.from_gradient') {
      const val = toNum(evalExpr(call.args[0]?.value, scope))
      const bot = toNum(evalExpr(call.args[1]?.value, scope)) ?? 0
      const top = toNum(evalExpr(call.args[2]?.value, scope)) ?? 100
      const c1 = evalExpr(call.args[3]?.value, scope)
      const c2 = evalExpr(call.args[4]?.value, scope)
      return colorFromGradient(val, bot, top, c1, c2)
    }

    // String namespace
    if (fn === 'str.tostring' || fn === 'tostring') {
      const val = evalExpr(call.args[0]?.value, scope)
      const fmt = call.args[1] ? String(evalExpr(call.args[1].value, scope) ?? '') : undefined
      if (typeof val === 'number') return formatNumber(val, fmt)
      if (isNa(val)) return 'NaN'
      return String(val)
    }
    if (fn === 'str.tonumber' || fn === 'tonumber') {
      return toNum(evalExpr(call.args[0]?.value, scope))
    }
    if (fn === 'str.length') {
      return String(evalExpr(call.args[0]?.value, scope) ?? '').length
    }
    if (fn === 'str.contains') {
      const s = String(evalExpr(call.args[0]?.value, scope) ?? '')
      const sub = String(evalExpr(call.args[1]?.value, scope) ?? '')
      return s.includes(sub)
    }
    if (fn === 'str.upper') return String(evalExpr(call.args[0]?.value, scope) ?? '').toUpperCase()
    if (fn === 'str.lower') return String(evalExpr(call.args[0]?.value, scope) ?? '').toLowerCase()
    if (fn === 'str.trim') return String(evalExpr(call.args[0]?.value, scope) ?? '').trim()
    if (fn === 'str.replace_all') {
      const s = String(evalExpr(call.args[0]?.value, scope) ?? '')
      const target = String(evalExpr(call.args[1]?.value, scope) ?? '')
      const rep = String(evalExpr(call.args[2]?.value, scope) ?? '')
      return s.split(target).join(rep)
    }
    if (fn === 'str.format') {
      const fmt = String(evalExpr(call.args[0]?.value, scope) ?? '')
      const vals = call.args.slice(1).map((a) => evalExpr(a.value, scope))
      return fmt.replace(/\{(\d+)(?:,[^}]*)?\}/g, (_, idx) => {
        const v = vals[Number(idx)]
        return isNa(v) ? '' : String(v)
      })
    }

    // Math namespace (and v4 unprefixed math)
    const mathName = fn.startsWith('math.') ? fn.slice(5) : fn
    if (
      [
        'abs',
        'min',
        'max',
        'round',
        'floor',
        'ceil',
        'sqrt',
        'pow',
        'log',
        'log10',
        'exp',
        'sign',
        'avg',
        'sum',
        'sin',
        'cos',
        'tan',
        'asin',
        'acos',
        'atan',
        'random',
      ].includes(mathName)
    ) {
      const nums = call.args.map((a) => toNum(evalExpr(a.value, scope)))
      if (mathName === 'random') {
        const lo = nums[0] ?? 0
        const hi = nums[1] ?? 1
        return lo + Math.random() * (hi - lo)
      }
      if (mathName === 'min' || mathName === 'max' || mathName === 'avg' || mathName === 'sum') {
        const valid = nums.filter((x): x is number => x !== null)
        if (valid.length === 0) return null
        if (mathName === 'min') return Math.min(...valid)
        if (mathName === 'max') return Math.max(...valid)
        const total = valid.reduce((a, b) => a + b, 0)
        return mathName === 'avg' ? total / valid.length : total
      }
      const x = nums[0]
      if (x === null) return null
      switch (mathName) {
        case 'abs':
          return Math.abs(x)
        case 'round':
          return Math.round(x)
        case 'floor':
          return Math.floor(x)
        case 'ceil':
          return Math.ceil(x)
        case 'sqrt':
          return x < 0 ? null : Math.sqrt(x)
        case 'pow':
          return nums[1] === null ? null : Math.pow(x, nums[1])
        case 'log':
          return x <= 0 ? null : Math.log(x)
        case 'log10':
          return x <= 0 ? null : Math.log10(x)
        case 'exp':
          return Math.exp(x)
        case 'sign':
          return Math.sign(x)
        case 'sin':
          return Math.sin(x)
        case 'cos':
          return Math.cos(x)
        case 'tan':
          return Math.tan(x)
        case 'asin':
          return Math.asin(x)
        case 'acos':
          return Math.acos(x)
        case 'atan':
          return Math.atan(x)
      }
    }

    // TA namespace (and v4 unprefixed ta)
    const taName = fn.startsWith('ta.') ? fn.slice(3) : fn
    if (taName === 'tr') {
      const cur = bars[barIdx]
      if (barIdx === 0) return cur.high - cur.low
      const prevClose = bars[barIdx - 1].close
      return Math.max(cur.high - cur.low, Math.abs(cur.high - prevClose), Math.abs(cur.low - prevClose))
    }
    if (taName === 'sma') {
      const src = evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 14))
      return smaAt(src, barIdx, len)
    }
    if (taName === 'wma') {
      const src = evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 14))
      return wmaAt(src, barIdx, len)
    }
    if (taName === 'ema' || taName === 'rma') {
      const srcVal = toNum(evalExpr(call.args[0].value, scope))
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 14))
      const st = taState.get(siteKey) ?? { prev: null as number | null, sum: 0, count: 0 }
      if (srcVal === null) {
        taState.set(siteKey, st)
        return st.prev as number | null
      }
      const alpha = taName === 'ema' ? 2 / (len + 1) : 1 / len
      if (st.prev === null) {
        const count = (st.count as number) + 1
        const sum = (st.sum as number) + srcVal
        st.count = count
        st.sum = sum
        if (count >= len) {
          st.prev = sum / len
        }
      } else {
        st.prev = alpha * srcVal + (1 - alpha) * (st.prev as number)
      }
      taState.set(siteKey, st)
      return st.prev as number | null
    }
    if (taName === 'atr') {
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[0].value, scope)) ?? 14))
      const cur = bars[barIdx]
      const tr =
        barIdx === 0
          ? cur.high - cur.low
          : Math.max(
              cur.high - cur.low,
              Math.abs(cur.high - bars[barIdx - 1].close),
              Math.abs(cur.low - bars[barIdx - 1].close)
            )
      const st = taState.get(siteKey) ?? { prev: null as number | null, sum: 0, count: 0 }
      if (st.prev === null) {
        const count = (st.count as number) + 1
        const sum = (st.sum as number) + tr
        st.count = count
        st.sum = sum
        if (count >= len) st.prev = sum / len
      } else {
        st.prev = (tr + (len - 1) * (st.prev as number)) / len
      }
      taState.set(siteKey, st)
      return st.prev as number | null
    }
    if (taName === 'rsi') {
      const srcVal = toNum(evalExpr(call.args[0].value, scope))
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 14))
      const st = taState.get(siteKey) ?? {
        prevSrc: null as number | null,
        avgGain: null as number | null,
        avgLoss: null as number | null,
        gains: 0,
        losses: 0,
        count: 0,
      }
      let out: number | null = null
      if (srcVal !== null && st.prevSrc !== null) {
        const diff = srcVal - (st.prevSrc as number)
        const gain = diff > 0 ? diff : 0
        const loss = diff < 0 ? -diff : 0
        if (st.avgGain === null) {
          st.gains = (st.gains as number) + gain
          st.losses = (st.losses as number) + loss
          st.count = (st.count as number) + 1
          if ((st.count as number) >= len) {
            st.avgGain = (st.gains as number) / len
            st.avgLoss = (st.losses as number) / len
          }
        } else {
          st.avgGain = ((st.avgGain as number) * (len - 1) + gain) / len
          st.avgLoss = ((st.avgLoss as number) * (len - 1) + loss) / len
        }
        if (st.avgGain !== null && st.avgLoss !== null) {
          const ag = st.avgGain as number
          const al = st.avgLoss as number
          out = al === 0 ? 100 : 100 - 100 / (1 + ag / al)
        }
      }
      if (srcVal !== null) st.prevSrc = srcVal
      taState.set(siteKey, st)
      return out
    }
    if (taName === 'stdev') {
      const src = evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 14))
      return stdevAt(src, barIdx, len)
    }
    if (taName === 'highest') {
      const hasSrc = call.args.length >= 2
      const src = hasSrc
        ? evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
        : bars.map((b) => b.high)
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[hasSrc ? 1 : 0].value, scope)) ?? 14))
      return highestAt(src, barIdx, len)
    }
    if (taName === 'lowest') {
      const hasSrc = call.args.length >= 2
      const src = hasSrc
        ? evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
        : bars.map((b) => b.low)
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[hasSrc ? 1 : 0].value, scope)) ?? 14))
      return lowestAt(src, barIdx, len)
    }
    if (taName === 'pivothigh') {
      const hasSrc = call.args.length >= 3
      const src = hasSrc
        ? evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
        : bars.map((b) => b.high)
      const left = Math.max(0, Math.round(toNum(evalExpr(call.args[hasSrc ? 1 : 0].value, scope)) ?? 5))
      const right = Math.max(0, Math.round(toNum(evalExpr(call.args[hasSrc ? 2 : 1].value, scope)) ?? left))
      return pivotHighAt(src, barIdx, left, right)
    }
    if (taName === 'pivotlow') {
      const hasSrc = call.args.length >= 3
      const src = hasSrc
        ? evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
        : bars.map((b) => b.low)
      const left = Math.max(0, Math.round(toNum(evalExpr(call.args[hasSrc ? 1 : 0].value, scope)) ?? 5))
      const right = Math.max(0, Math.round(toNum(evalExpr(call.args[hasSrc ? 2 : 1].value, scope)) ?? left))
      return pivotLowAt(src, barIdx, left, right)
    }
    if (taName === 'crossover' || taName === 'crossunder' || taName === 'cross') {
      const s1 = evalExprSeries(call.args[0].value, scope, `${siteKey}:s1`)
      const s2 = evalExprSeries(call.args[1].value, scope, `${siteKey}:s2`)
      if (barIdx === 0) return false
      const a0 = s1[barIdx - 1]
      const b0 = s2[barIdx - 1]
      const a1 = s1[barIdx]
      const b1 = s2[barIdx]
      if (a0 === null || b0 === null || a1 === null || b1 === null) return false
      if (taName === 'crossover') return a0 <= b0 && a1 > b1
      if (taName === 'crossunder') return a0 >= b0 && a1 < b1
      return (a0 <= b0 && a1 > b1) || (a0 >= b0 && a1 < b1)
    }
    if (taName === 'change') {
      const src = evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
      const len = call.args[1] ? Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 1)) : 1
      if (barIdx < len) return null
      const cur = src[barIdx]
      const prev = src[barIdx - len]
      return cur !== null && prev !== null ? cur - prev : null
    }
    if (taName === 'rising' || taName === 'falling') {
      const src = evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 1))
      if (barIdx < len) return false
      const cur = src[barIdx]
      if (cur === null) return false
      for (let k = barIdx - len; k < barIdx; k += 1) {
        const prev = src[k]
        if (prev === null) return false
        if (taName === 'rising' ? cur <= prev : cur >= prev) return false
      }
      return true
    }
    if (taName === 'cum') {
      const v = toNum(evalExpr(call.args[0].value, scope)) ?? 0
      const st = taState.get(siteKey) ?? { sum: 0 }
      st.sum = (st.sum as number) + v
      taState.set(siteKey, st)
      return st.sum
    }
    if (taName === 'barssince') {
      const cond = toBool(evalExpr(call.args[0].value, scope))
      const st = taState.get(siteKey) ?? { count: null as number | null }
      if (cond) st.count = 0
      else if (st.count !== null) st.count = (st.count as number) + 1
      taState.set(siteKey, st)
      return st.count
    }
    if (taName === 'valuewhen') {
      const cond = toBool(evalExpr(call.args[0].value, scope))
      const src = evalExpr(call.args[1].value, scope)
      const occ = Math.max(0, Math.round(toNum(evalExpr(call.args[2]?.value, scope)) ?? 0))
      const st = taState.get(siteKey) ?? { hits: [] as unknown[] }
      const hits = st.hits as unknown[]
      if (cond) hits.unshift(src)
      taState.set(siteKey, st)
      return hits[occ] ?? null
    }
    if (taName === 'macd') {
      const srcVal = toNum(evalExpr(call.args[0].value, scope))
      const fast = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 12))
      const slow = Math.max(1, Math.round(toNum(evalExpr(call.args[2].value, scope)) ?? 26))
      const sig = Math.max(1, Math.round(toNum(evalExpr(call.args[3].value, scope)) ?? 9))
      const st = taState.get(siteKey) ?? { f: null, s: null, sig: null }
      if (srcVal !== null) {
        st.f = st.f === null ? srcVal : (2 / (fast + 1)) * srcVal + (1 - 2 / (fast + 1)) * (st.f as number)
        st.s = st.s === null ? srcVal : (2 / (slow + 1)) * srcVal + (1 - 2 / (slow + 1)) * (st.s as number)
        const macdLine = (st.f as number) - (st.s as number)
        st.sig = st.sig === null ? macdLine : (2 / (sig + 1)) * macdLine + (1 - 2 / (sig + 1)) * (st.sig as number)
        taState.set(siteKey, st)
        return [macdLine, st.sig as number, macdLine - (st.sig as number)]
      }
      return [null, null, null]
    }
    if (taName === 'bb') {
      const src = evalExprSeries(call.args[0].value, scope, `${siteKey}:src`)
      const len = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 20))
      const mult = toNum(evalExpr(call.args[2].value, scope)) ?? 2
      const basis = smaAt(src, barIdx, len)
      const dev = stdevAt(src, barIdx, len)
      if (basis === null || dev === null) return [null, null, null]
      return [basis, basis + mult * dev, basis - mult * dev]
    }
    if (taName === 'supertrend') {
      const factor = toNum(evalExpr(call.args[0].value, scope)) ?? 3
      const atrPeriod = Math.max(1, Math.round(toNum(evalExpr(call.args[1].value, scope)) ?? 10))
      const cur = bars[barIdx]
      const tr =
        barIdx === 0
          ? cur.high - cur.low
          : Math.max(
              cur.high - cur.low,
              Math.abs(cur.high - bars[barIdx - 1].close),
              Math.abs(cur.low - bars[barIdx - 1].close)
            )
      const st = taState.get(siteKey) ?? { atr: null as number | null, dir: 1, upper: 0, lower: 0 }
      st.atr = st.atr === null ? tr : (tr + (atrPeriod - 1) * (st.atr as number)) / atrPeriod
      const hl2 = (cur.high + cur.low) / 2
      const basicUpper = hl2 + factor * (st.atr as number)
      const basicLower = hl2 - factor * (st.atr as number)
      const prevClose = barIdx > 0 ? bars[barIdx - 1].close : cur.close
      const upper =
        barIdx === 0 || basicUpper < (st.upper as number) || prevClose > (st.upper as number)
          ? basicUpper
          : (st.upper as number)
      const lower =
        barIdx === 0 || basicLower > (st.lower as number) || prevClose < (st.lower as number)
          ? basicLower
          : (st.lower as number)
      let dir = st.dir as number
      if (dir === -1 && cur.close < lower) dir = 1
      else if (dir === 1 && cur.close > upper) dir = -1
      st.upper = upper
      st.lower = lower
      st.dir = dir
      taState.set(siteKey, st)
      return [dir === -1 ? lower : upper, dir]
    }

    // request.security(symbol, timeframe, expression, ...) -> evaluate expression directly on current bars
    if (fn === 'request.security' || fn === 'security') {
      return call.args[2] ? evalExpr(call.args[2].value, scope) : null
    }

    // Chart points
    if (fn === 'chart.point.from_index') {
      const idx = Math.round(toNum(evalExpr(call.args[0]?.value, scope)) ?? barIdx)
      const price = toNum(evalExpr(call.args[1]?.value, scope)) ?? bars[barIdx].close
      return { __kind: 'chart.point', index: idx, time: bars[Math.max(0, Math.min(n - 1, idx))]?.time ?? 0, price } as PineChartPoint
    }
    if (fn === 'chart.point.from_time') {
      const t = toNum(evalExpr(call.args[0]?.value, scope)) ?? bars[barIdx].time * 1000
      const price = toNum(evalExpr(call.args[1]?.value, scope)) ?? bars[barIdx].close
      return { __kind: 'chart.point', index: barIdx, time: t / 1000, price } as PineChartPoint
    }

    // Array namespace
    if (fn === 'array.new' || fn.startsWith('array.new_')) {
      const size = Math.max(0, Math.round(toNum(evalExpr(call.args[0]?.value, scope)) ?? 0))
      const initial = call.args[1] ? evalExpr(call.args[1].value, scope) : null
      return new Array(size).fill(initial)
    }
    if (fn === 'map.new') {
      return new Map<unknown, unknown>()
    }
    if (fn.startsWith('map.')) {
      const method = fn.slice(4)
      const m = evalExpr(call.args[0]?.value, scope)
      if (!(m instanceof Map)) return null
      switch (method) {
        case 'put':
          m.set(evalExpr(call.args[1]?.value, scope), evalExpr(call.args[2]?.value, scope))
          return null
        case 'get':
          return m.get(evalExpr(call.args[1]?.value, scope)) ?? null
        case 'contains':
          return m.has(evalExpr(call.args[1]?.value, scope))
        case 'remove':
          return m.delete(evalExpr(call.args[1]?.value, scope))
        case 'clear':
          m.clear()
          return null
        case 'size':
          return m.size
        case 'keys':
          return Array.from(m.keys())
        case 'values':
          return Array.from(m.values())
      }
      return null
    }
    if (fn === 'array.from') {
      return call.args.map((a) => evalExpr(a.value, scope))
    }
    if (fn.startsWith('array.')) {
      const method = fn.slice(6)
      const arr = evalExpr(call.args[0]?.value, scope)
      if (!Array.isArray(arr)) return null
      switch (method) {
        case 'size':
          return arr.length
        case 'push':
          arr.push(evalExpr(call.args[1]?.value, scope))
          return null
        case 'pop':
          return arr.pop() ?? null
        case 'shift':
          return arr.shift() ?? null
        case 'unshift':
          arr.unshift(evalExpr(call.args[1]?.value, scope))
          return null
        case 'get': {
          const i = Math.round(toNum(evalExpr(call.args[1]?.value, scope)) ?? 0)
          return i >= 0 && i < arr.length ? arr[i] : null
        }
        case 'set': {
          const i = Math.round(toNum(evalExpr(call.args[1]?.value, scope)) ?? 0)
          if (i >= 0 && i < arr.length) arr[i] = evalExpr(call.args[2]?.value, scope)
          return null
        }
        case 'remove': {
          const i = Math.round(toNum(evalExpr(call.args[1]?.value, scope)) ?? 0)
          return i >= 0 && i < arr.length ? arr.splice(i, 1)[0] : null
        }
        case 'clear':
          arr.length = 0
          return null
        case 'includes':
          return arr.includes(evalExpr(call.args[1]?.value, scope))
        case 'indexof':
          return arr.indexOf(evalExpr(call.args[1]?.value, scope))
        case 'first':
          return arr[0] ?? null
        case 'last':
          return arr[arr.length - 1] ?? null
        case 'reverse':
          arr.reverse()
          return null
        case 'join':
          return arr.join(String(evalExpr(call.args[1]?.value, scope) ?? ','))
        case 'sum':
          return arr.reduce((a, b) => a + (toNum(b) ?? 0), 0)
        case 'avg':
          return arr.length ? arr.reduce((a, b) => a + (toNum(b) ?? 0), 0) / arr.length : null
        case 'min': {
          const v = arr.map(toNum).filter((x): x is number => x !== null)
          return v.length ? Math.min(...v) : null
        }
        case 'max': {
          const v = arr.map(toNum).filter((x): x is number => x !== null)
          return v.length ? Math.max(...v) : null
        }
      }
      return null
    }

    // Line / Box / Label / Table objects
    if (fn === 'line.new') {
      const { kw } = resolveArgs(call.args, scope, ['x1', 'y1', 'x2', 'y2', 'xloc', 'extend', 'color', 'style', 'width'])
      let x1 = toNum(kw.get('x1')) ?? barIdx
      let y1 = toNum(kw.get('y1')) ?? bars[barIdx].close
      let x2 = toNum(kw.get('x2')) ?? barIdx
      let y2 = toNum(kw.get('y2')) ?? bars[barIdx].close
      const firstPoint = kw.get('x1') as PineChartPoint | undefined
      const secondPoint = kw.get('y1') as PineChartPoint | undefined
      if (firstPoint && typeof firstPoint === 'object' && firstPoint.__kind === 'chart.point') {
        x1 = firstPoint.index
        y1 = firstPoint.price
      }
      if (secondPoint && typeof secondPoint === 'object' && secondPoint.__kind === 'chart.point') {
        x2 = secondPoint.index
        y2 = secondPoint.price
      }
      const line: PineLine = {
        __kind: 'line',
        id: `line_${objCounter++}`,
        x1,
        y1,
        x2,
        y2,
        xloc: String(kw.get('xloc') ?? 'xloc.bar_index'),
        extend: String(kw.get('extend') ?? 'extend.none'),
        color: String(kw.get('color') ?? '#2962ff'),
        style: String(kw.get('style') ?? 'line.style_solid'),
        width: toNum(kw.get('width')) ?? 1,
        deleted: false,
      }
      lines.push(line)
      return line
    }
    if (fn.startsWith('line.')) {
      const m = fn.slice(5)
      const obj = evalExpr(call.args[0]?.value, scope) as PineLine | null
      if (!obj || typeof obj !== 'object' || obj.__kind !== 'line') return null
      if (m === 'delete') obj.deleted = true
      else if (m === 'set_x1') obj.x1 = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.x1
      else if (m === 'set_y1') obj.y1 = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.y1
      else if (m === 'set_x2') obj.x2 = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.x2
      else if (m === 'set_y2') obj.y2 = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.y2
      else if (m === 'set_xy1') {
        obj.x1 = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.x1
        obj.y1 = toNum(evalExpr(call.args[2]?.value, scope)) ?? obj.y1
      } else if (m === 'set_xy2') {
        obj.x2 = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.x2
        obj.y2 = toNum(evalExpr(call.args[2]?.value, scope)) ?? obj.y2
      } else if (m === 'set_color') obj.color = String(evalExpr(call.args[1]?.value, scope) ?? obj.color)
      else if (m === 'set_width') obj.width = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.width
      else if (m === 'set_style') obj.style = String(evalExpr(call.args[1]?.value, scope) ?? obj.style)
      else if (m === 'set_extend') obj.extend = String(evalExpr(call.args[1]?.value, scope) ?? obj.extend)
      else if (m === 'get_y1') return obj.y1
      else if (m === 'get_y2') return obj.y2
      else if (m === 'get_x1') return obj.x1
      else if (m === 'get_x2') return obj.x2
      return null
    }

    if (fn === 'box.new') {
      const { kw } = resolveArgs(call.args, scope, ['left', 'top', 'right', 'bottom', 'border_color', 'border_width', 'border_style', 'extend', 'xloc', 'bgcolor', 'text', 'text_size', 'text_color'])
      const box: PineBox = {
        __kind: 'box',
        id: `box_${objCounter++}`,
        left: toNum(kw.get('left')) ?? barIdx,
        top: toNum(kw.get('top')) ?? bars[barIdx].high,
        right: toNum(kw.get('right')) ?? barIdx,
        bottom: toNum(kw.get('bottom')) ?? bars[barIdx].low,
        xloc: String(kw.get('xloc') ?? 'xloc.bar_index'),
        bgcolor: String(kw.get('bgcolor') ?? 'rgba(41, 98, 255, 0.2)'),
        border_color: String(kw.get('border_color') ?? '#2962ff'),
        border_width: toNum(kw.get('border_width')) ?? 1,
        text: String(kw.get('text') ?? ''),
        text_color: String(kw.get('text_color') ?? '#ffffff'),
        text_size: String(kw.get('text_size') ?? 'size.normal'),
        deleted: false,
      }
      boxes.push(box)
      return box
    }
    if (fn.startsWith('box.')) {
      const m = fn.slice(4)
      const obj = evalExpr(call.args[0]?.value, scope) as PineBox | null
      if (!obj || typeof obj !== 'object' || obj.__kind !== 'box') return null
      if (m === 'delete') obj.deleted = true
      else if (m === 'set_left') obj.left = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.left
      else if (m === 'set_right') obj.right = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.right
      else if (m === 'set_top') obj.top = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.top
      else if (m === 'set_bottom') obj.bottom = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.bottom
      else if (m === 'set_lefttop') {
        obj.left = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.left
        obj.top = toNum(evalExpr(call.args[2]?.value, scope)) ?? obj.top
      } else if (m === 'set_rightbottom') {
        obj.right = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.right
        obj.bottom = toNum(evalExpr(call.args[2]?.value, scope)) ?? obj.bottom
      } else if (m === 'set_bgcolor') obj.bgcolor = String(evalExpr(call.args[1]?.value, scope) ?? obj.bgcolor)
      else if (m === 'set_border_color') obj.border_color = String(evalExpr(call.args[1]?.value, scope) ?? obj.border_color)
      else if (m === 'set_border_width') obj.border_width = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.border_width
      else if (m === 'set_text') obj.text = String(evalExpr(call.args[1]?.value, scope) ?? '')
      else if (m === 'set_text_color') obj.text_color = String(evalExpr(call.args[1]?.value, scope) ?? obj.text_color)
      else if (m === 'get_top') return obj.top
      else if (m === 'get_bottom') return obj.bottom
      else if (m === 'get_left') return obj.left
      else if (m === 'get_right') return obj.right
      return null
    }

    if (fn === 'label.new') {
      const { kw } = resolveArgs(call.args, scope, ['x', 'y', 'text', 'xloc', 'yloc', 'color', 'style', 'textcolor', 'size', 'textalign', 'tooltip'])
      const lbl: PineLabel = {
        __kind: 'label',
        id: `lbl_${objCounter++}`,
        x: toNum(kw.get('x')) ?? barIdx,
        y: toNum(kw.get('y')) ?? bars[barIdx].close,
        xloc: String(kw.get('xloc') ?? 'xloc.bar_index'),
        yloc: String(kw.get('yloc') ?? 'yloc.price'),
        text: isNa(kw.get('text')) ? '' : String(kw.get('text')),
        color: String(kw.get('color') ?? '#2962ff'),
        textcolor: String(kw.get('textcolor') ?? '#ffffff'),
        style: String(kw.get('style') ?? 'label.style_label_down'),
        size: String(kw.get('size') ?? 'size.normal'),
        tooltip: String(kw.get('tooltip') ?? ''),
        deleted: false,
      }
      labels.push(lbl)
      return lbl
    }
    if (fn.startsWith('label.')) {
      const m = fn.slice(6)
      const obj = evalExpr(call.args[0]?.value, scope) as PineLabel | null
      if (!obj || typeof obj !== 'object' || obj.__kind !== 'label') return null
      if (m === 'delete') obj.deleted = true
      else if (m === 'set_x') obj.x = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.x
      else if (m === 'set_y') obj.y = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.y
      else if (m === 'set_xy') {
        obj.x = toNum(evalExpr(call.args[1]?.value, scope)) ?? obj.x
        obj.y = toNum(evalExpr(call.args[2]?.value, scope)) ?? obj.y
      } else if (m === 'set_text') obj.text = String(evalExpr(call.args[1]?.value, scope) ?? '')
      else if (m === 'set_color') obj.color = String(evalExpr(call.args[1]?.value, scope) ?? obj.color)
      else if (m === 'set_textcolor') obj.textcolor = String(evalExpr(call.args[1]?.value, scope) ?? obj.textcolor)
      else if (m === 'set_style') obj.style = String(evalExpr(call.args[1]?.value, scope) ?? obj.style)
      else if (m === 'set_tooltip') obj.tooltip = String(evalExpr(call.args[1]?.value, scope) ?? '')
      return null
    }

    if (fn === 'table.new') {
      const { kw } = resolveArgs(call.args, scope, ['position', 'columns', 'rows', 'bgcolor', 'frame_color', 'frame_width', 'border_color', 'border_width'])
      const tbl: PineTable = {
        __kind: 'table',
        id: `tbl_${objCounter++}`,
        position: String(kw.get('position') ?? 'position.top_right'),
        columns: Math.max(1, Math.round(toNum(kw.get('columns')) ?? 1)),
        rows: Math.max(1, Math.round(toNum(kw.get('rows')) ?? 1)),
        bgcolor: String(kw.get('bgcolor') ?? '#131722'),
        border_color: String(kw.get('border_color') ?? '#2a2e39'),
        border_width: toNum(kw.get('border_width')) ?? 1,
        frame_color: String(kw.get('frame_color') ?? '#2a2e39'),
        frame_width: toNum(kw.get('frame_width')) ?? 1,
        cells: new Map(),
        deleted: false,
      }
      tables.push(tbl)
      return tbl
    }
    if (fn.startsWith('table.')) {
      const m = fn.slice(6)
      const obj = evalExpr(call.args[0]?.value, scope) as PineTable | null
      if (!obj || typeof obj !== 'object' || obj.__kind !== 'table') return null
      if (m === 'delete') obj.deleted = true
      else if (m === 'clear') obj.cells.clear()
      else if (m === 'cell') {
        const { kw } = resolveArgs(call.args.slice(1), scope, ['column', 'row', 'text', 'width', 'height', 'text_color', 'text_halign', 'text_valign', 'text_size', 'bgcolor'])
        const col = Math.round(toNum(kw.get('column')) ?? 0)
        const row = Math.round(toNum(kw.get('row')) ?? 0)
        obj.cells.set(`${row},${col}`, {
          text: isNa(kw.get('text')) ? '' : String(kw.get('text')),
          ...(kw.get('bgcolor') ? { bgcolor: String(kw.get('bgcolor')) } : {}),
          ...(kw.get('text_color') ? { text_color: String(kw.get('text_color')) } : {}),
          ...(kw.get('text_size') ? { text_size: String(kw.get('text_size')) } : {}),
          ...(kw.get('text_halign') ? { text_halign: String(kw.get('text_halign')) } : {}),
          ...(kw.get('text_valign') ? { text_valign: String(kw.get('text_valign')) } : {}),
        })
      } else if (m === 'set_bgcolor') obj.bgcolor = String(evalExpr(call.args[1]?.value, scope) ?? obj.bgcolor)
      else if (m === 'set_border_color') obj.border_color = String(evalExpr(call.args[1]?.value, scope) ?? obj.border_color)
      return null
    }

    // Plotting & visuals
    if (fn === 'plot') {
      const plotKey = `plot_${call.span.line}:${call.span.column}`
      const { kw } = resolveArgs(call.args, scope, ['series', 'title', 'color', 'linewidth', 'style'])
      let plot = plotsMap.get(plotKey)
      if (!plot) {
        plot = {
          id: `plot_${plotCounter++}`,
          title: String(kw.get('title') ?? `Plot ${plotCounter}`),
          color: typeof kw.get('color') === 'string' ? String(kw.get('color')) : '#2962ff',
          linewidth: toNum(kw.get('linewidth')) ?? 2,
          style: String(kw.get('style') ?? 'plot.style_line'),
          values: new Array(n).fill(null),
          colors: new Array(n).fill(null),
        }
        plotsMap.set(plotKey, plot)
      }
      const val = toNum(kw.get('series'))
      plot.values[barIdx] = val
      const c = kw.get('color')
      if (typeof c === 'string' && plot.colors) plot.colors[barIdx] = c
      return plot.id
    }

    if (fn === 'hline') {
      const hKey = `hline_${call.span.line}:${call.span.column}`
      if (!hlinesSeen.has(hKey)) {
        hlinesSeen.add(hKey)
        const { kw } = resolveArgs(call.args, scope, ['price', 'title', 'color', 'linestyle', 'linewidth'])
        const price = toNum(kw.get('price'))
        if (price !== null) {
          hlines.push({
            id: hKey,
            price,
            title: String(kw.get('title') ?? ''),
            color: String(kw.get('color') ?? '#787b86'),
            linestyle: String(kw.get('linestyle') ?? 'hline.style_dashed'),
            linewidth: toNum(kw.get('linewidth')) ?? 1,
          })
        }
      }
      return hKey
    }

    if (fn === 'fill') {
      const fKey = `fill_${call.span.line}:${call.span.column}`
      if (!fills.some((f) => `${f.plot1}:${f.plot2}` === fKey)) {
        const { kw } = resolveArgs(call.args, scope, ['plot1', 'plot2', 'color'])
        const p1 = typeof kw.get('plot1') === 'string' ? String(kw.get('plot1')) : ''
        const p2 = typeof kw.get('plot2') === 'string' ? String(kw.get('plot2')) : ''
        if (p1 && p2) {
          fills.push({
            plot1: p1,
            plot2: p2,
            color: String(kw.get('color') ?? 'rgba(41, 98, 255, 0.15)'),
          })
        }
      }
      return null
    }

    if (fn === 'plotshape' || fn === 'plotchar') {
      const { kw } = resolveArgs(call.args, scope, ['series', 'title', 'style', 'location', 'color', 'offset', 'text', 'textcolor'])
      if (toBool(kw.get('series'))) {
        const loc = String(kw.get('location') ?? 'location.abovebar')
        const st = String(kw.get('style') ?? (fn === 'plotchar' ? 'shape.circle' : 'shape.triangleup'))
        const position: MarkerOutput['position'] = loc.includes('below')
          ? 'belowBar'
          : loc.includes('above')
            ? 'aboveBar'
            : 'inBar'
        let shape: MarkerOutput['shape'] = 'circle'
        if (st.includes('triangleup') || st.includes('labelup') || st.includes('arrowup')) {
          shape = 'arrowUp'
        } else if (st.includes('triangledown') || st.includes('labeldown') || st.includes('arrowdown')) {
          shape = 'arrowDown'
        } else if (st.includes('square')) shape = 'square'
        else if (st.includes('diamond')) shape = 'diamond'
        markers.push({
          barIndex: barIdx,
          time: bars[barIdx].time,
          position,
          shape,
          color: String(kw.get('color') ?? '#2962ff'),
          text: String(kw.get('text') ?? kw.get('char') ?? ''),
        })
      }
      return null
    }

    if (fn === 'bgcolor') {
      const { kw } = resolveArgs(call.args, scope, ['color'])
      const c = kw.get('color')
      if (typeof c === 'string' && !isNa(c)) bgColors[barIdx] = c
      return null
    }

    if (fn === 'barcolor') {
      const { kw } = resolveArgs(call.args, scope, ['color'])
      const c = kw.get('color')
      if (typeof c === 'string' && !isNa(c)) barColors[barIdx] = c
      return null
    }

    if (fn === 'alertcondition' || fn === 'alert') {
      return null
    }

    // Strategy simulation
    if (fn === 'strategy.entry') {
      const { kw } = resolveArgs(call.args, scope, ['id', 'direction', 'qty'])
      const id = String(kw.get('id') ?? 'Entry')
      const dir = String(kw.get('direction') ?? 'long')
      const side: 'long' | 'short' = dir.includes('short') ? 'short' : 'long'
      const qty = Math.max(1, toNum(kw.get('qty')) ?? 1)
      const price = bars[barIdx].close

      if (openPos && openPos.side !== side) {
        const pnl =
          (openPos.side === 'long' ? price - openPos.entryPrice : openPos.entryPrice - price) * openPos.qty
        realizedPnl += pnl
        trades.push({
          id: openPos.id,
          side: openPos.side,
          entryBar: openPos.entryBar,
          entryTime: openPos.entryTime,
          entryPrice: openPos.entryPrice,
          exitBar: barIdx,
          exitTime: bars[barIdx].time,
          exitPrice: price,
          qty: openPos.qty,
          pnl,
          returnPct: openPos.entryPrice ? (pnl / (openPos.entryPrice * openPos.qty)) * 100 : 0,
        })
        openPos = null
      }
      if (!openPos) {
        openPos = { id, side, qty, entryPrice: price, entryBar: barIdx, entryTime: bars[barIdx].time }
        markers.push({
          barIndex: barIdx,
          time: bars[barIdx].time,
          position: side === 'long' ? 'belowBar' : 'aboveBar',
          shape: side === 'long' ? 'arrowUp' : 'arrowDown',
          color: side === 'long' ? '#26a69a' : '#ef5350',
          text: `${side === 'long' ? 'Long' : 'Short'} ${id}`,
        })
      }
      return null
    }

    if (fn === 'strategy.close' || fn === 'strategy.close_all') {
      const { kw } = resolveArgs(call.args, scope, ['id'])
      const targetId = kw.get('id') ? String(kw.get('id')) : undefined
      if (openPos && (fn === 'strategy.close_all' || !targetId || openPos.id === targetId)) {
        const price = bars[barIdx].close
        const pnl =
          (openPos.side === 'long' ? price - openPos.entryPrice : openPos.entryPrice - price) * openPos.qty
        realizedPnl += pnl
        trades.push({
          id: openPos.id,
          side: openPos.side,
          entryBar: openPos.entryBar,
          entryTime: openPos.entryTime,
          entryPrice: openPos.entryPrice,
          exitBar: barIdx,
          exitTime: bars[barIdx].time,
          exitPrice: price,
          qty: openPos.qty,
          pnl,
          returnPct: openPos.entryPrice ? (pnl / (openPos.entryPrice * openPos.qty)) * 100 : 0,
        })
        markers.push({
          barIndex: barIdx,
          time: bars[barIdx].time,
          position: openPos.side === 'long' ? 'aboveBar' : 'belowBar',
          shape: 'circle',
          color: '#ff9800',
          text: `Exit ${openPos.id}`,
        })
        openPos = null
      }
      return null
    }

    if (fn === 'strategy.exit') {
      const { kw } = resolveArgs(call.args, scope, ['id', 'from_entry', 'profit', 'loss', 'limit', 'stop'])
      if (openPos) {
        const limit = toNum(kw.get('limit'))
        const stop = toNum(kw.get('stop'))
        if (limit !== null) openPos.tp = limit
        if (stop !== null) openPos.sl = stop
      }
      return null
    }

    if (fn === 'strategy.cancel' || fn === 'strategy.cancel_all') {
      return null
    }

    // User-defined Type.new(...)
    if (fn.endsWith('.new')) {
      const typeName = fn.slice(0, -4)
      const typeDef = userTypes.get(typeName)
      if (typeDef) {
        const obj: Record<string, unknown> = { __type: typeName }
        const { pos, kw } = resolveArgs(
          call.args,
          scope,
          typeDef.fields.map((f) => f.name)
        )
        for (let i = 0; i < typeDef.fields.length; i += 1) {
          const f = typeDef.fields[i]
          obj[f.name] = kw.has(f.name)
            ? kw.get(f.name)
            : i < pos.length
              ? pos[i]
              : f.defaultExpr
                ? evalExpr(f.defaultExpr, scope)
                : null
        }
        return obj
      }
    }

    // Dot-method call on receiver object: receiver.method(args)
    if (call.callee.kind === 'member') {
      const methodName = call.callee.property
      const receiver = evalExpr(call.callee.object, scope)
      if (Array.isArray(receiver)) {
        const fakeArgs: CallArg[] = [{ value: { kind: 'na', span: call.span }, span: call.span }, ...call.args]
        const arg1 = call.args[0] ? evalExpr(call.args[0].value, scope) : null
        const arg2 = call.args[1] ? evalExpr(call.args[1].value, scope) : null
        switch (methodName) {
          case 'size':
            return receiver.length
          case 'push':
            receiver.push(arg1)
            return null
          case 'pop':
            return receiver.pop() ?? null
          case 'shift':
            return receiver.shift() ?? null
          case 'unshift':
            receiver.unshift(arg1)
            return null
          case 'get': {
            const idx = Math.round(toNum(arg1) ?? 0)
            return idx >= 0 && idx < receiver.length ? receiver[idx] : null
          }
          case 'set': {
            const idx = Math.round(toNum(arg1) ?? 0)
            if (idx >= 0 && idx < receiver.length) receiver[idx] = arg2
            return null
          }
          case 'remove': {
            const idx = Math.round(toNum(arg1) ?? 0)
            return idx >= 0 && idx < receiver.length ? receiver.splice(idx, 1)[0] : null
          }
          case 'clear':
            receiver.length = 0
            return null
          case 'includes':
            return receiver.includes(arg1)
          case 'indexof':
            return receiver.indexOf(arg1)
          case 'first':
            return receiver[0] ?? null
          case 'last':
            return receiver[receiver.length - 1] ?? null
          case 'reverse':
            receiver.reverse()
            return null
          case 'copy':
            return [...receiver]
          case 'slice': {
            const from = Math.round(toNum(arg1) ?? 0)
            const to = arg2 !== null ? Math.round(toNum(arg2) ?? receiver.length) : receiver.length
            return receiver.slice(from, to)
          }
          case 'join':
            return receiver.join(String(arg1 ?? ','))
          case 'sum':
            return receiver.reduce((a, b) => a + (toNum(b) ?? 0), 0)
          case 'avg':
            return receiver.length ? receiver.reduce((a, b) => a + (toNum(b) ?? 0), 0) / receiver.length : null
          case 'min': {
            const v = receiver.map(toNum).filter((x): x is number => x !== null)
            return v.length ? Math.min(...v) : null
          }
          case 'max': {
            const v = receiver.map(toNum).filter((x): x is number => x !== null)
            return v.length ? Math.max(...v) : null
          }
        }
        void fakeArgs
      } else if (receiver instanceof Map) {
        const arg1 = call.args[0] ? evalExpr(call.args[0].value, scope) : null
        const arg2 = call.args[1] ? evalExpr(call.args[1].value, scope) : null
        if (methodName === 'put') {
          receiver.set(arg1, arg2)
          return null
        }
        if (methodName === 'get') return receiver.get(arg1) ?? null
        if (methodName === 'contains') return receiver.has(arg1)
        if (methodName === 'remove') return receiver.delete(arg1)
        if (methodName === 'clear') {
          receiver.clear()
          return null
        }
        if (methodName === 'size') return receiver.size
        if (methodName === 'keys') return Array.from(receiver.keys())
        if (methodName === 'values') return Array.from(receiver.values())
      } else if (receiver && typeof receiver === 'object' && '__kind' in receiver) {
        const kind = (receiver as { __kind: string }).__kind
        if (kind === 'line' || kind === 'box' || kind === 'label' || kind === 'table') {
          const nsCall: Extract<Expr, { kind: 'call' }> = {
            kind: 'call',
            callee: {
              kind: 'member',
              object: { kind: 'ident', name: kind, span: call.span },
              property: methodName,
              span: call.span,
            },
            args: [
              {
                value: {
                  kind: 'ident',
                  name: '__receiver__',
                  span: call.span,
                },
                span: call.span,
              },
              ...call.args,
            ],
            span: call.span,
          }
          const mScope: Scope = { vars: new Map([['__receiver__', receiver]]), parent: scope }
          return evalCall(nsCall, mScope)
        }
      }

      // User-defined `method`
      const userMethod = userMethods.get(methodName)
      if (userMethod) {
        const fnScope: Scope = { vars: new Map(), parent: scope }
        const paramNames = userMethod.params.map((p) => p.name)
        if (paramNames.length > 0) fnScope.vars.set(paramNames[0], receiver)
        const { pos, kw } = resolveArgs(call.args, scope, paramNames.slice(1))
        for (let i = 1; i < userMethod.params.length; i += 1) {
          const p = userMethod.params[i]
          const val = kw.has(p.name)
            ? kw.get(p.name)
            : i - 1 < pos.length
              ? pos[i - 1]
              : p.defaultExpr
                ? evalExpr(p.defaultExpr, fnScope)
                : null
          fnScope.vars.set(p.name, val)
        }
        return execBlock(userMethod.body, fnScope)
      }
    }

    // User-defined function
    const userFn = userFuncs.get(fn)
    if (userFn) {
      const fnScope: Scope = { vars: new Map(), parent: scope }
      const { pos, kw } = resolveArgs(
        call.args,
        scope,
        userFn.params.map((p) => p.name)
      )
      for (let i = 0; i < userFn.params.length; i += 1) {
        const p = userFn.params[i]
        const val = kw.has(p.name)
          ? kw.get(p.name)
          : i < pos.length
            ? pos[i]
            : p.defaultExpr
              ? evalExpr(p.defaultExpr, fnScope)
              : null
        fnScope.vars.set(p.name, val)
      }
      return execBlock(userFn.body, fnScope)
    }

    return null
  }

  const evalExpr = (expr: Expr | undefined, scope: Scope): unknown => {
    if (!expr) return null
    switch (expr.kind) {
      case 'number':
      case 'string':
      case 'bool':
      case 'color':
        return expr.value
      case 'na':
        return null
      case 'array_literal':
        return expr.items.map((item) => evalExpr(item, scope))
      case 'ident': {
        const b = builtinSeriesValue(expr.name, barIdx)
        if (b !== undefined) return b
        const v = getVar(scope, expr.name)
        if (v !== undefined) return v
        return null
      }
      case 'member': {
        if (expr.object.kind === 'ident') {
          const enumMap = userEnums.get(expr.object.name)
          if (enumMap && expr.property in enumMap) return enumMap[expr.property]
          const resolved = resolveMember(expr.object.name, expr.property)
          if (resolved !== undefined) return resolved
        }
        const obj = evalExpr(expr.object, scope)
        if (obj && typeof obj === 'object' && expr.property in obj) {
          return (obj as Record<string, unknown>)[expr.property]
        }
        return null
      }
      case 'index': {
        const offset = Math.max(0, Math.round(toNum(evalExpr(expr.index, scope)) ?? 0))
        if (expr.target.kind === 'ident') {
          const b = builtinSeriesValue(expr.target.name, barIdx - offset)
          if (b !== undefined) return b
          if (seriesHistory.has(expr.target.name)) {
            return getSeriesAt(expr.target.name, offset)
          }
          const v = getVar(scope, expr.target.name)
          if (Array.isArray(v)) return v[offset] ?? null
        }
        // Expression series indexing e.g. ta.rsi(close, 14)[1]
        const cacheKey = `idx@${expr.target.span.line}:${expr.target.span.column}`
        let hist = callSeriesCache.get(cacheKey)
        if (!hist) {
          hist = new Array(n).fill(null)
          callSeriesCache.set(cacheKey, hist)
        }
        const curVal = evalExpr(expr.target, scope)
        hist[barIdx] = curVal
        const targetIdx = barIdx - offset
        return targetIdx >= 0 && targetIdx < n ? hist[targetIdx] : null
      }
      case 'unary': {
        const val = evalExpr(expr.arg, scope)
        if (expr.op === 'not') return !toBool(val)
        const num = toNum(val)
        if (num === null) return null
        return expr.op === '-' ? -num : num
      }
      case 'binary': {
        if (expr.op === 'and') {
          return toBool(evalExpr(expr.left, scope)) && toBool(evalExpr(expr.right, scope))
        }
        if (expr.op === 'or') {
          return toBool(evalExpr(expr.left, scope)) || toBool(evalExpr(expr.right, scope))
        }
        const l = evalExpr(expr.left, scope)
        const r = evalExpr(expr.right, scope)
        if (expr.op === '+') {
          if (typeof l === 'string' || typeof r === 'string') {
            return `${isNa(l) ? '' : String(l)}${isNa(r) ? '' : String(r)}`
          }
          const ln = toNum(l)
          const rn = toNum(r)
          return ln !== null && rn !== null ? ln + rn : null
        }
        if (expr.op === '==') return isNa(l) || isNa(r) ? false : l === r
        if (expr.op === '!=') return isNa(l) || isNa(r) ? l !== r : l !== r
        const ln = toNum(l)
        const rn = toNum(r)
        if (ln === null || rn === null) {
          if (['<', '<=', '>', '>='].includes(expr.op)) return false
          return null
        }
        switch (expr.op) {
          case '-':
            return ln - rn
          case '*':
            return ln * rn
          case '/':
            return rn === 0 ? null : ln / rn
          case '%':
            return rn === 0 ? null : ln % rn
          case '<':
            return ln < rn
          case '<=':
            return ln <= rn
          case '>':
            return ln > rn
          case '>=':
            return ln >= rn
          default:
            return null
        }
      }
      case 'ternary': {
        const cond = toBool(evalExpr(expr.cond, scope))
        return cond ? evalExpr(expr.thenExpr, scope) : evalExpr(expr.elseExpr, scope)
      }
      case 'call':
        return evalCall(expr, scope)
      case 'if_expr': {
        for (const br of expr.branches) {
          if (br.cond === null || toBool(evalExpr(br.cond, scope))) {
            return execBlock(br.body, { vars: new Map(), parent: scope })
          }
        }
        return null
      }
      case 'switch_expr': {
        const disc = expr.disc ? evalExpr(expr.disc, scope) : null
        for (const c of expr.cases) {
          const matched =
            c.match === null
              ? true
              : expr.disc
                ? disc === evalExpr(c.match, scope)
                : toBool(evalExpr(c.match, scope))
          if (matched) return execBlock(c.body, { vars: new Map(), parent: scope })
        }
        return null
      }
    }
  }

  const execBlock = (stmts: Stmt[], scope: Scope, isTopLevel = false): unknown => {
    let lastVal: unknown = null
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case 'func_decl':
        case 'type_decl':
        case 'enum_decl':
          break
        case 'member_assign': {
          const obj = evalExpr(stmt.object, scope)
          if (obj && typeof obj === 'object') {
            const rec = obj as Record<string, unknown>
            const rhs = evalExpr(stmt.value, scope)
            let nextVal = rhs
            if (stmt.op === '+=') {
              const cur = rec[stmt.property]
              if (typeof cur === 'string' || typeof rhs === 'string') {
                nextVal = `${isNa(cur) ? '' : String(cur)}${isNa(rhs) ? '' : String(rhs)}`
              } else {
                const a = toNum(cur)
                const b = toNum(rhs)
                nextVal = a !== null && b !== null ? a + b : null
              }
            } else if (stmt.op === '-=' || stmt.op === '*=' || stmt.op === '/=' || stmt.op === '%=') {
              const a = toNum(rec[stmt.property])
              const b = toNum(rhs)
              if (a === null || b === null) nextVal = null
              else if (stmt.op === '-=') nextVal = a - b
              else if (stmt.op === '*=') nextVal = a * b
              else if (stmt.op === '/=') nextVal = b === 0 ? null : a / b
              else nextVal = b === 0 ? null : a % b
            }
            rec[stmt.property] = nextVal
            lastVal = nextVal
          }
          break
        }
        case 'break':
          throw new BreakSignal()
        case 'continue':
          throw new ContinueSignal()
        case 'var_decl': {
          if (stmt.storage === 'var' || stmt.storage === 'varip') {
            if (!varDeclared.has(stmt.name)) {
              varDeclared.add(stmt.name)
              const val = evalExpr(stmt.init, scope)
              scope.vars.set(stmt.name, val)
            }
          } else {
            let val: unknown
            if (isTopLevel && stmt.name in inputOverrides && stmt.init.kind === 'call') {
              const fn = calleePath(stmt.init.callee)
              if (fn === 'input' || fn.startsWith('input.')) {
                val =
                  fn === 'input.source'
                    ? builtinSeriesValue(String(inputOverrides[stmt.name] ?? 'close'), barIdx) ?? bars[barIdx].close
                    : inputOverrides[stmt.name]
              } else {
                val = evalExpr(stmt.init, scope)
              }
            } else {
              val = evalExpr(stmt.init, scope)
            }
            scope.vars.set(stmt.name, val)
          }
          if (isTopLevel) {
            const curVal = scope.vars.get(stmt.name)
            recordSeries(stmt.name, curVal)
            if (typeof curVal === 'string' && curVal.startsWith('plot_')) {
              plotIdByVar.set(stmt.name, curVal)
            }
          }
          lastVal = scope.vars.get(stmt.name)
          break
        }
        case 'tuple_decl': {
          const val = evalExpr(stmt.init, scope)
          const arr = Array.isArray(val) ? val : []
          for (let i = 0; i < stmt.names.length; i += 1) {
            const name = stmt.names[i]
            scope.vars.set(name, arr[i] ?? null)
            if (isTopLevel) recordSeries(name, arr[i] ?? null)
          }
          lastVal = val
          break
        }
        case 'assign': {
          const rhs = evalExpr(stmt.value, scope)
          let nextVal = rhs
          if (stmt.op !== ':=') {
            const cur = getVar(scope, stmt.target)
            if (stmt.op === '+=') {
              if (typeof cur === 'string' || typeof rhs === 'string') {
                nextVal = `${isNa(cur) ? '' : String(cur)}${isNa(rhs) ? '' : String(rhs)}`
              } else {
                const a = toNum(cur)
                const b = toNum(rhs)
                nextVal = a !== null && b !== null ? a + b : null
              }
            } else {
              const a = toNum(cur)
              const b = toNum(rhs)
              if (a === null || b === null) nextVal = null
              else if (stmt.op === '-=') nextVal = a - b
              else if (stmt.op === '*=') nextVal = a * b
              else if (stmt.op === '/=') nextVal = b === 0 ? null : a / b
              else if (stmt.op === '%=') nextVal = b === 0 ? null : a % b
            }
          }
          if (!setExistingVar(scope, stmt.target, nextVal)) {
            scope.vars.set(stmt.target, nextVal)
          }
          if (isTopLevel) recordSeries(stmt.target, nextVal)
          lastVal = nextVal
          break
        }
        case 'if': {
          for (const br of stmt.branches) {
            if (br.cond === null || toBool(evalExpr(br.cond, scope))) {
              lastVal = execBlock(br.body, { vars: new Map(), parent: scope })
              break
            }
          }
          break
        }
        case 'for': {
          const start = Math.round(toNum(evalExpr(stmt.start, scope)) ?? 0)
          const end = Math.round(toNum(evalExpr(stmt.end, scope)) ?? 0)
          const step = stmt.step ? Math.round(toNum(evalExpr(stmt.step, scope)) ?? 1) : start <= end ? 1 : -1
          if (step === 0) break
          const loopScope: Scope = { vars: new Map(), parent: scope }
          let guard = 0
          for (let v = start; step > 0 ? v <= end : v >= end; v += step) {
            if (++guard > 10000) break
            loopScope.vars.set(stmt.varName, v)
            try {
              lastVal = execBlock(stmt.body, loopScope)
            } catch (sig) {
              if (sig instanceof ContinueSignal) continue
              if (sig instanceof BreakSignal) break
              throw sig
            }
          }
          break
        }
        case 'for_in': {
          const iter = evalExpr(stmt.iterable, scope)
          if (!Array.isArray(iter)) break
          const loopScope: Scope = { vars: new Map(), parent: scope }
          let guard = 0
          for (let idx = 0; idx < iter.length; idx += 1) {
            if (++guard > 10000) break
            if (stmt.indexVar) loopScope.vars.set(stmt.indexVar, idx)
            loopScope.vars.set(stmt.varName, iter[idx])
            try {
              lastVal = execBlock(stmt.body, loopScope)
            } catch (sig) {
              if (sig instanceof ContinueSignal) continue
              if (sig instanceof BreakSignal) break
              throw sig
            }
          }
          break
        }
        case 'while': {
          const loopScope: Scope = { vars: new Map(), parent: scope }
          let guard = 0
          while (toBool(evalExpr(stmt.cond, loopScope))) {
            if (++guard > 10000) break
            try {
              lastVal = execBlock(stmt.body, loopScope)
            } catch (sig) {
              if (sig instanceof ContinueSignal) continue
              if (sig instanceof BreakSignal) break
              throw sig
            }
          }
          break
        }
        case 'switch': {
          const disc = stmt.disc ? evalExpr(stmt.disc, scope) : null
          for (const c of stmt.cases) {
            const matched =
              c.match === null
                ? true
                : stmt.disc
                  ? disc === evalExpr(c.match, scope)
                  : toBool(evalExpr(c.match, scope))
            if (matched) {
              lastVal = execBlock(c.body, { vars: new Map(), parent: scope })
              break
            }
          }
          break
        }
        case 'expr':
          lastVal = evalExpr(stmt.expr, scope)
          break
      }
    }
    return lastVal
  }

  for (barIdx = 0; barIdx < n; barIdx += 1) {
    callCounter = 0

    // Check strategy SL/TP on current bar before executing bar logic
    if (openPos && (openPos.sl !== undefined || openPos.tp !== undefined)) {
      const b = bars[barIdx]
      let exitPrice: number | null = null
      if (openPos.side === 'long') {
        if (openPos.sl !== undefined && b.low <= openPos.sl) exitPrice = openPos.sl
        else if (openPos.tp !== undefined && b.high >= openPos.tp) exitPrice = openPos.tp
      } else {
        if (openPos.sl !== undefined && b.high >= openPos.sl) exitPrice = openPos.sl
        else if (openPos.tp !== undefined && b.low <= openPos.tp) exitPrice = openPos.tp
      }
      if (exitPrice !== null) {
        const pnl =
          (openPos.side === 'long' ? exitPrice - openPos.entryPrice : openPos.entryPrice - exitPrice) * openPos.qty
        realizedPnl += pnl
        trades.push({
          id: openPos.id,
          side: openPos.side,
          entryBar: openPos.entryBar,
          entryTime: openPos.entryTime,
          entryPrice: openPos.entryPrice,
          exitBar: barIdx,
          exitTime: b.time,
          exitPrice,
          qty: openPos.qty,
          pnl,
          returnPct: openPos.entryPrice ? (pnl / (openPos.entryPrice * openPos.qty)) * 100 : 0,
        })
        openPos = null
      }
    }

    execBlock(program.statements, persistentScope, true)

    // Record equity for strategy
    const b = bars[barIdx]
    const unreal = openPos
      ? (openPos.side === 'long' ? b.close - openPos.entryPrice : openPos.entryPrice - b.close) * openPos.qty
      : 0
    const equity = initialCapital + realizedPnl + unreal
    if (equity > peakEquity) peakEquity = equity
    const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0
    if (dd > maxDrawdown) maxDrawdown = dd
    equityCurve.push({ barIndex: barIdx, time: b.time, equity, drawdown: dd })
  }

  const winningTrades = trades.filter((t) => t.pnl > 0).length
  const losingTrades = trades.filter((t) => t.pnl <= 0).length
  const finalEquity = equityCurve[equityCurve.length - 1]?.equity ?? initialCapital

  return {
    plots: Array.from(plotsMap.values()),
    fills,
    markers,
    lines: lines.filter((l) => !l.deleted),
    boxes: boxes.filter((b) => !b.deleted),
    labels: labels.filter((l) => !l.deleted),
    tables: tables.filter((t) => !t.deleted),
    bgColors,
    barColors,
    hlines,
    trades,
    equity: equityCurve,
    strategySummary: {
      netProfit: realizedPnl,
      totalTrades: trades.length,
      winningTrades,
      losingTrades,
      winRate: trades.length > 0 ? (winningTrades / trades.length) * 100 : 0,
      maxDrawdown,
      initialCapital,
      finalEquity,
    },
  }
}
