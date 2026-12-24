import type { OptionStrike } from '@/types/option-chain'

/**
 * Format large Indian market numbers using Crores (Cr), Lakhs (L), and Thousands (K).
 */
export function formatIndianCompact(num: number | undefined | null): string {
  if (num === undefined || num === null || !Number.isFinite(num) || num === 0) return '0'
  const abs = Math.abs(num)
  const sign = num < 0 ? '-' : ''

  if (abs >= 1e7) {
    const cr = abs / 1e7
    return `${sign}${cr >= 100 ? cr.toFixed(0) : cr.toFixed(2)}Cr`
  }
  if (abs >= 1e5) {
    const l = abs / 1e5
    return `${sign}${l >= 100 ? l.toFixed(0) : l.toFixed(2)}L`
  }
  if (abs >= 1e3) {
    const k = abs / 1e3
    return `${sign}${k.toFixed(1)}K`
  }
  return `${sign}${Math.round(abs).toLocaleString()}`
}

/**
 * Format exposure values (GEX / DEX) in Crores with two decimals.
 */
export function formatExposureCr(num: number | undefined | null): string {
  if (num === undefined || num === null || !Number.isFinite(num)) return '-'
  const cr = num / 1e7
  return `${cr.toFixed(2)}Cr`
}

/**
 * Compute Max Pain strike: the strike at which option writers face minimum payout.
 */
export function calculateMaxPain(chain: OptionStrike[]): number | null {
  if (!chain || chain.length === 0) return null

  let minPayout = Infinity
  let maxPainStrike: number | null = null

  for (const candidate of chain) {
    const expiryPrice = candidate.strike
    let payout = 0

    for (const row of chain) {
      const ceOi = row.ce?.oi ?? 0
      const peOi = row.pe?.oi ?? 0
      if (ceOi > 0 && expiryPrice > row.strike) {
        payout += ceOi * (expiryPrice - row.strike)
      }
      if (peOi > 0 && expiryPrice < row.strike) {
        payout += peOi * (row.strike - expiryPrice)
      }
    }

    if (payout < minPayout) {
      minPayout = payout
      maxPainStrike = expiryPrice
    }
  }

  return maxPainStrike
}

/**
 * Intrinsic value of an option leg relative to a reference price (spot or forward).
 */
export function calculateIntrinsicValue(
  side: 'ce' | 'pe',
  strike: number,
  referencePrice: number | undefined | null
): number | null {
  if (referencePrice === undefined || referencePrice === null || !(referencePrice > 0)) {
    return null
  }
  return side === 'ce'
    ? Math.max(0, referencePrice - strike)
    : Math.max(0, strike - referencePrice)
}

/**
 * Time (extrinsic) value of an option leg: max(0, ltp - intrinsic).
 */
export function calculateTimeValue(
  ltp: number | undefined | null,
  intrinsic: number | null
): number | null {
  if (ltp === undefined || ltp === null || intrinsic === null || !(ltp > 0)) {
    return null
  }
  return Math.max(0, ltp - intrinsic)
}

/**
 * Approximate ITM probability (%) from option delta.
 */
export function calculateItmProb(delta: number | undefined | null): number | null {
  if (delta === undefined || delta === null || !Number.isFinite(delta)) return null
  return Math.min(100, Math.max(0, Math.abs(delta) * 100))
}

/**
 * Approximate Probability of Profit (POP %) for an option buyer.
 */
export function calculatePop(delta: number | undefined | null): number | null {
  const itm = calculateItmProb(delta)
  if (itm === null) return null
  return Math.min(100, Math.max(0, 100 - itm))
}

/**
 * Option buyer breakeven price at expiry.
 */
export function calculateBreakeven(
  side: 'ce' | 'pe',
  strike: number,
  ltp: number | undefined | null
): number | null {
  if (ltp === undefined || ltp === null || !(ltp > 0)) return null
  return side === 'ce' ? strike + ltp : strike - ltp
}

/**
 * Delta Exposure (DEX) in currency units: delta * OI * spot.
 */
export function calculateDex(
  delta: number | undefined | null,
  oi: number | undefined | null,
  spot: number | undefined | null
): number | null {
  if (
    delta === undefined ||
    delta === null ||
    !Number.isFinite(delta) ||
    oi === undefined ||
    oi === null ||
    !(spot && spot > 0)
  ) {
    return null
  }
  return delta * oi * spot
}

/**
 * Gamma Exposure (GEX) in currency units per 1% move: gamma * OI * spot^2 * 0.01.
 * Puts are signed negative by standard dealer-positioning convention.
 */
export function calculateGex(
  gamma: number | undefined | null,
  oi: number | undefined | null,
  spot: number | undefined | null,
  side: 'ce' | 'pe'
): number | null {
  if (
    gamma === undefined ||
    gamma === null ||
    !Number.isFinite(gamma) ||
    oi === undefined ||
    oi === null ||
    !(spot && spot > 0)
  ) {
    return null
  }
  const raw = gamma * oi * spot * spot * 0.01
  return side === 'pe' ? -raw : raw
}

export type BuildupCode = 'LB' | 'SB' | 'SC' | 'LU'

/**
 * Classify OI + Price action into Long Buildup (LB), Short Buildup (SB),
 * Short Covering (SC), or Long Unwinding (LU).
 */
export function calculateBuildup(
  ltp: number | undefined | null,
  prevClose: number | undefined | null,
  oiDelta: number
): BuildupCode | null {
  if (ltp === undefined || ltp === null || !prevClose || prevClose <= 0) return null
  const priceUp = ltp >= prevClose
  if (oiDelta >= 0) {
    return priceUp ? 'LB' : 'SB'
  }
  return priceUp ? 'SC' : 'LU'
}

/**
 * Percentage change helper.
 */
export function calculatePctChange(
  current: number | undefined | null,
  prev: number | undefined | null
): number | null {
  if (current === undefined || current === null || !prev || prev === 0) return null
  return ((current - prev) / prev) * 100
}

/**
 * Days to expiry (DTE) from epoch seconds.
 */
export function calculateDteDays(expiryTs: number | null | undefined, nowMs = Date.now()): number | null {
  if (!expiryTs) return null
  const diffMs = expiryTs * 1000 - nowMs
  if (diffMs <= 0) return 0
  return Math.ceil(diffMs / (1000 * 60 * 60 * 24))
}
