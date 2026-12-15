/**
 * Built-in Pine Script color, math, string, and technical analysis helpers.
 */

export const NAMED_COLORS: Record<string, string> = {
  aqua: '#00bcd4',
  black: '#000000',
  blue: '#2962ff',
  fuchsia: '#e040fb',
  gray: '#787b86',
  green: '#26a69a',
  lime: '#00e676',
  maroon: '#880e4f',
  navy: '#1a237e',
  olive: '#827717',
  orange: '#ff9800',
  purple: '#9c27b0',
  red: '#ef5350',
  silver: '#b2b5be',
  teal: '#00897b',
  white: '#ffffff',
  yellow: '#ffeb3b',
}

export function isNa(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v))
}

export function toNum(v: unknown): number | null {
  if (isNa(v)) return null
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export function toBool(v: unknown): boolean {
  if (isNa(v)) return false
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (typeof v === 'string') return v.length > 0
  return true
}

export function parseColorHex(color: unknown): { r: number; g: number; b: number; a: number } {
  const s = typeof color === 'string' ? color.trim() : '#2962ff'
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16) || 0
      const g = Number.parseInt(hex.slice(2, 4), 16) || 0
      const b = Number.parseInt(hex.slice(4, 6), 16) || 0
      const a = hex.length === 8 ? (Number.parseInt(hex.slice(6, 8), 16) ?? 255) / 255 : 1
      return { r, g, b, a }
    }
  }
  const rgba = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i)
  if (rgba) {
    return {
      r: Number(rgba[1]),
      g: Number(rgba[2]),
      b: Number(rgba[3]),
      a: rgba[4] !== undefined ? Number(rgba[4]) : 1,
    }
  }
  return { r: 41, g: 98, b: 255, a: 1 }
}

export function formatRgbaHex(r: number, g: number, b: number, transp = 0): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  const t = Math.max(0, Math.min(100, transp))
  if (t <= 0) return `#${h(r)}${h(g)}${h(b)}`
  const alpha = Math.round(((100 - t) / 100) * 255)
  return `#${h(r)}${h(g)}${h(b)}${h(alpha)}`
}

export function colorNew(base: unknown, transp = 0): string {
  if (isNa(base)) return 'transparent'
  const { r, g, b } = parseColorHex(base)
  return formatRgbaHex(r, g, b, transp)
}

export function colorFromGradient(
  value: number | null,
  bottomVal: number,
  topVal: number,
  bottomColor: unknown,
  topColor: unknown
): string {
  if (value === null || !Number.isFinite(value)) return String(bottomColor ?? '#2962ff')
  const c1 = parseColorHex(bottomColor)
  const c2 = parseColorHex(topColor)
  const span = topVal - bottomVal
  const t = span === 0 ? 0.5 : Math.max(0, Math.min(1, (value - bottomVal) / span))
  const r = c1.r + (c2.r - c1.r) * t
  const g = c1.g + (c2.g - c1.g) * t
  const b = c1.b + (c2.b - c1.b) * t
  const a = c1.a + (c2.a - c1.a) * t
  return formatRgbaHex(r, g, b, (1 - a) * 100)
}

export function formatNumber(val: unknown, fmt?: string): string {
  if (isNa(val)) return 'NaN'
  const n = Number(val)
  if (!Number.isFinite(n)) return String(val)
  if (!fmt) {
    return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(4)))
  }
  const dotIdx = fmt.indexOf('.')
  if (dotIdx === -1) return String(Math.round(n))
  const decimals = fmt.length - dotIdx - 1
  return n.toFixed(Math.max(0, decimals))
}

export function smaAt(series: (number | null)[], idx: number, len: number): number | null {
  if (len <= 0 || idx < len - 1) return null
  let sum = 0
  for (let i = idx - len + 1; i <= idx; i += 1) {
    const v = series[i]
    if (v === null || v === undefined || Number.isNaN(v)) return null
    sum += v
  }
  return sum / len
}

export function wmaAt(series: (number | null)[], idx: number, len: number): number | null {
  if (len <= 0 || idx < len - 1) return null
  let norm = 0
  let sum = 0
  for (let i = 0; i < len; i += 1) {
    const v = series[idx - i]
    if (v === null || v === undefined || Number.isNaN(v)) return null
    const weight = (len - i) * len
    norm += weight
    sum += v * weight
  }
  return norm === 0 ? null : sum / norm
}

export function stdevAt(series: (number | null)[], idx: number, len: number): number | null {
  const mean = smaAt(series, idx, len)
  if (mean === null) return null
  let sq = 0
  for (let i = idx - len + 1; i <= idx; i += 1) {
    const d = (series[i] ?? 0) - mean
    sq += d * d
  }
  return Math.sqrt(sq / len)
}

export function highestAt(series: (number | null)[], idx: number, len: number): number | null {
  if (len <= 0 || idx < len - 1) return null
  let best = -Infinity
  for (let i = idx - len + 1; i <= idx; i += 1) {
    const v = series[i]
    if (v === null || v === undefined || Number.isNaN(v)) return null
    if (v > best) best = v
  }
  return best === -Infinity ? null : best
}

export function lowestAt(series: (number | null)[], idx: number, len: number): number | null {
  if (len <= 0 || idx < len - 1) return null
  let best = Infinity
  for (let i = idx - len + 1; i <= idx; i += 1) {
    const v = series[i]
    if (v === null || v === undefined || Number.isNaN(v)) return null
    if (v < best) best = v
  }
  return best === Infinity ? null : best
}

export function pivotHighAt(series: (number | null)[], idx: number, left: number, right: number): number | null {
  const pivotIdx = idx - right
  if (pivotIdx < left || pivotIdx < 0) return null
  const candidate = series[pivotIdx]
  if (candidate === null || candidate === undefined || Number.isNaN(candidate)) return null
  for (let i = pivotIdx - left; i <= pivotIdx + right; i += 1) {
    if (i === pivotIdx) continue
    const v = series[i]
    if (v === null || v === undefined || Number.isNaN(v)) return null
    if (i < pivotIdx ? v > candidate : v >= candidate) return null
  }
  return candidate
}

export function pivotLowAt(series: (number | null)[], idx: number, left: number, right: number): number | null {
  const pivotIdx = idx - right
  if (pivotIdx < left || pivotIdx < 0) return null
  const candidate = series[pivotIdx]
  if (candidate === null || candidate === undefined || Number.isNaN(candidate)) return null
  for (let i = pivotIdx - left; i <= pivotIdx + right; i += 1) {
    if (i === pivotIdx) continue
    const v = series[i]
    if (v === null || v === undefined || Number.isNaN(v)) return null
    if (i < pivotIdx ? v < candidate : v <= candidate) return null
  }
  return candidate
}
