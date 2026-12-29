/**
 * OrderFlow HVN + Heavy Absorption Pro (Hybrid: Live Bid/Ask + OHLCV Fallback)
 *
 * Works on any timeframe (1m, 3m, 5m, 15m, etc.) on the /trading chart:
 * - Live Bid/Ask Mode: Polls /api/market-lab/sm/tick-orderflow when live
 *   Shoonya MODE_DEPTH ticks are streaming for the symbol.
 * - OHLCV Fallback Mode: Automatically computes HVN Profile, POC, VWAP,
 *   Volume Delta, and Heavy Absorption from chart bars for historical candles
 *   or when live ticks are unavailable.
 */

const HVN_STRONG_COLOR = '#f59e0b'
const HVN_NORMAL_COLOR = '#64748b'
const IMB_COLOR = '#f59e0b'
const BUY_COLOR = '#00c853'
const SELL_COLOR = '#ff1744'

function fmtVol(v) {
  const abs = Math.abs(v)
  const sign = v < 0 ? '-' : ''
  if (abs >= 1e7) return `${sign}${(abs / 1e7).toFixed(2)}Cr`
  if (abs >= 1e5) return `${sign}${(abs / 1e5).toFixed(2)}L`
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`
  return `${sign}${Math.round(abs)}`
}

function markerPad(bars) {
  let sum = 0
  let count = 0
  for (let i = Math.max(0, bars.length - 80); i < bars.length; i++) {
    const r = bars[i].high - bars[i].low
    if (Number.isFinite(r) && r > 0) {
      sum += r
      count++
    }
  }
  const mean = count > 0 ? sum / count : 0
  const last = bars.length > 0 ? Math.abs(bars[bars.length - 1].close) : 0
  return Math.max(mean * 0.55, last * 0.0005)
}

export default function ({ registerIndicator, sma, zonedDayIndex, DEFAULT_TIMEZONE }) {
  // Non-blocking background cache for live Shoonya Bid/Ask snapshots
  const liveCache = {
    key: '',
    lastFetchMs: 0,
    inflight: false,
    data: null,
  }

  function inferTimeframeSec(bars) {
    if (bars.length < 2) return 60
    const diffs = []
    for (let i = Math.max(1, bars.length - 10); i < bars.length; i++) {
      const d = Number(bars[i].time) - Number(bars[i - 1].time)
      if (Number.isFinite(d) && d >= 5 && d <= 86400) diffs.push(d)
    }
    if (diffs.length === 0) return 60
    diffs.sort((a, b) => a - b)
    return diffs[Math.floor(diffs.length / 2)]
  }

  function maybeRefreshLive(symbol, tfSec) {
    const sym = String(symbol || '').trim().toUpperCase()
    if (!sym || typeof fetch !== 'function') return
    const key = `${sym}:${tfSec}`
    const now = Date.now()
    if (liveCache.key === key && now - liveCache.lastFetchMs < 2000) return
    if (liveCache.inflight) return

    liveCache.key = key
    liveCache.lastFetchMs = now
    liveCache.inflight = true

    const url = `/api/market-lab/sm/tick-orderflow?symbol=${encodeURIComponent(sym)}&tf=${tfSec}`
    fetch(url, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (json && json.mode === 'LIVE_BID_ASK') {
          liveCache.data = json
        } else if (liveCache.key === key) {
          liveCache.data = null
        }
      })
      .catch(() => {})
      .finally(() => {
        liveCache.inflight = false
      })
  }

  function computeOrderFlow(bars, settings) {
    const n = bars.length
    const vwapArr = new Array(n).fill(null)
    const pocArr = new Array(n).fill(null)
    const vahArr = new Array(n).fill(null)
    const valArr = new Array(n).fill(null)
    const barCols = new Array(n).fill(null)

    if (n === 0) {
      return {
        vwapArr,
        pocArr,
        vahArr,
        valArr,
        barCols,
        hvnZones: [],
        absorptions: [],
        signals: [],
        summary: {
          mode: 'OHLCV',
          buyPct: 50,
          cvd: 0,
          bookImb: 0,
          poc: null,
          vwap: null,
          score: 0,
        },
      }
    }

    const tfSec = inferTimeframeSec(bars)
    if (settings.liveSymbol) {
      maybeRefreshLive(settings.liveSymbol, tfSec)
    }

    const lookback = Math.max(20, Math.min(n, Math.floor(Number(settings.profileBars ?? 150))))
    const bins = Math.max(12, Math.min(80, Math.floor(Number(settings.profileBins ?? 44))))
    const absMult = Math.max(1.1, Number(settings.absMult ?? 1.35))
    const maxHvn = Math.max(1, Math.min(12, Math.floor(Number(settings.maxHvn ?? 6))))

    const hasRealVol = bars.some((b) => Number.isFinite(b.volume) && b.volume > 0)
    const effVol = new Array(n).fill(0)
    const buyVol = new Array(n).fill(0)
    const sellVol = new Array(n).fill(0)
    const deltaArr = new Array(n).fill(0)

    let cumPV = 0
    let cumV = 0
    let cvd = 0
    let prevDay = null

    for (let i = 0; i < n; i++) {
      const b = bars[i]
      if (typeof zonedDayIndex === 'function') {
        const day = zonedDayIndex(b.time, DEFAULT_TIMEZONE || 'Asia/Kolkata')
        if (prevDay !== null && day !== prevDay) {
          cumPV = 0
          cumV = 0
          cvd = 0
        }
        prevDay = day
      }
      const range = Math.max(b.high - b.low, 1e-6)
      const body = Math.abs(b.close - b.open)
      const v = hasRealVol
        ? Math.max(0, Number(b.volume || 0))
        : Math.round(Math.max(range, 2 * range - body) * 100)
      effVol[i] = v

      const buyRatio = Math.max(0.05, Math.min(0.95, (b.close - b.low) / range))
      const bv = v * buyRatio
      const sv = v * (1 - buyRatio)
      buyVol[i] = bv
      sellVol[i] = sv
      deltaArr[i] = bv - sv
      cvd += deltaArr[i]

      const tp = (b.high + b.low + b.close) / 3
      cumPV += tp * v
      cumV += v
      vwapArr[i] = cumV > 0 ? cumPV / cumV : b.close
    }

    const avgVol = sma(effVol, Math.min(20, n))

    // Group bars by trading day so EVERY day on the chart gets its own HVN Profile, POC, VAH, VAL
    const daySegments = []
    let segStart = 0
    let curDay = typeof zonedDayIndex === 'function' ? zonedDayIndex(bars[0].time, DEFAULT_TIMEZONE || 'Asia/Kolkata') : 0
    for (let i = 1; i < n; i++) {
      const d = typeof zonedDayIndex === 'function' ? zonedDayIndex(bars[i].time, DEFAULT_TIMEZONE || 'Asia/Kolkata') : 0
      if (d !== curDay) {
        daySegments.push([segStart, i])
        segStart = i
        curDay = d
      }
    }
    daySegments.push([segStart, n])

    let lastPocPrice = null
    let lastStep = 0.5
    let allHvnZones = []

    for (let sIdx = 0; sIdx < daySegments.length; sIdx++) {
      const [dStart, dEnd] = daySegments[sIdx]
      const segStartIdx = Math.max(dStart, dEnd - lookback)
      let lo = Infinity
      let hi = -Infinity
      for (let i = segStartIdx; i < dEnd; i++) {
        if (bars[i].low < lo) lo = bars[i].low
        if (bars[i].high > hi) hi = bars[i].high
      }
      if (!Number.isFinite(lo) || hi <= lo) {
        hi = lo + Math.max(0.05, Math.abs(lo) * 0.001)
      }
      const step = (hi - lo) / bins
      const binBuy = new Array(bins).fill(0)
      const binSell = new Array(bins).fill(0)

      for (let i = segStartIdx; i < dEnd; i++) {
        const b = bars[i]
        const bStart = Math.max(0, Math.min(bins - 1, Math.floor((b.low - lo) / step)))
        const bEnd = Math.max(0, Math.min(bins - 1, Math.floor((b.high - lo) / step)))
        const cnt = Math.max(1, bEnd - bStart + 1)
        for (let k = bStart; k <= bEnd; k++) {
          binBuy[k] += buyVol[i] / cnt
          binSell[k] += sellVol[i] / cnt
        }
      }

      const binTotal = binBuy.map((bv, k) => bv + binSell[k])
      let pocBin = 0
      for (let k = 1; k < bins; k++) {
        if (binTotal[k] > binTotal[pocBin]) pocBin = k
      }
      const pocPrice = lo + (pocBin + 0.5) * step
      const grandTotal = binTotal.reduce((a, b) => a + b, 0)

      // 70% Value Area (VAH / VAL) around POC
      const targetVA = grandTotal * 0.7
      let vaSum = binTotal[pocBin]
      let lBin = pocBin
      let rBin = pocBin
      while (vaSum < targetVA && (lBin > 0 || rBin < bins - 1)) {
        const lv = lBin > 0 ? binTotal[lBin - 1] : -1
        const rv = rBin < bins - 1 ? binTotal[rBin + 1] : -1
        if (lv >= rv) {
          lBin--
          vaSum += binTotal[lBin]
        } else {
          rBin++
          vaSum += binTotal[rBin]
        }
      }
      const valPrice = lo + lBin * step
      const vahPrice = lo + (rBin + 1) * step

      for (let i = dStart; i < dEnd; i++) {
        pocArr[i] = pocPrice
        vahArr[i] = vahPrice
        valArr[i] = valPrice
      }

      const avgBinVol = grandTotal / bins
      const rawPeaks = []
      for (let k = 0; k < bins; k++) {
        if (binTotal[k] <= 0 || binTotal[k] < avgBinVol * 0.65) continue
        const prevV = k > 0 ? binTotal[k - 1] : 0
        const nextV = k < bins - 1 ? binTotal[k + 1] : 0
        if (binTotal[k] < prevV || binTotal[k] < nextV) continue
        const tot = binTotal[k]
        const domPct = tot > 0 ? Math.round((Math.max(binBuy[k], binSell[k]) / tot) * 100) : 50
        const mid = lo + (k + 0.5) * step
        const halfH = step * 0.42
        rawPeaks.push({
          bin: k,
          startIdx: dStart,
          endIdx: dEnd - 1,
          low: mid - halfH,
          high: mid + halfH,
          mid,
          volume: tot,
          dominancePct: domPct,
          bias: binBuy[k] >= binSell[k] ? 'buy' : 'sell',
          isStrongest: false,
        })
      }
      rawPeaks.sort((a, b) => b.volume - a.volume)
      const segHvns = []
      for (const pk of rawPeaks) {
        if (segHvns.some((z) => Math.abs(z.bin - pk.bin) < 3)) continue
        segHvns.push(pk)
        if (segHvns.length >= maxHvn) break
      }
      if (segHvns.length < Math.min(3, maxHvn)) {
        const sortedBins = binTotal
          .map((tot, k) => ({ k, tot }))
          .filter((x) => x.tot > 0)
          .sort((a, b) => b.tot - a.tot)
        for (const item of sortedBins) {
          if (segHvns.some((z) => Math.abs(z.bin - item.k) < 3)) continue
          const domPct = Math.round(
            (Math.max(binBuy[item.k], binSell[item.k]) / item.tot) * 100
          )
          const mid = lo + (item.k + 0.5) * step
          const halfH = step * 0.42
          segHvns.push({
            bin: item.k,
            startIdx: dStart,
            endIdx: dEnd - 1,
            low: mid - halfH,
            high: mid + halfH,
            mid,
            volume: item.tot,
            dominancePct: domPct,
            bias: binBuy[item.k] >= binSell[item.k] ? 'buy' : 'sell',
            isStrongest: false,
          })
          if (segHvns.length >= maxHvn) break
        }
      }
      if (segHvns.length > 0) segHvns[0].isStrongest = true
      if (sIdx >= daySegments.length - 3) {
        allHvnZones = allHvnZones.concat(segHvns)
      }
      if (sIdx === daySegments.length - 1) {
        lastPocPrice = pocPrice
        lastStep = step
      }
    }

    // Scan Heavy Absorption & Swing Reversal Flips across ALL bars on the chart
    // Accuracy rules:
    // 1. 10-bar swing high/low filter so sideways chop does not trigger false flips
    // 2. Single-bar rejection wick (absorption) at HVN/VA/VWAP or 10-bar swing extremes
    // 3. 2-bar engulfing/sweep flip OR exhaustion-reversal at 10-bar swing extremes (catches V-turns)
    // 4. 4-bar same-side cooldown to prevent duplicate bubbles on the same turn
    const absorptions = []
    const signals = []
    const onlyAtZones = settings.onlyAtZones !== false
    let lastBullIdx = -10
    let lastBearIdx = -10
    for (let i = 20; i < n; i++) {
      const b = bars[i]
      const prev = bars[i - 1]
      const avgV = avgVol[i] || 0
      if (avgV <= 0) continue

      const rng = Math.max(b.high - b.low, 1e-6)
      const prevRng = Math.max(prev.high - prev.low, 1e-6)
      let sumRng = 0
      for (let j = i - 10; j < i; j++) sumRng += Math.max(bars[j].high - bars[j].low, 1e-6)
      const avgRng = sumRng / 10

      const body = Math.abs(b.close - b.open)
      const bodyRatio = body / rng
      const closePos = (b.close - b.low) / rng
      const lowerWick = Math.min(b.open, b.close) - b.low
      const upperWick = b.high - Math.max(b.open, b.close)

      let winHigh = -Infinity
      let winLow = Infinity
      for (let j = Math.max(0, i - 10); j <= i; j++) {
        if (bars[j].high > winHigh) winHigh = bars[j].high
        if (bars[j].low < winLow) winLow = bars[j].low
      }
      const prev2 = bars[i - 2]
      const isSwingHigh = b.high >= winHigh || prev.high >= winHigh || prev2.high >= winHigh
      const isSwingLow = b.low <= winLow || prev.low <= winLow || prev2.low <= winLow

      const nearHvn = allHvnZones.some(
        (z) => i >= z.startIdx && i <= z.endIdx && b.low <= z.high + lastStep * 1.4 && b.high >= z.low - lastStep * 1.4
      )
      const nearVA =
        (vahArr[i] != null && Math.abs(b.high - vahArr[i]) <= lastStep * 1.4) ||
        (valArr[i] != null && Math.abs(b.low - valArr[i]) <= lastStep * 1.4)
      const nearVwap =
        vwapArr[i] != null && b.low <= vwapArr[i] + lastStep * 0.9 && b.high >= vwapArr[i] - lastStep * 0.9
      const atKeyZone = nearHvn || nearVA || nearVwap

      if (onlyAtZones && !atKeyZone && !isSwingHigh && !isSwingLow) continue

      const hasAbsVol = effVol[i] >= avgV * absMult
      const hasFlipVol = effVol[i] >= avgV * Math.max(0.85, absMult * 0.8) || effVol[i - 1] >= avgV * absMult

      const bullAbs =
        hasAbsVol &&
        (atKeyZone || isSwingLow) &&
        lowerWick >= rng * 0.3 &&
        lowerWick > upperWick * 1.15 &&
        bodyRatio <= 0.6 &&
        closePos >= 0.45
      const bearAbs =
        hasAbsVol &&
        (atKeyZone || isSwingHigh) &&
        upperWick >= rng * 0.3 &&
        upperWick > lowerWick * 1.15 &&
        bodyRatio <= 0.6 &&
        closePos <= 0.55

      // Mathematical Absorption + Reversal Flip Score (0-100) at 10-bar swing extremes
      // Combines: (1) Volume/Effort Ratio, (2) Wick Rejection + Close Position,
      // (3) Body Displacement + Reclaim of previous bar, (4) HVN/VA/VWAP Confluence.
      const prevMid = (prev.open + prev.close) * 0.5
      const prevBody = Math.max(Math.abs(prev.close - prev.open), 1e-6)
      const peakVolRatio = Math.max(effVol[i], effVol[i - 1]) / avgV
      const volPts = Math.min(30, Math.max(0, (peakVolRatio - 0.7) * 32))
      const bodyNorm = Math.min(1.5, body / Math.max(avgRng, 1e-6))
      const zonePts = atKeyZone ? 15 : 0

      let bullFlipScore = 0
      if (isSwingLow && prev.close < prev.open && b.close > b.open && body >= avgRng * 0.3) {
        const wickShare = lowerWick / rng
        const rejPts = Math.min(30, (wickShare * 0.45 + closePos * 0.55) * 36)
        const reclaim = Math.max(0, Math.min(1.2, (b.close - prev.close) / prevBody))
        const dispPts = Math.min(25, bodyNorm * 14 + reclaim * 10)
        bullFlipScore = Math.round(volPts + rejPts + dispPts + zonePts)
      }

      let bearFlipScore = 0
      if (isSwingHigh && prev.close > prev.open && b.close < b.open && body >= avgRng * 0.3) {
        const wickShare = upperWick / rng
        const closeLow = 1 - closePos
        const rejPts = Math.min(30, (wickShare * 0.45 + closeLow * 0.55) * 36)
        const reclaim = Math.max(0, Math.min(1.2, (prev.close - b.close) / prevBody))
        const dispPts = Math.min(25, bodyNorm * 14 + reclaim * 10)
        bearFlipScore = Math.round(volPts + rejPts + dispPts + zonePts)
      }

      const bullFlip = bullFlipScore >= 52
      const bearFlip = bearFlipScore >= 52

      if ((bullAbs || bullFlip) && i - lastBullIdx >= 5) {
        lastBullIdx = i
        absorptions.push({ index: i, side: 'bullish', price: b.low, vol: effVol[i], nearHvn: atKeyZone })
        if (bullFlip) {
          signals.push({ index: i, side: 'buy', label: `↻ FLIP ${bullFlipScore}%` })
        }
      } else if ((bearAbs || bearFlip) && i - lastBearIdx >= 5) {
        lastBearIdx = i
        absorptions.push({ index: i, side: 'bearish', price: b.high, vol: effVol[i], nearHvn: atKeyZone })
        if (bearFlip) {
          signals.push({ index: i, side: 'sell', label: `↻ FLIP ${bearFlipScore}%` })
        }
      }
    }

    // Merge Live Shoonya Bid/Ask data if active for this symbol
    let mode = hasRealVol ? 'OHLCV' : 'SYNTH'
    let totalBuy = 0
    let totalSell = 0
    const [lastDayStart] = daySegments[daySegments.length - 1]
    for (let i = lastDayStart; i < n; i++) {
      totalBuy += buyVol[i]
      totalSell += sellVol[i]
    }
    let buyPct = totalBuy + totalSell > 0 ? (100 * totalBuy) / (totalBuy + totalSell) : 50
    let bookImb = 0
    let finalPoc = lastPocPrice
    let finalVwap = vwapArr[n - 1]
    let finalCvd = cvd
    let score = 0

    const live = liveCache.data
    if (
      live &&
      settings.liveSymbol &&
      live.symbol &&
      live.symbol.toUpperCase() === String(settings.liveSymbol).trim().toUpperCase() &&
      live.tick_count > 0
    ) {
      mode = `LIVE (${live.tick_count}t)`
      if (Array.isArray(live.hvn_zones) && live.hvn_zones.length > 0) {
        allHvnZones = live.hvn_zones.slice(0, maxHvn).map((z, idx) => ({
          startIdx: lastDayStart,
          endIdx: n - 1,
          low: z.low,
          high: z.high,
          mid: z.price,
          volume: z.volume,
          dominancePct: z.dominance_pct,
          bias: z.bias,
          isStrongest: idx === 0,
        }))
      }
      if (live.summary) {
        buyPct = live.summary.buy_pct ?? buyPct
        finalCvd = live.summary.cvd ?? finalCvd
        bookImb = live.summary.book_imb ?? 0
        if (live.summary.poc != null) finalPoc = live.summary.poc
        if (live.summary.vwap != null) finalVwap = live.summary.vwap
        score = live.summary.score ?? 0
      }
    } else {
      const lastClose = bars[n - 1].close
      let checks = 0
      if (finalVwap != null && lastClose > finalVwap) checks++
      if (finalPoc != null && lastClose > finalPoc) checks++
      if (buyPct > 50) checks++
      if (finalCvd > 0) checks++
      if (signals.length > 0 && signals[signals.length - 1].side === 'buy') checks++
      score = Math.round((checks / 5) * 100)
    }

    return {
      vwapArr,
      pocArr,
      vahArr,
      valArr,
      barCols,
      hvnZones: allHvnZones,
      absorptions,
      signals,
      summary: {
        mode,
        buyPct,
        cvd: finalCvd,
        bookImb,
        poc: finalPoc,
        vwap: finalVwap,
        score,
      },
    }
  }

  registerIndicator({
    id: 'oa-orderflow-hvn-absorption',
    name: 'OrderFlow HVN + Absorption Pro',
    category: 'Custom',
    placement: 'onchart',
    inputs: [
      { key: 'liveSymbol', type: 'text', label: 'Live Shoonya Symbol (Optional)', default: '' },
      { key: 'profileBars', type: 'number', label: 'HVN Lookback Bars', default: 150, min: 20, max: 1000 },
      { key: 'profileBins', type: 'number', label: 'HVN Price Bins', default: 44, min: 12, max: 80 },
      { key: 'maxHvn', type: 'number', label: 'Max HVN Zones', default: 6, min: 1, max: 12 },
      { key: 'absMult', type: 'number', label: 'Absorption Vol Mult', default: 1.35, min: 1.1, max: 5.0, step: 0.05 },
      { key: 'onlyAtZones', type: 'boolean', label: 'Only At HVN / VA / VWAP (High Accuracy)', default: true },
      { key: 'showHvn', type: 'boolean', label: 'Show HVN Zones', default: true },
      { key: 'showSignals', type: 'boolean', label: 'Show Absorption Signals', default: true },
      { key: 'showTable', type: 'boolean', label: 'Show OrderFlow Table', default: true },
    ],
    plots: [
      {
        key: 'vwap',
        type: 'line',
        title: 'VWAP',
        style: { color: '#38bdf8', lineWidth: 2 },
      },
      {
        key: 'poc',
        type: 'line',
        title: 'POC',
        style: { color: IMB_COLOR, lineWidth: 1 },
      },
      {
        key: 'vah',
        type: 'line',
        title: 'VAH',
        style: { color: '#94a3b8', lineWidth: 1, lineStyle: 2 },
      },
      {
        key: 'val',
        type: 'line',
        title: 'VAL',
        style: { color: '#94a3b8', lineWidth: 1, lineStyle: 2 },
      },
    ],
    calc(bars, settings) {
      const meta = computeOrderFlow(bars, settings)
      return {
        vwap: meta.vwapArr,
        poc: meta.pocArr,
        vah: meta.vahArr,
        val: meta.valArr,
        _meta: meta,
      }
    },
    draws({ bars, values, settings }) {
      if (settings.showHvn === false || bars.length === 0) return []
      const meta = values._meta ?? computeOrderFlow(bars, settings)
      const out = []
      for (const z of meta.hvnZones) {
        const startBar = bars[Math.max(0, Math.min(bars.length - 1, z.startIdx))]
        const endBar = bars[Math.max(0, Math.min(bars.length - 1, z.endIdx ?? bars.length - 1))]
        const isStrongest = Boolean(z.isStrongest)
        const color = isStrongest ? HVN_STRONG_COLOR : HVN_NORMAL_COLOR
        out.push({
          kind: 'box',
          from: { time: startBar.time, price: z.high },
          to: { time: endBar.time, price: z.low },
          color,
          fillColor: color,
          opacity: isStrongest ? 0.22 : 0.15,
          lineWidth: 1,
          text: `${fmtVol(z.volume)} | ${z.dominancePct}%`,
          textColor: '#cbd5e1',
          fontSize: 10,
          textAlign: 'right',
        })
      }
      return out
    },
    barColors({ bars }) {
      return new Array(bars.length).fill(null)
    },
    markers({ bars, values, settings }) {
      if (settings.showSignals === false) return []
      const meta = values._meta ?? computeOrderFlow(bars, settings)
      const pad = markerPad(bars)
      const out = []

      for (const ab of meta.absorptions) {
        const bar = bars[ab.index]
        if (!bar) continue
        const isBull = ab.side === 'bullish'
        out.push({
          time: bar.time,
          position: 'atPrice',
          price: isBull ? bar.low - pad * 0.35 : bar.high + pad * 0.35,
          shape: isBull ? 'labelUp' : 'labelDown',
          size: 'small',
          color: isBull ? BUY_COLOR : SELL_COLOR,
          text: `● ${fmtVol(ab.vol)}`,
        })
      }

      for (const sig of meta.signals) {
        const bar = bars[sig.index]
        if (!bar) continue
        const isBuy = sig.side === 'buy'
        out.push({
          time: bar.time,
          position: 'atPrice',
          price: isBuy ? bar.low - pad * 1.35 : bar.high + pad * 1.35,
          shape: isBuy ? 'labelUp' : 'labelDown',
          size: 'small',
          color: isBuy ? BUY_COLOR : SELL_COLOR,
          text: sig.label,
        })
      }
      return out
    },
    table({ bars, values, settings }) {
      if (settings.showTable === false || bars.length === 0) return null
      const meta = values._meta ?? computeOrderFlow(bars, settings)
      const s = meta.summary
      return {
        rows: [
          [
            { text: 'OrderFlow Pro', bold: true, textColor: '#ffffff' },
            { text: s.mode, textColor: s.mode.startsWith('LIVE') ? BUY_COLOR : '#94a3b8' },
          ],
          [
            { text: 'Buy Share', textColor: '#cbd5e1' },
            { text: `${s.buyPct.toFixed(1)}%`, textColor: s.buyPct >= 50 ? BUY_COLOR : SELL_COLOR },
          ],
          [
            { text: 'CVD', textColor: '#cbd5e1' },
            { text: fmtVol(s.cvd), textColor: s.cvd >= 0 ? BUY_COLOR : SELL_COLOR },
          ],
          [
            { text: 'Book Imb', textColor: '#cbd5e1' },
            { text: `${s.bookImb >= 0 ? '+' : ''}${s.bookImb.toFixed(1)}%`, textColor: s.bookImb >= 0 ? BUY_COLOR : SELL_COLOR },
          ],
          [
            { text: 'POC / VWAP', textColor: '#cbd5e1' },
            {
              text: `${s.poc != null ? s.poc.toFixed(1) : '—'} / ${s.vwap != null ? s.vwap.toFixed(1) : '—'}`,
              textColor: '#f8fafc',
            },
          ],
          [
            { text: 'Setup Score', textColor: '#cbd5e1' },
            { text: `${s.score}/100`, bold: true, textColor: s.score >= 60 ? BUY_COLOR : IMB_COLOR },
          ],
        ],
        options: { position: 'top-right' },
      }
    },
  })
}
