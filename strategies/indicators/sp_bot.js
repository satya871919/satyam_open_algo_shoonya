/**
 * SP BOT — Native OpenAlgo Chart Indicator
 *
 * Exact 1:1 port of the TradingView Pine Script v6 "SP BOT" indicator:
 * - Trailing Stop Loss (TSL) & Signal Smoothing (LinReg + SMA/EMA, Heikin Ashi / ohlc4 option)
 * - BUY / SELL chart markers
 * - Range Detector (Sideways Box + dotted center line, color shifts on breakout)
 * - Live 2x6 top-right Dashboard table (Signal, Entry, P/L, SL/TGT, Signal Gap, Next Flip)
 */

const DEFAULT_UP_CSS = '#068b14'
const DEFAULT_DN_CSS = '#ce1c2b'
const DEFAULT_UN_CSS = '#0e40d6'

function hexToRgba(hex, alpha) {
  if (typeof hex !== 'string') return `rgba(14, 64, 214, ${alpha})`
  const clean = hex.trim().replace('#', '')
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16)
    const g = parseInt(clean.slice(2, 4), 16)
    const b = parseInt(clean.slice(4, 6), 16)
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`
    }
  }
  return hex
}

function calcSma(values, len) {
  const n = values.length
  const out = new Array(n).fill(null)
  const p = Math.max(1, Math.floor(len))
  let sum = 0
  let validCount = 0
  for (let i = 0; i < n; i++) {
    const v = values[i]
    if (v != null && Number.isFinite(v)) {
      sum += v
      validCount++
    }
    if (i >= p) {
      const old = values[i - p]
      if (old != null && Number.isFinite(old)) {
        sum -= old
        validCount--
      }
    }
    if (i >= p - 1 && validCount === p) {
      out[i] = sum / p
    }
  }
  return out
}

function calcEma(values, len) {
  const n = values.length
  const out = new Array(n).fill(null)
  const p = Math.max(1, Math.floor(len))
  const alpha = 2 / (p + 1)
  let emaVal = null
  for (let i = 0; i < n; i++) {
    const v = values[i]
    if (v == null || !Number.isFinite(v)) {
      out[i] = emaVal
      continue
    }
    emaVal = emaVal == null ? v : alpha * v + (1 - alpha) * emaVal
    out[i] = emaVal
  }
  return out
}

function calcLinReg(values, len) {
  const n = values.length
  const out = new Array(n).fill(null)
  const p = Math.max(1, Math.floor(len))
  if (p === 1) {
    for (let i = 0; i < n; i++) out[i] = values[i]
    return out
  }
  const sumX = (p * (p - 1)) / 2
  const sumX2 = ((p - 1) * p * (2 * p - 1)) / 6
  const denom = p * sumX2 - sumX * sumX

  for (let i = p - 1; i < n; i++) {
    let sumY = 0
    let sumXY = 0
    let ok = true
    for (let k = 0; k < p; k++) {
      const y = values[i - (p - 1) + k]
      if (y == null || !Number.isFinite(y)) {
        ok = false
        break
      }
      sumY += y
      sumXY += k * y
    }
    if (!ok || denom === 0) continue
    const slope = (p * sumXY - sumX * sumY) / denom
    const intercept = (sumY - slope * sumX) / p
    out[i] = intercept + slope * (p - 1)
  }
  return out
}

function calcRmaAtr(bars, len) {
  const n = bars.length
  const out = new Array(n).fill(null)
  const p = Math.max(1, Math.floor(len))
  let rma = null
  let sum = 0
  for (let i = 0; i < n; i++) {
    const b = bars[i]
    const tr =
      i === 0
        ? b.high - b.low
        : Math.max(
            b.high - b.low,
            Math.abs(b.high - bars[i - 1].close),
            Math.abs(b.low - bars[i - 1].close)
          )
    if (i < p - 1) {
      sum += tr
    } else if (i === p - 1) {
      sum += tr
      rma = sum / p
      out[i] = rma
    } else {
      rma = (rma * (p - 1) + tr) / p
      out[i] = rma
    }
  }
  return out
}

function formatPrice(val) {
  if (val == null || !Number.isFinite(val)) return '—'
  return val.toFixed(2)
}

function inferTimeframeLabel(bars) {
  if (bars.length < 2) return 'CHART'
  let minDiff = Infinity
  const start = Math.max(1, bars.length - 20)
  for (let i = start; i < bars.length; i++) {
    const d = bars[i].time - bars[i - 1].time
    if (d > 0 && d < minDiff) minDiff = d
  }
  if (!Number.isFinite(minDiff)) return 'CHART'
  const mins = Math.round(minDiff / 60)
  if (mins >= 1440) return `${Math.round(mins / 1440)} D`
  return `${mins} MIN`
}

export default function ({ registerIndicator }) {
  function computeSpBot(bars, settings) {
    const n = bars.length
    const tStopArr = new Array(n).fill(null)
    const botSigArr = new Array(n).fill(null)
    const eFArr = new Array(n).fill(null)
    const signals = []
    const boxes = []
    const lines = []

    if (n === 0) {
      return {
        tStopArr,
        botSigArr,
        eFArr,
        signals,
        boxes,
        lines,
        ePrice: null,
        cSL: null,
        cTGT: null,
        lSig: 'NONE',
      }
    }

    // 1. Settings
    const sigLen = Math.max(1, Math.floor(Number(settings.sig_len ?? 14)))
    const useSMA = settings.useSMA !== false
    const useLinReg = settings.useLinReg !== false
    const linregLen = Math.max(1, Math.floor(Number(settings.linreg_len ?? 15)))
    const atrMult = Number(settings.atrMult ?? 1.75)
    const botAtrLen = Math.max(0.1, Number(settings.botAtrLen ?? 2.0))
    const useHA = settings.useHA !== false
    const tpMult = Number(settings.tp_mult ?? 2.0)

    const showRangeBox = settings.showRangeBox !== false
    const rdLen = Math.max(2, Math.floor(Number(settings.rd_len ?? 18)))
    const rdMult = Number(settings.rd_mult ?? 0.8)
    const rdAtrLen = Math.max(1, Math.floor(Number(settings.rd_atrLen ?? 100)))
    const upCss = String(settings.upCss ?? DEFAULT_UP_CSS)
    const dnCss = String(settings.dnCss ?? DEFAULT_DN_CSS)
    const unCss = String(settings.unCss ?? DEFAULT_UN_CSS)

    // 2. SP BOT & Trailing Stop
    const closes = new Array(n)
    const srcArr = new Array(n)
    for (let i = 0; i < n; i++) {
      const b = bars[i]
      closes[i] = b.close
      srcArr[i] = useHA ? (b.open + b.high + b.low + b.close) / 4 : b.close
    }

    const bclose = useLinReg ? calcLinReg(closes, linregLen) : closes
    const botSig = useSMA ? calcSma(bclose, sigLen) : calcEma(bclose, sigLen)
    for (let i = 0; i < n; i++) botSigArr[i] = botSig[i]

    const eF = calcEma(srcArr, 1)
    for (let i = 0; i < n; i++) eFArr[i] = eF[i]

    let botAtr = null
    let tStop = null
    let ePrice = null
    let cSL = null
    let cTGT = null
    let lSig = 'NONE'

    for (let i = 0; i < n; i++) {
      const b = bars[i]
      const tr =
        i === 0
          ? b.high - b.low
          : Math.max(
              b.high - b.low,
              Math.abs(b.high - bars[i - 1].close),
              Math.abs(b.low - bars[i - 1].close)
            )
      botAtr =
        botAtr == null
          ? tr
          : (1.0 / botAtrLen) * tr + (1.0 - 1.0 / botAtrLen) * botAtr
      const loss = botAtr * atrMult

      const src = srcArr[i]
      const prevSrc = i > 0 ? srcArr[i - 1] : null
      const prevStop = tStop

      if (prevStop == null) {
        tStop = src
      } else if (src > prevStop && prevSrc > prevStop) {
        tStop = Math.max(prevStop, src - loss)
      } else if (src < prevStop && prevSrc < prevStop) {
        tStop = Math.min(prevStop, src + loss)
      } else if (src > prevStop) {
        tStop = src - loss
      } else {
        tStop = src + loss
      }

      tStopArr[i] = tStop

      if (i > 0 && prevStop != null && eF[i - 1] != null && eF[i] != null) {
        const bBuy = eF[i - 1] <= prevStop && eF[i] > tStop && src > tStop
        const bSell = eF[i - 1] >= prevStop && eF[i] < tStop && src < tStop

        if (bBuy) {
          ePrice = prevStop
          lSig = 'BUY'
          cSL = tStop
          cTGT = ePrice + Math.abs(ePrice - cSL) * tpMult
          signals.push({ index: i, kind: 'BUY' })
        }
        if (bSell) {
          ePrice = prevStop
          lSig = 'SELL'
          cSL = tStop
          cTGT = ePrice - Math.abs(ePrice - cSL) * tpMult
          signals.push({ index: i, kind: 'SELL' })
        }
      }
    }

    // 3. Range Detector
    const maRangeArr = calcSma(closes, rdLen)
    const rdAtrRaw = calcRmaAtr(bars, rdAtrLen)
    let prevRCount = 0
    let activeBox = null
    let activeLine = null

    for (let i = 0; i < n; i++) {
      const maVal = maRangeArr[i]
      const atrVal = rdAtrRaw[i] != null ? rdAtrRaw[i] * rdMult : null

      let rCount = 0
      if (maVal != null && atrVal != null && i >= rdLen - 1) {
        for (let j = 0; j < rdLen; j++) {
          if (Math.abs(closes[i - j] - maVal) > atrVal) {
            rCount++
          }
        }
      } else {
        rCount = 1
      }

      if (rCount === 0 && rCount !== prevRCount) {
        const leftIdx = Math.max(0, i - rdLen)
        if (activeBox != null && leftIdx <= activeBox.rightIdx) {
          const rMax = Math.max(maVal + atrVal, activeBox.top)
          const rMin = Math.min(maVal - atrVal, activeBox.bot)
          const mid = (rMax + rMin) / 2
          activeBox.top = rMax
          activeBox.bot = rMin
          activeBox.rightIdx = i
          activeBox.bgColor = unCss
          if (activeLine != null) {
            activeLine.y1 = mid
            activeLine.y2 = mid
            activeLine.x2Idx = i
            activeLine.color = unCss
          }
        } else if (showRangeBox) {
          activeBox = {
            leftIdx,
            rightIdx: i,
            top: maVal + atrVal,
            bot: maVal - atrVal,
            bgColor: unCss,
          }
          activeLine = {
            x1Idx: leftIdx,
            x2Idx: i,
            y1: maVal,
            y2: maVal,
            color: unCss,
          }
          boxes.push(activeBox)
          lines.push(activeLine)
        }
      } else if (rCount === 0 && activeBox != null) {
        activeBox.rightIdx = i
        if (activeLine != null) activeLine.x2Idx = i
      }

      if (activeBox != null) {
        if (closes[i] > activeBox.top) {
          activeBox.bgColor = upCss
          if (activeLine != null) activeLine.color = upCss
        } else if (closes[i] < activeBox.bot) {
          activeBox.bgColor = dnCss
          if (activeLine != null) activeLine.color = dnCss
        }
      }

      prevRCount = rCount
    }

    return {
      tStopArr,
      botSigArr,
      eFArr,
      signals,
      boxes,
      lines,
      ePrice,
      cSL,
      cTGT,
      lSig,
    }
  }

  registerIndicator({
    id: 'sp-bot',
    name: 'SP BOT',
    category: 'Custom',
    placement: 'onchart',
    markerAnchor: 'price',
    inputs: [
      { key: 'sig_len', type: 'number', label: 'Signal Smoothing', default: 14, min: 1, step: 1, group: 'SP BOT' },
      { key: 'useSMA', type: 'boolean', label: 'Simple MA Signal', default: true, group: 'SP BOT' },
      { key: 'useLinReg', type: 'boolean', label: 'Use Linear Regression', default: true, group: 'SP BOT' },
      { key: 'linreg_len', type: 'number', label: 'LinReg Length', default: 15, min: 2, step: 1, group: 'SP BOT' },
      { key: 'atrMult', type: 'number', label: 'ATR Multiplier', default: 1.75, min: 0.1, step: 0.05, group: 'SP BOT' },
      { key: 'botAtrLen', type: 'number', label: 'ATR Period', default: 2.0, min: 0.5, step: 0.5, group: 'SP BOT' },
      { key: 'useHA', type: 'boolean', label: 'Signals from Heikin Ashi', default: true, group: 'SP BOT' },
      { key: 'tp_mult', type: 'number', label: 'Target Multiplier (RR)', default: 2.0, min: 0.1, step: 0.1, group: 'SP BOT' },

      { key: 'showRangeBox', type: 'boolean', label: 'Enable Sideways Box', default: true, group: 'Range' },
      { key: 'rd_len', type: 'number', label: 'Min Range Length', default: 18, min: 2, step: 1, group: 'Range' },
      { key: 'rd_mult', type: 'number', label: 'Range Width', default: 0.8, min: 0.1, step: 0.1, group: 'Range' },
      { key: 'rd_atrLen', type: 'number', label: 'ATR Length', default: 100, min: 1, step: 1, group: 'Range' },
      { key: 'upCss', type: 'color', label: 'Broken Up', default: DEFAULT_UP_CSS, group: 'Range' },
      { key: 'dnCss', type: 'color', label: 'Broken Down', default: DEFAULT_DN_CSS, group: 'Range' },
      { key: 'unCss', type: 'color', label: 'Unbroken', default: DEFAULT_UN_CSS, group: 'Range' },
    ],
    plots: [
      { key: 'tStop', type: 'line', title: 'TSL', style: { color: 'rgba(255, 235, 59, 0.52)', lineWidth: 1 } },
      { key: 'botSig', type: 'line', title: 'Signal', style: { color: '#64748b', lineWidth: 1 } },
    ],
    calc(bars, settings) {
      const meta = computeSpBot(bars, settings)
      return {
        tStop: meta.tStopArr,
        botSig: meta.botSigArr,
        _meta: meta,
      }
    },
    markers({ bars, values, settings }) {
      const meta = values._meta ?? computeSpBot(bars, settings)
      const out = []
      for (const sig of meta.signals) {
        const bar = bars[sig.index]
        if (!bar) continue
        if (sig.kind === 'BUY') {
          out.push({
            time: bar.time,
            position: 'belowBar',
            shape: 'arrowUp',
            size: 'small',
            color: '#4caf50',
            text: 'BUY',
          })
        } else {
          out.push({
            time: bar.time,
            position: 'aboveBar',
            shape: 'arrowDown',
            size: 'small',
            color: '#ff5252',
            text: 'SELL',
          })
        }
      }
      return out
    },
    draws({ bars, values, settings }) {
      if (bars.length === 0) return []
      const meta = values._meta ?? computeSpBot(bars, settings)
      const out = []

      for (const bx of meta.boxes) {
        const fromBar = bars[bx.leftIdx]
        const toBar = bars[bx.rightIdx]
        if (!fromBar || !toBar) continue
        out.push({
          kind: 'box',
          from: { time: fromBar.time, price: bx.top },
          to: { time: toBar.time, price: bx.bot },
          color: '#2196f3',
          fillColor: bx.bgColor,
          opacity: 0.2,
          lineWidth: 1,
        })
      }

      for (const ln of meta.lines) {
        const fromBar = bars[ln.x1Idx]
        const toBar = bars[ln.x2Idx]
        if (!fromBar || !toBar) continue
        out.push({
          kind: 'line',
          from: { time: fromBar.time, price: ln.y1 },
          to: { time: toBar.time, price: ln.y2 },
          color: ln.color,
          lineWidth: 1,
          lineStyle: 'dotted',
        })
      }

      return out
    },
    table({ bars, values, settings }) {
      if (bars.length === 0) return null
      const meta = values._meta ?? computeSpBot(bars, settings)
      const lastIdx = bars.length - 1
      const lastClose = bars[lastIdx].close
      const lastTStop = meta.tStopArr[lastIdx]
      const lastEF = meta.eFArr[lastIdx]

      const hCol =
        meta.lSig === 'BUY'
          ? 'rgb(22, 226, 29)'
          : meta.lSig === 'SELL'
            ? 'rgb(212, 42, 42)'
            : '#787b86'

      const livePL =
        meta.ePrice == null
          ? 0
          : meta.lSig === 'BUY'
            ? lastClose - meta.ePrice
            : meta.ePrice - lastClose

      const dist =
        lastEF != null && lastTStop != null ? Math.abs(lastEF - lastTStop) : null

      const isDark =
        typeof document !== 'undefined' &&
        document.documentElement.classList.contains('dark')

      const sec = Math.floor(Date.now() / 1000)
      const gapCol =
        dist != null && dist <= 5.5
          ? sec % 3 === 0
            ? '#2196f3'
            : '#f44336'
          : isDark
            ? 'rgba(39, 39, 42, 0.95)'
            : '#334155'

      const cellBg = isDark ? 'rgba(24, 24, 31, 0.94)' : 'rgba(255, 255, 255, 0.96)'
      const txtMain = isDark ? '#f4f4f5' : '#0f172a'
      const txtPl =
        livePL >= 0
          ? isDark
            ? '#4ade80'
            : '#15803d'
          : isDark
            ? '#f87171'
            : '#dc2626'
      const txtSl = isDark ? '#fb923c' : '#c2410c'
      const txtTgt = isDark ? '#22d3ee' : '#0e7490'
      const txtNext = isDark ? '#facc15' : '#b45309'

      const tfLabel = inferTimeframeLabel(bars)

      return {
        rows: [
          [
            { text: `${meta.lSig} Active`, bgColor: hCol, textColor: '#ffffff', bold: true },
            { text: tfLabel, bgColor: hCol, textColor: '#ffffff', bold: true },
          ],
          [
            { text: 'Entry @', bgColor: cellBg, textColor: txtMain },
            { text: formatPrice(meta.ePrice), bgColor: cellBg, textColor: txtMain },
          ],
          [
            { text: 'Current P/L:', bgColor: cellBg, textColor: txtMain },
            {
              text: formatPrice(livePL),
              bgColor: cellBg,
              textColor: txtPl,
              bold: true,
            },
          ],
          [
            { text: `SL: ${formatPrice(meta.cSL)}`, bgColor: cellBg, textColor: txtSl },
            { text: `TGT: ${formatPrice(meta.cTGT)}`, bgColor: cellBg, textColor: txtTgt },
          ],
          [
            { text: 'Signal Gap:', bgColor: gapCol, textColor: '#ffffff' },
            { text: formatPrice(dist), bgColor: gapCol, textColor: '#ffffff' },
          ],
          [
            {
              text: meta.lSig === 'BUY' ? 'Next SELL:' : 'Next BUY:',
              bgColor: cellBg,
              textColor: txtNext,
            },
            { text: formatPrice(lastTStop), bgColor: cellBg, textColor: txtNext },
          ],
        ],
        options: {
          position: 'top-right',
          borderColor: isDark ? '#3f3f46' : '#cbd5e1',
          borderWidth: 1,
          bgColor: cellBg,
        },
      }
    },
  })
}
