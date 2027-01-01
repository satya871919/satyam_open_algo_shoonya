/**
 * Smart Money Concepts (SMC) — Native OpenAlgo Dashboard Indicator
 *
 * Ported from LuxAlgo's Smart Money Concepts (Pine Script v5) for openalgo-charts:
 * - Real-Time Internal & Swing Market Structure (BOS / CHoCH)
 * - Historical & Present display modes + Colored / Monochrome themes
 * - Internal & Swing Order Blocks with ATR / Cumulative Mean Range volatility filter & mitigation
 * - Strong / Weak Highs & Lows
 * - Equal Highs (EQH) & Equal Lows (EQL)
 * - Fair Value Gaps (FVG) with auto-threshold & mitigation
 * - Previous Daily (PDH/PDL) & Weekly (PWH/PWL) levels
 * - Premium, Equilibrium & Discount Zones
 */

const BULLISH_LEG = 1
const BEARISH_LEG = 0
const BULLISH = 1
const BEARISH = -1

const GREEN = '#089981'
const RED = '#f23645'
const BLUE = '#2157f3'
const GRAY = '#878b94'
const MONO_BULLISH = '#b2b5be'
const MONO_BEARISH = '#5d606b'

function computeATR(bars, period) {
  const n = bars.length
  const atr = new Array(n).fill(0)
  const tr = new Array(n).fill(0)
  let sum = 0
  for (let i = 0; i < n; i++) {
    const b = bars[i]
    const prevClose = i > 0 ? bars[i - 1].close : b.close
    const val = Math.max(
      b.high - b.low,
      Math.abs(b.high - prevClose),
      Math.abs(b.low - prevClose)
    )
    tr[i] = val
    if (i < period) {
      sum += val
      atr[i] = sum / (i + 1)
    } else {
      atr[i] = (atr[i - 1] * (period - 1) + val) / period
    }
  }
  return atr
}

function markerPad(bars) {
  let sum = 0
  let count = 0
  for (let i = Math.max(0, bars.length - 100); i < bars.length; i++) {
    const r = bars[i].high - bars[i].low
    if (Number.isFinite(r) && r > 0) {
      sum += r
      count++
    }
  }
  const mean = count > 0 ? sum / count : 0
  const last = bars.length > 0 ? Math.abs(bars[bars.length - 1].close) : 0
  return Math.max(mean * 0.35, last * 0.0004)
}

