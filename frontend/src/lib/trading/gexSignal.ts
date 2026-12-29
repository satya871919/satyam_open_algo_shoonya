import type { StrikeProfileCell } from '@/api/strike-profile'

export type DominantSide = 'CALL' | 'PUT' | 'BALANCED'
export type MarketRegime = 'TRENDING' | 'RANGE_BOUND' | 'UNKNOWN'
export type TradeSignal = 'STRONG_BUY' | 'BUY' | 'NO_TRADE' | 'SELL' | 'STRONG_SELL'

export interface GexStrikeRow {
  strike: number
  callGex: number
  putGexAbs: number
  netGex: number
  dex: number
  ceOi: number
  peOi: number
  ceChgOi: number
  peChgOi: number
  isCallWall: boolean
  isPutWall: boolean
  isMagnet: boolean
  isOutgrowing: boolean
}

export interface GexAnalysis {
  spot: number
  flip: number | null
  callWall: number | null
  putWall: number | null
  magnetStrike: number | null
  outgrowingStrike: number | null
  totalCallGex: number
  totalPutGexAbs: number
  netGex: number
  totalCallDex: number
  totalPutDex: number
  netDex: number
  totalCeChgOi: number
  totalPeChgOi: number
  flowNetGex: number
  flowNetDex: number
  callWallChgOi: number | null
  putWallChgOi: number | null
  dominantSide: DominantSide
  dominanceRatio: number
  isTwoToOne: boolean
  regime: MarketRegime
  signal: TradeSignal
  signalReason: string
  rows: GexStrikeRow[]
}

export interface GexSnapshotMap {
  callGex: Record<number, number>
  putGexAbs: Record<number, number>
}

export interface IndexSelection {
  exchange: 'NFO' | 'BFO'
  underlying: 'NIFTY' | 'BANKNIFTY' | 'SENSEX'
}

/**
 * Infer NIFTY, BANKNIFTY, or SENSEX from an active chart symbol (spot, futures, or option).
 */
export function detectIndexFromSymbol(symbol: string | null | undefined): IndexSelection | null {
  if (!symbol) return null
  const upper = symbol.toUpperCase()
  if (upper.includes('BANKNIFTY')) return { exchange: 'NFO', underlying: 'BANKNIFTY' }
  if (upper.includes('SENSEX')) return { exchange: 'BFO', underlying: 'SENSEX' }
  if (upper.includes('NIFTY') && !upper.includes('FINNIFTY') && !upper.includes('MIDCPNIFTY')) {
    return { exchange: 'NFO', underlying: 'NIFTY' }
  }
  return null
}

/**
 * Compute ASND-style GEX + DEX analysis and 3-step intraday trade qualifier
 * from a single expiry's Strike Profile data.
 */
