import { describe, expect, it } from 'vitest'
import type { StrikeProfileCell } from '@/api/strike-profile'
import { analyzeGexProfile, buildSnapshotMap, detectIndexFromSymbol } from './gexSignal'

function makeCell(ceGex: number, peGex: number, dex = 0, ceChgOi = 0, peChgOi = 0): StrikeProfileCell {
  return {
    ce_oi: 1000,
    pe_oi: 1000,
    ce_chg_oi: ceChgOi,
    pe_chg_oi: peChgOi,
    ce_gex: ceGex,
    pe_gex: peGex,
    ce_dex: dex,
    pe_dex: 0,
    gex: ceGex + peGex,
    dex,
    unpriced: false,
  }
}

describe('detectIndexFromSymbol', () => {
  it('maps NIFTY, BANKNIFTY, and SENSEX variants to their F&O exchanges', () => {
    expect(detectIndexFromSymbol('NIFTY')).toEqual({ exchange: 'NFO', underlying: 'NIFTY' })
    expect(detectIndexFromSymbol('NIFTY29DEC2625400CE')).toEqual({
      exchange: 'NFO',
      underlying: 'NIFTY',
    })
    expect(detectIndexFromSymbol('BANKNIFTY')).toEqual({ exchange: 'NFO', underlying: 'BANKNIFTY' })
    expect(detectIndexFromSymbol('SENSEX')).toEqual({ exchange: 'BFO', underlying: 'SENSEX' })
    expect(detectIndexFromSymbol('FINNIFTY')).toBeNull()
    expect(detectIndexFromSymbol(null)).toBeNull()
  })
})

describe('analyzeGexProfile', () => {
  it('identifies STRONG_BUY and magnet strike when Call GEX is >= 2x Put GEX and DEX is positive', () => {
    const strikes = [25300, 25400, 25500]
    const cells = [makeCell(1.0, -0.5, 5), makeCell(2.0, -1.0, 10), makeCell(5.0, -0.5, 15)]

    const result = analyzeGexProfile({
      strikes,
      cells,
      spot: 25380,
      flip: 25350,
      callWall: 25500,
      putWall: 25400,
    })

    expect(result.dominantSide).toBe('CALL')
    expect(result.isTwoToOne).toBe(true)
    expect(result.regime).toBe('RANGE_BOUND')
    expect(result.magnetStrike).toBe(25500)
    expect(result.signal).toBe('STRONG_BUY')
    expect(result.rows.map((r) => r.strike)).toEqual([25500, 25400, 25300])
  })

  it('identifies STRONG_SELL and TRENDING regime when Spot < Flip and Put GEX dominates >= 2x', () => {
    const strikes = [25200, 25300, 25400]
    const cells = [makeCell(0.5, -6.0, -20), makeCell(0.5, -2.0, -10), makeCell(1.0, -0.5, -5)]

    const result = analyzeGexProfile({
      strikes,
      cells,
      spot: 25320,
      flip: 25380,
      callWall: 25400,
      putWall: 25200,
    })

    expect(result.dominantSide).toBe('PUT')
    expect(result.isTwoToOne).toBe(true)
    expect(result.regime).toBe('TRENDING')
    expect(result.magnetStrike).toBe(25200)
    expect(result.signal).toBe('STRONG_SELL')
  })

  it('flags an outgrowing strike above Call Wall when it grows faster than Call Wall', () => {
    const strikes = [25400, 25500, 25600]
    const prevCells = [makeCell(1.0, -0.5), makeCell(4.0, -0.5), makeCell(1.5, -0.5)]
    const prev = analyzeGexProfile({
      strikes,
      cells: prevCells,
      spot: 25420,
      flip: 25400,
      callWall: 25500,
      putWall: 25400,
    })

    const nextCells = [makeCell(1.0, -0.5), makeCell(4.2, -0.5), makeCell(3.5, -0.5)]
    const next = analyzeGexProfile({
      strikes,
      cells: nextCells,
      spot: 25420,
      flip: 25400,
      callWall: 25500,
      putWall: 25400,
      prevSnapshot: buildSnapshotMap(prev.rows),
    })

    expect(next.outgrowingStrike).toBe(25600)
    expect(next.magnetStrike).toBe(25600)
    expect(next.rows.find((r) => r.strike === 25600)?.isOutgrowing).toBe(true)
  })
})