function istDayKey(tsSec) {
  const d = new Date((tsSec + 19800) * 1000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

function istWeekKey(tsSec) {
  const d = new Date((tsSec + 19800) * 1000)
  const day = d.getUTCDay()
  const diff = (day === 0 ? -6 : 1) - day
  const mon = new Date(d.getTime() + diff * 86400000)
  return `${mon.getUTCFullYear()}-${String(mon.getUTCMonth() + 1).padStart(2, '0')}-${String(mon.getUTCDate()).padStart(2, '0')}`
}

export default function ({ registerIndicator }) {
  function computeSMC(bars, settings) {
    const n = bars.length
    const emptyRes = {
      lines: [],
      boxes: [],
      markers: [],
      barCols: new Array(n).fill(null),
      eqHighs: [],
      eqLows: [],
      pdh: null,
      pdl: null,
      pwh: null,
      pwl: null,
    }
    if (n < 15) return emptyRes

    const mode = settings.mode || 'Historical'
    const isMono = (settings.style || 'Colored') === 'Monochrome'
    const bullColor = isMono ? MONO_BULLISH : GREEN
    const bearColor = isMono ? MONO_BEARISH : RED
    const showTrend = settings.showTrend === true

    const showInternals = settings.showInternals !== false
    const showInternalBull = settings.showInternalBull || 'All'
    const showInternalBear = settings.showInternalBear || 'All'
    const internalFilterConfluence = settings.internalFilterConfluence === true

    const showStructure = settings.showStructure !== false
    const showSwingBull = settings.showSwingBull || 'All'
    const showSwingBear = settings.showSwingBear || 'All'
    const swingsLength = Math.max(10, Math.floor(Number(settings.swingsLength ?? 50)))
    const showHighLowSwings = settings.showHighLowSwings !== false

    const showInternalOB = settings.showInternalOrderBlocks !== false
    const internalOBSize = Math.max(1, Math.min(20, Math.floor(Number(settings.internalOrderBlocksSize ?? 5))))
    const showSwingOB = settings.showSwingOrderBlocks === true
    const swingOBSize = Math.max(1, Math.min(20, Math.floor(Number(settings.swingOrderBlocksSize ?? 5))))
    const obFilter = settings.orderBlockFilter || 'Atr'
    const obMitigation = settings.orderBlockMitigation || 'High/Low'

    const showEQHL = settings.showEqualHighsLows !== false
    const eqLen = Math.max(1, Math.floor(Number(settings.equalHighsLowsLength ?? 3)))
    const eqThresh = Math.max(0, Math.min(0.5, Number(settings.equalHighsLowsThreshold ?? 0.1)))

    const showFVG = settings.showFairValueGaps === true
    const fvgAutoThresh = settings.fairValueGapsThreshold !== false
    const fvgExtend = Math.max(0, Math.floor(Number(settings.fairValueGapsExtend ?? 1)))

    const showDaily = settings.showDailyLevels === true
    const showWeekly = settings.showWeeklyLevels === true
    const showZones = settings.showPremiumDiscountZones === true

    const atrArr = computeATR(bars, 200)
    const parsedHighs = new Array(n)
    const parsedLows = new Array(n)
    let cumTR = 0

    for (let i = 0; i < n; i++) {
      const b = bars[i]
      const prevC = i > 0 ? bars[i - 1].close : b.close
      const trVal = Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC))
      cumTR += trVal
      const volMeasure = obFilter === 'Atr' ? atrArr[i] : cumTR / (i + 1)
      const highVolBar = b.high - b.low >= 2 * volMeasure
      parsedHighs[i] = highVolBar ? b.low : b.high
      parsedLows[i] = highVolBar ? b.high : b.low
    }

    const swingHigh = { currentLevel: NaN, lastLevel: NaN, crossed: false, barTime: 0, barIndex: 0 }
    const swingLow = { currentLevel: NaN, lastLevel: NaN, crossed: false, barTime: 0, barIndex: 0 }
    const internalHigh = { currentLevel: NaN, lastLevel: NaN, crossed: false, barTime: 0, barIndex: 0 }
    const internalLow = { currentLevel: NaN, lastLevel: NaN, crossed: false, barTime: 0, barIndex: 0 }
    const eqHigh = { currentLevel: NaN, lastLevel: NaN, crossed: false, barTime: 0, barIndex: 0 }
    const eqLow = { currentLevel: NaN, lastLevel: NaN, crossed: false, barTime: 0, barIndex: 0 }

    const swingTrend = { bias: 0 }
    const internalTrend = { bias: 0 }

    const trailing = {
      top: bars[0].high,
      bottom: bars[0].low,
      lastTopTime: bars[0].time,
      lastBottomTime: bars[0].time,
      barTime: bars[0].time,
      barIndex: 0,
    }

    let swingLegVal = BEARISH_LEG
    let internalLegVal = BEARISH_LEG
    let eqLegVal = BEARISH_LEG

    const internalOBs = []
    const swingOBs = []
    const fvgs = []
    const structureLines = []
    const structureMarkers = []
    const eqLines = []
    const eqMarkers = []
    const barCols = new Array(n).fill(null)

    let cumAbsDelta = 0

    function legAt(i, size, prevLeg) {
      if (i < size) return prevLeg
      const candHigh = bars[i - size].high
      const candLow = bars[i - size].low
      let maxAfter = -Infinity
      let minAfter = Infinity
      for (let k = i - size + 1; k <= i; k++) {
        if (bars[k].high > maxAfter) maxAfter = bars[k].high
        if (bars[k].low < minAfter) minAfter = bars[k].low
      }
      if (candHigh > maxAfter) return BEARISH_LEG
      if (candLow < minAfter) return BULLISH_LEG
      return prevLeg
    }

    function storeOB(pivotIdx, currentIdx, bias, list, maxKeep) {
      if (pivotIdx < 0 || pivotIdx >= currentIdx) return
      let targetIdx = pivotIdx
      if (bias === BEARISH) {
        let best = -Infinity
        for (let k = pivotIdx; k < currentIdx; k++) {
          if (parsedHighs[k] > best) {
            best = parsedHighs[k]
            targetIdx = k
          }
        }
      } else {
        let best = Infinity
        for (let k = pivotIdx; k < currentIdx; k++) {
          if (parsedLows[k] < best) {
            best = parsedLows[k]
            targetIdx = k
          }
        }
      }
      list.unshift({
        barHigh: parsedHighs[targetIdx],
        barLow: parsedLows[targetIdx],
        barTime: bars[targetIdx].time,
        barIndex: targetIdx,
        bias,
      })
      if (list.length > 100) list.pop()
    }

    function mitigateOBs(i, list) {
      const b = bars[i]
      const bearSrc = obMitigation === 'Close' ? b.close : b.high
      const bullSrc = obMitigation === 'Close' ? b.close : b.low
      for (let j = list.length - 1; j >= 0; j--) {
        const ob = list[j]
        if (ob.bias === BEARISH && bearSrc > ob.barHigh) {
          list.splice(j, 1)
        } else if (ob.bias === BULLISH && bullSrc < ob.barLow) {
          list.splice(j, 1)
        }
      }
    }

    let lastInternalBullLine = null
    let lastInternalBullMarker = null
    let lastInternalBearLine = null
    let lastInternalBearMarker = null
    let lastSwingBullLine = null
    let lastSwingBullMarker = null
    let lastSwingBearLine = null
    let lastSwingBearMarker = null

    for (let i = 0; i < n; i++) {
      const b = bars[i]
      const prevClose = i > 0 ? bars[i - 1].close : b.close

      // Trailing strong/weak high/low tracking
      if (b.high > trailing.top) {
        trailing.top = b.high
        trailing.lastTopTime = b.time
      }
      if (b.low < trailing.bottom) {
        trailing.bottom = b.low
        trailing.lastBottomTime = b.time
      }

      // 1) Swing leg & pivots
      const newSwingLeg = legAt(i, swingsLength, swingLegVal)
      if (newSwingLeg !== swingLegVal) {
        const pIdx = i - swingsLength
        if (pIdx >= 0) {
          const pb = bars[pIdx]
          if (newSwingLeg === BULLISH_LEG) {
            swingLow.lastLevel = swingLow.currentLevel
            swingLow.currentLevel = pb.low
            swingLow.crossed = false
            swingLow.barTime = pb.time
            swingLow.barIndex = pIdx
            trailing.bottom = pb.low
            trailing.barTime = pb.time
            trailing.barIndex = pIdx
            trailing.lastBottomTime = pb.time
          } else {
            swingHigh.lastLevel = swingHigh.currentLevel
            swingHigh.currentLevel = pb.high
            swingHigh.crossed = false
            swingHigh.barTime = pb.time
            swingHigh.barIndex = pIdx
            trailing.top = pb.high
            trailing.barTime = pb.time
            trailing.barIndex = pIdx
            trailing.lastTopTime = pb.time
          }
        }
        swingLegVal = newSwingLeg
      }

      // 2) Internal leg & pivots (size 5)
      const newIntLeg = legAt(i, 5, internalLegVal)
      if (newIntLeg !== internalLegVal) {
        const pIdx = i - 5
        if (pIdx >= 0) {
          const pb = bars[pIdx]
          if (newIntLeg === BULLISH_LEG) {
            internalLow.lastLevel = internalLow.currentLevel
            internalLow.currentLevel = pb.low
            internalLow.crossed = false
            internalLow.barTime = pb.time
            internalLow.barIndex = pIdx
          } else {
            internalHigh.lastLevel = internalHigh.currentLevel
            internalHigh.currentLevel = pb.high
            internalHigh.crossed = false
            internalHigh.barTime = pb.time
            internalHigh.barIndex = pIdx
          }
        }
        internalLegVal = newIntLeg
      }

      // 3) Equal Highs / Equal Lows leg
      if (showEQHL) {
        const newEqLeg = legAt(i, eqLen, eqLegVal)
        if (newEqLeg !== eqLegVal) {
          const pIdx = i - eqLen
          if (pIdx >= 0) {
            const pb = bars[pIdx]
            if (newEqLeg === BULLISH_LEG) {
              eqLow.lastLevel = eqLow.currentLevel
              eqLow.currentLevel = pb.low
              if (Number.isFinite(eqLow.lastLevel) && Math.abs(pb.low - eqLow.lastLevel) < eqThresh * atrArr[i]) {
                eqLines.push({
                  x1Time: eqLow.barTime,
                  y1: eqLow.lastLevel,
                  x2Time: pb.time,
                  y2: pb.low,
                  color: bearColor,
                  lineStyle: 'dotted',
                })
                eqMarkers.push({
                  time: pb.time,
                  price: pb.low,
                  shape: 'labelUp',
                  color: bearColor,
                  text: 'EQL',
                })
              }
              eqLow.barTime = pb.time
              eqLow.barIndex = pIdx
            } else {
              eqHigh.lastLevel = eqHigh.currentLevel
              eqHigh.currentLevel = pb.high
              if (Number.isFinite(eqHigh.lastLevel) && Math.abs(pb.high - eqHigh.lastLevel) < eqThresh * atrArr[i]) {
                eqLines.push({
                  x1Time: eqHigh.barTime,
                  y1: eqHigh.lastLevel,
                  x2Time: pb.time,
                  y2: pb.high,
                  color: bullColor,
                  lineStyle: 'dotted',
                })
                eqMarkers.push({
                  time: pb.time,
                  price: pb.high,
                  shape: 'labelDown',
                  color: bullColor,
                  text: 'EQH',
                })
              }
              eqHigh.barTime = pb.time
              eqHigh.barIndex = pIdx
            }
          }
          eqLegVal = newEqLeg
        }
      }

      // 4) Internal Structure Breakouts (BOS / CHoCH)
      const bullishBar = b.high - Math.max(b.close, b.open) > Math.min(b.close, b.open) - b.low
      const bearishBar = b.high - Math.max(b.close, b.open) < Math.min(b.close, b.open) - b.low

      if (
        Number.isFinite(internalHigh.currentLevel) &&
        prevClose <= internalHigh.currentLevel &&
        b.close > internalHigh.currentLevel &&
        !internalHigh.crossed &&
        b.high !== swingHigh.currentLevel &&
        (!internalFilterConfluence || bullishBar)
      ) {
        const tag = internalTrend.bias === BEARISH ? 'CHoCH' : 'BOS'
        internalHigh.crossed = true
        internalTrend.bias = BULLISH

        if (showInternals && (showInternalBull === 'All' || showInternalBull === tag)) {
          const midIdx = Math.floor((internalHigh.barIndex + i) / 2)
          const ln = {
            x1Time: internalHigh.barTime,
            y1: internalHigh.currentLevel,
            x2Time: b.time,
            y2: internalHigh.currentLevel,
            color: bullColor,
            lineStyle: 'dashed',
          }
          const mk = {
            time: bars[midIdx].time,
            price: internalHigh.currentLevel,
            shape: 'labelDown',
            color: bullColor,
            text: tag,
          }
          if (mode === 'Historical') {
            structureLines.push(ln)
            structureMarkers.push(mk)
          } else {
            lastInternalBullLine = ln
            lastInternalBullMarker = mk
          }
        }
        if (showInternalOB) {
          storeOB(internalHigh.barIndex, i, BULLISH, internalOBs, internalOBSize)
        }
      }

      if (
        Number.isFinite(internalLow.currentLevel) &&
        prevClose >= internalLow.currentLevel &&
        b.close < internalLow.currentLevel &&
        !internalLow.crossed &&
        b.low !== swingLow.currentLevel &&
        (!internalFilterConfluence || bearishBar)
      ) {
        const tag = internalTrend.bias === BULLISH ? 'CHoCH' : 'BOS'
        internalLow.crossed = true
        internalTrend.bias = BEARISH

        if (showInternals && (showInternalBear === 'All' || showInternalBear === tag)) {
          const midIdx = Math.floor((internalLow.barIndex + i) / 2)
          const ln = {
            x1Time: internalLow.barTime,
            y1: internalLow.currentLevel,
            x2Time: b.time,
            y2: internalLow.currentLevel,
            color: bearColor,
            lineStyle: 'dashed',
          }
          const mk = {
            time: bars[midIdx].time,
            price: internalLow.currentLevel,
            shape: 'labelUp',
            color: bearColor,
            text: tag,
          }
          if (mode === 'Historical') {
            structureLines.push(ln)
            structureMarkers.push(mk)
          } else {
            lastInternalBearLine = ln
            lastInternalBearMarker = mk
          }
        }
        if (showInternalOB) {
          storeOB(internalLow.barIndex, i, BEARISH, internalOBs, internalOBSize)
        }
      }

      // 5) Swing Structure Breakouts (BOS / CHoCH)
      if (
        Number.isFinite(swingHigh.currentLevel) &&
        prevClose <= swingHigh.currentLevel &&
        b.close > swingHigh.currentLevel &&
        !swingHigh.crossed
      ) {
        const tag = swingTrend.bias === BEARISH ? 'CHoCH' : 'BOS'
        swingHigh.crossed = true
        swingTrend.bias = BULLISH

        if (showStructure && (showSwingBull === 'All' || showSwingBull === tag)) {
          const midIdx = Math.floor((swingHigh.barIndex + i) / 2)
          const ln = {
            x1Time: swingHigh.barTime,
            y1: swingHigh.currentLevel,
            x2Time: b.time,
            y2: swingHigh.currentLevel,
            color: bullColor,
            lineStyle: 'solid',
          }
          const mk = {
            time: bars[midIdx].time,
            price: swingHigh.currentLevel,
            shape: 'labelDown',
            color: bullColor,
            text: tag,
          }
          if (mode === 'Historical') {
            structureLines.push(ln)
            structureMarkers.push(mk)
          } else {
            lastSwingBullLine = ln
            lastSwingBullMarker = mk
          }
        }
        if (showSwingOB) {
          storeOB(swingHigh.barIndex, i, BULLISH, swingOBs, swingOBSize)
        }
      }

      if (
        Number.isFinite(swingLow.currentLevel) &&
        prevClose >= swingLow.currentLevel &&
        b.close < swingLow.currentLevel &&
        !swingLow.crossed
      ) {
        const tag = swingTrend.bias === BULLISH ? 'CHoCH' : 'BOS'
        swingLow.crossed = true
        swingTrend.bias = BEARISH

        if (showStructure && (showSwingBear === 'All' || showSwingBear === tag)) {
          const midIdx = Math.floor((swingLow.barIndex + i) / 2)
          const ln = {
            x1Time: swingLow.barTime,
            y1: swingLow.currentLevel,
            x2Time: b.time,
            y2: swingLow.currentLevel,
            color: bearColor,
            lineStyle: 'solid',
          }
          const mk = {
            time: bars[midIdx].time,
            price: swingLow.currentLevel,
            shape: 'labelUp',
            color: bearColor,
            text: tag,
          }
          if (mode === 'Historical') {
            structureLines.push(ln)
            structureMarkers.push(mk)
          } else {
            lastSwingBearLine = ln
            lastSwingBearMarker = mk
          }
        }
        if (showSwingOB) {
          storeOB(swingLow.barIndex, i, BEARISH, swingOBs, swingOBSize)
        }
      }

      // 6) Order Block Mitigation
      if (showInternalOB && internalOBs.length > 0) mitigateOBs(i, internalOBs)
      if (showSwingOB && swingOBs.length > 0) mitigateOBs(i, swingOBs)

      // 7) Fair Value Gaps (FVG)
      if (showFVG) {
        for (let j = fvgs.length - 1; j >= 0; j--) {
          const g = fvgs[j]
          if ((g.bias === BULLISH && b.low < g.bottom) || (g.bias === BEARISH && b.high > g.top)) {
            fvgs.splice(j, 1)
          }
        }
        if (i >= 2) {
          const b1 = bars[i - 1]
          const b2 = bars[i - 2]
          const barDeltaPct = b1.open !== 0 ? (b1.close - b1.open) / (b1.open * 100) : 0
          cumAbsDelta += Math.abs(barDeltaPct)
          const thresh = fvgAutoThresh ? (cumAbsDelta / (i + 1)) * 2 : 0

          if (b.low > b2.high && b1.close > b2.high && barDeltaPct > thresh) {
            fvgs.unshift({
              top: b.low,
              bottom: b2.high,
              leftTime: b1.time,
              rightIdx: Math.min(n - 1, i + fvgExtend),
              bias: BULLISH,
            })
          } else if (b.high < b2.low && b1.close < b2.low && -barDeltaPct > thresh) {
            fvgs.unshift({
              top: b2.low,
              bottom: b.high,
              leftTime: b1.time,
              rightIdx: Math.min(n - 1, i + fvgExtend),
              bias: BEARISH,
            })
          }
          if (fvgs.length > 30) fvgs.pop()
        }
      }

      // 8) Trend bar coloring
      if (showTrend && internalTrend.bias !== 0) {
        barCols[i] = internalTrend.bias === BULLISH ? bullColor : bearColor
      }
    }

    if (mode === 'Present') {
      if (lastInternalBullLine) structureLines.push(lastInternalBullLine)
      if (lastInternalBullMarker) structureMarkers.push(lastInternalBullMarker)
      if (lastInternalBearLine) structureLines.push(lastInternalBearLine)
      if (lastInternalBearMarker) structureMarkers.push(lastInternalBearMarker)
      if (lastSwingBullLine) structureLines.push(lastSwingBullLine)
      if (lastSwingBullMarker) structureMarkers.push(lastSwingBullMarker)
      if (lastSwingBearLine) structureLines.push(lastSwingBearLine)
      if (lastSwingBearMarker) structureMarkers.push(lastSwingBearMarker)
    }

    const lastBar = bars[n - 1]
    const barStep = n >= 2 ? Math.max(1, bars[n - 1].time - bars[n - 2].time) : 300
    const rightEdgeTime = lastBar.time + barStep * 300
    const lines = [...structureLines.slice(-220), ...eqLines.slice(-40)]
    const markers = [...structureMarkers.slice(-220), ...eqMarkers.slice(-40)]
    const boxes = []

    // Strong / Weak High & Low
    if (showHighLowSwings) {
      lines.push({
        x1Time: trailing.lastTopTime,
        y1: trailing.top,
        x2Time: lastBar.time,
        y2: trailing.top,
        color: bearColor,
        lineStyle: 'dotted',
        extendRight: true,
      })
      markers.push({
        time: lastBar.time,
        price: trailing.top,
        shape: 'labelDown',
        color: bearColor,
        text: swingTrend.bias === BEARISH ? 'Strong High' : 'Weak High',
      })
      lines.push({
        x1Time: trailing.lastBottomTime,
        y1: trailing.bottom,
        x2Time: lastBar.time,
        y2: trailing.bottom,
        color: bullColor,
        lineStyle: 'dotted',
        extendRight: true,
      })
      markers.push({
        time: lastBar.time,
        price: trailing.bottom,
        shape: 'labelUp',
        color: bullColor,
        text: swingTrend.bias === BULLISH ? 'Strong Low' : 'Weak Low',
      })
    }

    // Order Blocks (extend to right edge like LuxAlgo SMC)
    if (showInternalOB) {
      const iBullCol = isMono ? MONO_BULLISH : '#3179f5'
      const iBearCol = isMono ? MONO_BEARISH : '#f77c80'
      for (const ob of internalOBs.slice(0, internalOBSize)) {
        const c = ob.bias === BULLISH ? iBullCol : iBearCol
        boxes.push({
          fromTime: ob.barTime,
          toTime: rightEdgeTime,
          top: ob.barHigh,
          bot: ob.barLow,
          color: c,
          fillColor: c,
          opacity: 0.14,
          lineWidth: 0,
        })
      }
    }
    if (showSwingOB) {
      const sBullCol = isMono ? MONO_BULLISH : '#1848cc'
      const sBearCol = isMono ? MONO_BEARISH : '#b22833'
      for (const ob of swingOBs.slice(0, swingOBSize)) {
        const c = ob.bias === BULLISH ? sBullCol : sBearCol
        boxes.push({
          fromTime: ob.barTime,
          toTime: rightEdgeTime,
          top: ob.barHigh,
          bot: ob.barLow,
          color: c,
          fillColor: c,
          opacity: 0.14,
          lineWidth: 0,
        })
      }
    }

    // Fair Value Gaps
    if (showFVG) {
      for (const g of fvgs) {
        const c = g.bias === BULLISH ? '#00ff68' : '#ff0008'
        boxes.push({
          fromTime: g.leftTime,
          toTime: bars[g.rightIdx].time,
          top: g.top,
          bot: g.bottom,
          color: c,
          fillColor: c,
          opacity: 0.25,
          lineWidth: 0,
        })
      }
    }

    // Daily & Weekly MTF High/Low
    if (showDaily || showWeekly) {
      const days = new Map()
      const weeks = new Map()
      for (const b of bars) {
        const dk = istDayKey(b.time)
        const dRec = days.get(dk) || { h: -Infinity, l: Infinity, t: b.time }
        if (b.high > dRec.h) dRec.h = b.high
        if (b.low < dRec.l) dRec.l = b.low
        days.set(dk, dRec)

        const wk = istWeekKey(b.time)
        const wRec = weeks.get(wk) || { h: -Infinity, l: Infinity, t: b.time }
        if (b.high > wRec.h) wRec.h = b.high
        if (b.low < wRec.l) wRec.l = b.low
        weeks.set(wk, wRec)
      }
      if (showDaily && days.size >= 2) {
        const arr = Array.from(days.values())
        const prev = arr[arr.length - 2]
        lines.push({ x1Time: prev.t, y1: prev.h, x2Time: lastBar.time, y2: prev.h, color: BLUE, lineStyle: 'solid', extendRight: true })
        lines.push({ x1Time: prev.t, y1: prev.l, x2Time: lastBar.time, y2: prev.l, color: BLUE, lineStyle: 'solid', extendRight: true })
        markers.push({ time: lastBar.time, price: prev.h, shape: 'labelDown', color: BLUE, text: 'PDH' })
        markers.push({ time: lastBar.time, price: prev.l, shape: 'labelUp', color: BLUE, text: 'PDL' })
      }
      if (showWeekly && weeks.size >= 2) {
        const arr = Array.from(weeks.values())
        const prev = arr[arr.length - 2]
        lines.push({ x1Time: prev.t, y1: prev.h, x2Time: lastBar.time, y2: prev.h, color: BLUE, lineStyle: 'dashed', extendRight: true })
        lines.push({ x1Time: prev.t, y1: prev.l, x2Time: lastBar.time, y2: prev.l, color: BLUE, lineStyle: 'dashed', extendRight: true })
        markers.push({ time: lastBar.time, price: prev.h, shape: 'labelDown', color: BLUE, text: 'PWH' })
        markers.push({ time: lastBar.time, price: prev.l, shape: 'labelUp', color: BLUE, text: 'PWL' })
      }
    }

    // Premium / Equilibrium / Discount Zones
    if (showZones) {
      const startTime = Math.min(trailing.lastTopTime, trailing.lastBottomTime)
      const range = trailing.top - trailing.bottom
      if (range > 0) {
        const premBot = 0.95 * range + trailing.bottom
        const eqTop = 0.525 * range + trailing.bottom
        const eqBot = 0.475 * range + trailing.bottom
        const discTop = 0.05 * range + trailing.bottom

        boxes.push({ fromTime: startTime, toTime: lastBar.time, top: trailing.top, bot: premBot, color: bearColor, fillColor: bearColor, opacity: 0.18, lineWidth: 0, text: 'Premium', textColor: bearColor, fontSize: 10, textAlign: 'right' })
        boxes.push({ fromTime: startTime, toTime: lastBar.time, top: eqTop, bot: eqBot, color: GRAY, fillColor: GRAY, opacity: 0.18, lineWidth: 0, text: 'Equilibrium', textColor: GRAY, fontSize: 10, textAlign: 'right' })
        boxes.push({ fromTime: startTime, toTime: lastBar.time, top: discTop, bot: trailing.bottom, color: bullColor, fillColor: bullColor, opacity: 0.18, lineWidth: 0, text: 'Discount', textColor: bullColor, fontSize: 10, textAlign: 'right' })
      }
    }

    return { lines, boxes, markers, barCols }
  }

  registerIndicator({
    id: 'smart-money-concepts',
    name: 'Smart Money Concepts (SMC)',
    category: 'Custom',
    placement: 'onchart',
    inputs: [
      { key: 'mode', type: 'select', label: 'Mode', default: 'Historical', options: [{ label: 'Historical', value: 'Historical' }, { label: 'Present', value: 'Present' }] },
      { key: 'style', type: 'select', label: 'Style', default: 'Colored', options: [{ label: 'Colored', value: 'Colored' }, { label: 'Monochrome', value: 'Monochrome' }] },
      { key: 'showTrend', type: 'boolean', label: 'Color Candles', default: false },
      { key: 'showInternals', type: 'boolean', label: 'Show Internal Structure', default: true },
      { key: 'showInternalBull', type: 'select', label: 'Internal Bullish', default: 'All', options: [{ label: 'All', value: 'All' }, { label: 'BOS', value: 'BOS' }, { label: 'CHoCH', value: 'CHoCH' }] },
      { key: 'showInternalBear', type: 'select', label: 'Internal Bearish', default: 'All', options: [{ label: 'All', value: 'All' }, { label: 'BOS', value: 'BOS' }, { label: 'CHoCH', value: 'CHoCH' }] },
      { key: 'internalFilterConfluence', type: 'boolean', label: 'Confluence Filter', default: false },
      { key: 'showStructure', type: 'boolean', label: 'Show Swing Structure', default: true },
      { key: 'showSwingBull', type: 'select', label: 'Swing Bullish', default: 'All', options: [{ label: 'All', value: 'All' }, { label: 'BOS', value: 'BOS' }, { label: 'CHoCH', value: 'CHoCH' }] },
      { key: 'showSwingBear', type: 'select', label: 'Swing Bearish', default: 'All', options: [{ label: 'All', value: 'All' }, { label: 'BOS', value: 'BOS' }, { label: 'CHoCH', value: 'CHoCH' }] },
      { key: 'swingsLength', type: 'number', label: 'Swing Length', default: 50, min: 10, max: 200 },
      { key: 'showHighLowSwings', type: 'boolean', label: 'Show Strong/Weak High/Low', default: true },
      { key: 'showInternalOrderBlocks', type: 'boolean', label: 'Internal Order Blocks', default: true },
      { key: 'internalOrderBlocksSize', type: 'number', label: 'Internal OB Count', default: 5, min: 1, max: 20 },
      { key: 'showSwingOrderBlocks', type: 'boolean', label: 'Swing Order Blocks', default: false },
      { key: 'swingOrderBlocksSize', type: 'number', label: 'Swing OB Count', default: 5, min: 1, max: 20 },
      { key: 'orderBlockFilter', type: 'select', label: 'Order Block Filter', default: 'Atr', options: [{ label: 'Atr', value: 'Atr' }, { label: 'Cumulative Mean Range', value: 'Cumulative Mean Range' }] },
      { key: 'orderBlockMitigation', type: 'select', label: 'OB Mitigation', default: 'High/Low', options: [{ label: 'High/Low', value: 'High/Low' }, { label: 'Close', value: 'Close' }] },
      { key: 'showEqualHighsLows', type: 'boolean', label: 'Equal High/Low (EQH/EQL)', default: true },
      { key: 'equalHighsLowsLength', type: 'number', label: 'EQH/EQL Bars', default: 3, min: 1, max: 20 },
      { key: 'equalHighsLowsThreshold', type: 'number', label: 'EQH/EQL Threshold', default: 0.1, min: 0, max: 0.5, step: 0.1 },
      { key: 'showFairValueGaps', type: 'boolean', label: 'Fair Value Gaps (FVG)', default: false },
      { key: 'fairValueGapsThreshold', type: 'boolean', label: 'FVG Auto Threshold', default: true },
      { key: 'fairValueGapsExtend', type: 'number', label: 'Extend FVG Bars', default: 1, min: 0, max: 50 },
      { key: 'showDailyLevels', type: 'boolean', label: 'Daily High/Low (PDH/PDL)', default: false },
      { key: 'showWeeklyLevels', type: 'boolean', label: 'Weekly High/Low (PWH/PWL)', default: false },
      { key: 'showPremiumDiscountZones', type: 'boolean', label: 'Premium/Discount Zones', default: false },
    ],
    plots: [
      { key: 'smcRef', type: 'line', title: 'SMC Structure', style: { color: GREEN, lineWidth: 1 } },
    ],
    calc(bars, settings) {
      const meta = computeSMC(bars, settings)
      return { smcRef: new Array(bars.length).fill(null), _meta: meta }
    },
    draws({ bars, values, settings }) {
      if (bars.length === 0) return []
      const meta = values._meta ?? computeSMC(bars, settings)
      const out = []

      for (const bx of meta.boxes) {
        out.push({
          kind: 'box',
          from: { time: bx.fromTime, price: bx.top },
          to: { time: bx.toTime, price: bx.bot },
          color: bx.color,
          fillColor: bx.fillColor,
          opacity: bx.opacity,
          lineWidth: bx.lineWidth,
          text: bx.text,
          textColor: bx.textColor,
          fontSize: bx.fontSize,
          textAlign: bx.textAlign,
        })
      }

      for (const ln of meta.lines) {
        out.push({
          kind: 'line',
          from: { time: ln.x1Time, price: ln.y1 },
          to: { time: ln.x2Time, price: ln.y2 },
          color: ln.color,
          lineWidth: 1,
          lineStyle: ln.lineStyle || 'solid',
          extendRight: ln.extendRight === true,
        })
      }

      return out
    },
    barColors({ bars, values, settings }) {
      if (settings.showTrend !== true) return new Array(bars.length).fill(null)
      const meta = values._meta ?? computeSMC(bars, settings)
      return meta.barCols
    },
    markers({ bars, values, settings }) {
      if (bars.length === 0) return []
      const meta = values._meta ?? computeSMC(bars, settings)
      const pad = markerPad(bars)
      return meta.markers.map((m) => ({
        time: m.time,
        position: 'atPrice',
        price: m.shape === 'labelDown' ? m.price + pad * 0.25 : m.price - pad * 0.25,
        shape: m.shape,
        size: 'small',
        color: m.color,
        text: m.text,
      }))
    },
  })
}
