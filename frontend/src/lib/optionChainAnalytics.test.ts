import { describe, expect, it } from 'vitest'
import type { OptionStrike } from '@/types/option-chain'
import {
  calculateBreakeven,
  calculateBuildup,
  calculateDex,
  calculateDteDays,
  calculateGex,
  calculateIntrinsicValue,
  calculateItmProb,
  calculateMaxPain,
  calculateTimeValue,
  formatExposureCr,
  formatIndianCompact,
} from './optionChainAnalytics'

describe('optionChainAnalytics', () => {
  it('formats Indian units in Cr, L, and K', () => {
    expect(formatIndianCompact(0)).toBe('0')
    expect(formatIndianCompact(850)).toBe('850')
    expect(formatIndianCompact(28100)).toBe('28.1K')
    expect(formatIndianCompact(6179000)).toBe('61.79L')
    expect(formatIndianCompact(12000000)).toBe('1.20Cr')
    expect(formatIndianCompact(-14046190000)).toBe('-1405Cr')
  })

  it('formats exposure in Cr', () => {
    expect(formatExposureCr(null)).toBe('-')
    expect(formatExposureCr(968400000)).toBe('96.84Cr')
    expect(formatExposureCr(-9914700000)).toBe('-991.47Cr')
  })

  it('computes intrinsic and time value', () => {
    expect(calculateIntrinsicValue('ce', 25150, 25381.75)).toBeCloseTo(231.75)
    expect(calculateIntrinsicValue('pe', 25150, 25381.75)).toBe(0)
    expect(calculateTimeValue(289.8, 231.75)).toBeCloseTo(58.05)
    expect(calculateTimeValue(30.4, 0)).toBeCloseTo(30.4)
  })

  it('computes ITM prob, breakeven, DEX, GEX, and buildup', () => {
    expect(calculateItmProb(0.7907)).toBeCloseTo(79.07)
    expect(calculateItmProb(-0.2093)).toBeCloseTo(20.93)
    expect(calculateBreakeven('ce', 25150, 289.8)).toBeCloseTo(25439.8)
    expect(calculateBreakeven('pe', 25150, 30.4)).toBeCloseTo(25119.6)
    expect(calculateDex(0.5, 1000, 25000)).toBe(12500000)
    expect(calculateGex(0.001, 1000, 25000, 'ce')).toBe(6250000)
    expect(calculateGex(0.001, 1000, 25000, 'pe')).toBe(-6250000)
    expect(calculateBuildup(105, 100, 500)).toBe('LB')
    expect(calculateBuildup(95, 100, 500)).toBe('SB')
    expect(calculateBuildup(105, 100, -500)).toBe('SC')
    expect(calculateBuildup(95, 100, -500)).toBe('LU')
  })

  it('computes max pain strike', () => {
    const chain = [
      { strike: 25300, ce: { oi: 1000 }, pe: { oi: 100 } },
      { strike: 25400, ce: { oi: 500 }, pe: { oi: 500 } },
      { strike: 25500, ce: { oi: 100 }, pe: { oi: 1000 } },
    ] as unknown as OptionStrike[]
    expect(calculateMaxPain(chain)).toBe(25400)
  })

  it('computes DTE days', () => {
    const now = 1_700_000_000_000
    expect(calculateDteDays(1_700_000_000 + 86400 * 5, now)).toBe(5)
    expect(calculateDteDays(1_700_000_000 - 10, now)).toBe(0)
  })
})