export function analyzeGexProfile(params: {
  strikes: number[]
  cells: (StrikeProfileCell | null)[]
  spot: number
  flip: number | null
  callWall: number | null
  putWall: number | null
  prevSnapshot?: GexSnapshotMap | null
}): GexAnalysis {
  const { strikes, cells, spot, flip, callWall, putWall, prevSnapshot } = params

  let totalCallGex = 0
  let totalPutGexAbs = 0
  let totalCallDex = 0
  let totalPutDex = 0
  let totalCeChgOi = 0
  let totalPeChgOi = 0
  let flowNetGex = 0
  let flowNetDex = 0

  const rawRows: Array<{
    strike: number
    callGex: number
    putGexAbs: number
    netGex: number
    dex: number
    ceOi: number
    peOi: number
    ceChgOi: number
    peChgOi: number
  }> = []

  for (let i = 0; i < strikes.length; i++) {
    const strike = strikes[i]
    const cell = cells[i]
    if (!cell) continue

    const callGex = Math.max(0, cell.ce_gex || 0)
    const putGexAbs = Math.abs(cell.pe_gex || 0)
    const netGex = cell.gex ?? callGex - putGexAbs
    const dex = cell.dex || 0
    const ceChgOi = cell.ce_chg_oi || 0
    const peChgOi = cell.pe_chg_oi || 0

    totalCallGex += callGex
    totalPutGexAbs += putGexAbs
    totalCallDex += cell.ce_dex || 0
    totalPutDex += cell.pe_dex || 0
    totalCeChgOi += ceChgOi
    totalPeChgOi += peChgOi

    const ceRatio = cell.ce_oi > 0 ? ceChgOi / cell.ce_oi : 0
    const peRatio = cell.pe_oi > 0 ? peChgOi / cell.pe_oi : 0
    flowNetGex += callGex * ceRatio - putGexAbs * peRatio
    flowNetDex += (cell.ce_dex || 0) * ceRatio + (cell.pe_dex || 0) * peRatio

    rawRows.push({
      strike,
      callGex,
      putGexAbs,
      netGex,
      dex,
      ceOi: cell.ce_oi || 0,
      peOi: cell.pe_oi || 0,
      ceChgOi,
      peChgOi,
    })
  }

  const netGex = totalCallGex - totalPutGexAbs
  const netDex = totalCallDex + totalPutDex

  // Step 1: Dominance & ratio (ASND checks ~2:1 dominance)
  let dominantSide: DominantSide = 'BALANCED'
  let dominanceRatio = 1
  if (totalCallGex > 0 && totalPutGexAbs > 0) {
    if (totalCallGex >= totalPutGexAbs) {
      dominanceRatio = totalCallGex / totalPutGexAbs
      if (dominanceRatio >= 1.35) dominantSide = 'CALL'
    } else {
      dominanceRatio = totalPutGexAbs / totalCallGex
      if (dominanceRatio >= 1.35) dominantSide = 'PUT'
    }
  } else if (totalCallGex > 0) {
    dominantSide = 'CALL'
    dominanceRatio = 99
  } else if (totalPutGexAbs > 0) {
    dominantSide = 'PUT'
    dominanceRatio = 99
  }

  const isTwoToOne = dominanceRatio >= 2.0

  // Regime: Spot vs Gamma Flip
  let regime: MarketRegime = 'UNKNOWN'
  if (flip !== null && Number.isFinite(flip) && spot > 0) {
    regime = spot < flip ? 'TRENDING' : 'RANGE_BOUND'
  }

  // Detect outgrowing strike beyond the current wall (if previous snapshot exists)
  let outgrowingStrike: number | null = null
  if (prevSnapshot) {
    if (dominantSide === 'CALL' && callWall !== null) {
      const wallGrowth =
        (rawRows.find((r) => r.strike === callWall)?.callGex ?? 0) -
        (prevSnapshot.callGex[callWall] ?? 0)
      let bestGrowth = Math.max(0, wallGrowth)
      for (const r of rawRows) {
        if (r.strike > callWall) {
          const growth = r.callGex - (prevSnapshot.callGex[r.strike] ?? r.callGex)
          if (growth > bestGrowth && growth > 0.05) {
            bestGrowth = growth
            outgrowingStrike = r.strike
          }
        }
      }
    } else if (dominantSide === 'PUT' && putWall !== null) {
      const wallGrowth =
        (rawRows.find((r) => r.strike === putWall)?.putGexAbs ?? 0) -
        (prevSnapshot.putGexAbs[putWall] ?? 0)
      let bestGrowth = Math.max(0, wallGrowth)
      for (const r of rawRows) {
        if (r.strike < putWall) {
          const growth = r.putGexAbs - (prevSnapshot.putGexAbs[r.strike] ?? r.putGexAbs)
          if (growth > bestGrowth && growth > 0.05) {
            bestGrowth = growth
            outgrowingStrike = r.strike
          }
        }
      }
    }
  }

  // Step 2: Magnet / Target = biggest unreached strike on the dominant side (or outgrowing strike)
  let magnetStrike: number | null = outgrowingStrike
  if (magnetStrike === null) {
    if (dominantSide === 'CALL') {
      let bestVal = -1
      for (const r of rawRows) {
        if (r.strike > spot && r.callGex > bestVal) {
          bestVal = r.callGex
          magnetStrike = r.strike
        }
      }
      if (magnetStrike === null) magnetStrike = callWall
    } else if (dominantSide === 'PUT') {
      let bestVal = -1
      for (const r of rawRows) {
        if (r.strike < spot && r.putGexAbs > bestVal) {
          bestVal = r.putGexAbs
          magnetStrike = r.strike
        }
      }
      if (magnetStrike === null) magnetStrike = putWall
    }
  }

  // Step 3: Intraday Trade Signal (combining GEX dominance, Flip regime, and DEX tilt)
  let signal: TradeSignal = 'NO_TRADE'
  let signalReason = 'Balanced GEX — wait for clear dominance or Flip breakout'

  if (dominantSide === 'CALL') {
    if (isTwoToOne && (netDex > 0 || regime === 'TRENDING')) {
      signal = 'STRONG_BUY'
      signalReason = `Call GEX ${dominanceRatio.toFixed(1)}x dominant${magnetStrike ? ` -> Target ${magnetStrike}` : ''}`
    } else {
      signal = 'BUY'
      signalReason = `Call-tilted (${dominanceRatio.toFixed(1)}x)${regime === 'RANGE_BOUND' ? ' · Positive Gamma (buy dips)' : ''}`
    }
  } else if (dominantSide === 'PUT') {
    if (isTwoToOne && (netDex < 0 || regime === 'TRENDING')) {
      signal = 'STRONG_SELL'
      signalReason = `Put GEX ${dominanceRatio.toFixed(1)}x dominant${magnetStrike ? ` -> Target ${magnetStrike}` : ''}`
    } else {
      signal = 'SELL'
      signalReason = `Put-tilted (${dominanceRatio.toFixed(1)}x)${regime === 'RANGE_BOUND' ? ' · Positive Gamma (sell rallies)' : ''}`
    }
  }

  // Sort rows highest strike first (top-to-bottom like option chain & ASND)
  const rows: GexStrikeRow[] = rawRows
    .slice()
    .sort((a, b) => b.strike - a.strike)
    .map((r) => ({
      ...r,
      isCallWall: callWall !== null && r.strike === callWall,
      isPutWall: putWall !== null && r.strike === putWall,
      isMagnet: magnetStrike !== null && r.strike === magnetStrike,
      isOutgrowing: outgrowingStrike !== null && r.strike === outgrowingStrike,
    }))

  const callWallChgOi =
    callWall !== null ? (rawRows.find((r) => r.strike === callWall)?.ceChgOi ?? null) : null
  const putWallChgOi =
    putWall !== null ? (rawRows.find((r) => r.strike === putWall)?.peChgOi ?? null) : null

  return {
    spot,
    flip,
    callWall,
    putWall,
    magnetStrike,
    outgrowingStrike,
    totalCallGex,
    totalPutGexAbs,
    netGex,
    totalCallDex,
    totalPutDex,
    netDex,
    totalCeChgOi,
    totalPeChgOi,
    flowNetGex,
    flowNetDex,
    callWallChgOi,
    putWallChgOi,
    dominantSide,
    dominanceRatio,
    isTwoToOne,
    regime,
    signal,
    signalReason,
    rows,
  }
}

export function buildSnapshotMap(rows: GexStrikeRow[]): GexSnapshotMap {
  const callGex: Record<number, number> = {}
  const putGexAbs: Record<number, number> = {}
  for (const r of rows) {
    callGex[r.strike] = r.callGex
    putGexAbs[r.strike] = r.putGexAbs
  }
  return { callGex, putGexAbs }
}
