/**
 * SR Breaks + Vol Average Logic (Pro) — Native OpenAlgo Dashboard Indicator
 *
 * Replicates the full TradingView SR Breaks Average Vol UI on OpenAlgo /trading:
 * - Multiple extending Support (green) & Resistance (red) boxes via `draws()`
 *   with `Vol: ...` text inside each box (and S<->R flip on breakout)
 * - Works on NIFTY, BANKNIFTY, FINNIFTY, SENSEX (auto Synthetic Price-Path
 *   when volume == 0) AND Stocks/Futures (real volume)
 * - Yellow high-volume candles at SR zones via `barColors()`
 * - `Break Res ⚡` / `Break Sup ⚡`, `Buyers +...` / `Sellers -...`, and `◆` markers
 * - Live top-right `SR Vol` mini dashboard table
 */

const SUP_COLOR = '#089981'
const RES_COLOR = '#f23645'
const HIGH_VOL_COLOR = '#ffeb3b'

function formatVol(v) {
  const abs = Math.abs(v)
  const sign = v < 0 ? '-' : ''
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)} B`
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)} M`
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(2)} K`
  return `${sign}${abs.toFixed(0)}`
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
  return Math.max(mean * 0.55, last * 0.0005)
}

export default function ({ registerIndicator, sma }) {
  function computeSR(bars, settings) {
    const n = bars.length
    const supTop = new Array(n).fill(null)
    const resBot = new Array(n).fill(null)
    const effVol = new Array(n).fill(0)
    const avgVol = new Array(n).fill(0)
    const deltaVol = new Array(n).fill(0)
    const barCols = new Array(n).fill(null)
    const zones = []
    const events = []

    if (n === 0) {
      return { supTop, resBot, effVol, avgVol, deltaVol, barCols, zones, events, volSource: 'Synth' }
    }

    const rawLookback = Math.max(2, Math.floor(Number(settings.lookback ?? 12)))
    const lookback = n > rawLookback * 2 + 2 ? rawLookback : Math.max(2, Math.floor((n - 4) / 3))
    const avgLen = Math.max(1, Math.floor(Number(settings.avgLen ?? 20)))
    const volMulti = Math.max(0.5, Number(settings.volMulti ?? 1.2))
    const widthMult = Math.max(0.1, Number(settings.boxWidth ?? 0.5))
    const maxZones = Math.max(1, Math.min(20, Math.floor(Number(settings.maxZones ?? 6))))
    const useTrueDelta = settings.useTrueDelta !== false

    const hasRealVol = bars.some((b) => Number.isFinite(b.volume) && b.volume > 0)
    const volSource = hasRealVol ? 'Spot' : 'Synth'

    for (let i = 0; i < n; i++) {
      const b = bars[i]
      const range = Math.max(b.high - b.low, 1e-6)
      const body = Math.abs(b.close - b.open)
      const v = hasRealVol
        ? (Number.isFinite(b.volume) ? b.volume : 0)
        : Math.round(Math.max(range, 2 * range - body) * 100)
      effVol[i] = v

      if (useTrueDelta) {
        const buyP = v * ((b.close - b.low) / range)
        const sellP = v * ((b.high - b.close) / range)
        deltaVol[i] = buyP - sellP
      } else {
        deltaVol[i] = b.close >= b.open ? v : -v
      }
    }

    const smaVol = sma(effVol, avgLen)
    const atrArr = new Array(n).fill(0)
    let rmaTr = 0
    const atrLen = Math.min(50, Math.max(1, n))
    for (let i = 0; i < n; i++) {
      const b = bars[i]
      const tr =
        i === 0
          ? b.high - b.low
          : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))
      rmaTr = i === 0 ? tr : (rmaTr * (atrLen - 1) + tr) / atrLen
      atrArr[i] = rmaTr
    }

    let curSupTop = null
    let curResBot = null
    const activeSup = []
    const activeRes = []
    const lastTime = bars[n - 1].time
    let lastBuyerBar = -10
    let lastSellerBar = -10
    let lastHoldBar = -10

    for (let i = 0; i < n; i++) {
      const b = bars[i]
      avgVol[i] = Number.isFinite(smaVol[i]) && smaVol[i] > 0 ? smaVol[i] : effVol[i] || 1
      const atrVal = atrArr[i] > 0 ? atrArr[i] : Math.max(b.high - b.low, Math.abs(b.close) * 0.001)
      const thickness = Math.max(atrVal * widthMult, Math.abs(b.close) * 0.0004)

      if (i >= lookback * 2) {
        const pIdx = i - lookback
        const pClose = bars[pIdx].close
        let isPivotHigh = true
        let isPivotLow = true
        for (let k = pIdx - lookback; k <= pIdx + lookback; k++) {
          if (k === pIdx) continue
          if (bars[k].close > pClose) isPivotHigh = false
          if (bars[k].close < pClose) isPivotLow = false
          if (!isPivotHigh && !isPivotLow) break
        }

        const pivotVolOk = effVol[pIdx] >= avgVol[pIdx] * 0.7 || effVol[i] >= avgVol[i] * 0.7
        if (isPivotLow && pivotVolOk) {
          curSupTop = pClose
          const z = {
            kind: 'sup',
            fromTime: bars[pIdx].time,
            toTime: lastTime,
            top: pClose,
            bot: pClose - thickness,
            vol: effVol[pIdx],
            broken: false,
          }
          activeSup.push(z)
          zones.push(z)
          if (activeSup.length > maxZones) activeSup.shift()
        }
        if (isPivotHigh && pivotVolOk) {
          curResBot = pClose
          const z = {
            kind: 'res',
            fromTime: bars[pIdx].time,
            toTime: lastTime,
            top: pClose + thickness,
            bot: pClose,
            vol: -effVol[pIdx],
            broken: false,
          }
          activeRes.push(z)
          zones.push(z)
          if (activeRes.length > maxZones) activeRes.shift()
        }
      }

      supTop[i] = curSupTop
      resBot[i] = curResBot

      const isHighVol = effVol[i] > avgVol[i] * volMulti

      // Update active zones: extend unbroken zones, detect breakouts & holds
      for (const z of activeSup) {
        if (!z.broken) {
          z.toTime = b.time
          if (i > 0 && b.close < z.bot && bars[i - 1].close >= z.bot) {
            z.broken = true
            events.push({ index: i, type: 'breakSup', highVol: isHighVol, price: z.bot })
          } else if (i > 0 && i - lastHoldBar >= 2 && b.low <= z.top && b.close > z.top && bars[i - 1].low > z.top) {
            lastHoldBar = i
            events.push({ index: i, type: 'holdSup', highVol: isHighVol, price: b.low })
          }
        }
      }

      for (const z of activeRes) {
        if (!z.broken) {
          z.toTime = b.time
          if (i > 0 && b.close > z.top && bars[i - 1].close <= z.top) {
            z.broken = true
            events.push({ index: i, type: 'breakRes', highVol: isHighVol, price: z.top })
          } else if (i > 0 && i - lastHoldBar >= 2 && b.high >= z.bot && b.close < z.bot && bars[i - 1].high < z.bot) {
            lastHoldBar = i
            events.push({ index: i, type: 'holdRes', highVol: isHighVol, price: b.high })
          }
        }
      }

      // Yellow High-Volume Candle at any active SR zone
      let nearSR = false
      for (const z of activeSup) {
        if (b.low <= z.top + thickness && b.high >= z.bot - thickness) {
          nearSR = true
          break
        }
      }
      if (!nearSR) {
        for (const z of activeRes) {
          if (b.high >= z.bot - thickness && b.low <= z.top + thickness) {
            nearSR = true
            break
          }
        }
      }

      if (isHighVol && nearSR) {
        barCols[i] = HIGH_VOL_COLOR
        const isBuyer = deltaVol[i] >= 0
        if (isBuyer && i - lastBuyerBar >= 2) {
          lastBuyerBar = i
          events.push({ index: i, type: 'buyers', vol: effVol[i] })
        } else if (!isBuyer && i - lastSellerBar >= 2) {
          lastSellerBar = i
          events.push({ index: i, type: 'sellers', vol: effVol[i] })
        }
      }
    }

    // Keep only the most recent maxZones * 2 zones for clean rendering
    const trimmedZones = zones.slice(-maxZones * 2)
    return { supTop, resBot, effVol, avgVol, deltaVol, barCols, zones: trimmedZones, events, volSource }
  }

  registerIndicator({
    id: 'sr-breaks-volume-pro',
    name: 'SR Breaks + Vol Average (Pro)',
    category: 'Custom',
    placement: 'onchart',
    markerAnchor: 'price',
    inputs: [
      { key: 'showZones', type: 'boolean', label: 'Show SR Boxes', default: true },
      { key: 'showLines', type: 'boolean', label: 'Show Latest S/R Lines', default: false },
      { key: 'lookback', type: 'number', label: 'Pivot Lookback Period', default: 12, min: 2, max: 100, step: 1 },
      { key: 'boxWidth', type: 'number', label: 'Zone Thickness (x ATR)', default: 0.5, min: 0.1, max: 5, step: 0.1 },
      { key: 'maxZones', type: 'number', label: 'Max Extending Zones (per side)', default: 5, min: 1, max: 15, step: 1 },
      { key: 'avgLen', type: 'number', label: 'Volume Average Length', default: 20, min: 1, max: 200, step: 1 },
      { key: 'volMulti', type: 'number', label: 'High Volume Multiplier', default: 1.2, min: 0.5, max: 5, step: 0.1 },
      { key: 'useTrueDelta', type: 'boolean', label: 'True Buying/Selling Delta', default: true },
      { key: 'showYellow', type: 'boolean', label: 'Yellow Candles at SR High Vol', default: true },
      { key: 'showLabels', type: 'boolean', label: 'Show Buyers/Sellers & Breakouts', default: true },
      { key: 'showHolds', type: 'boolean', label: 'Show Hold Diamonds (◆)', default: true },
      { key: 'showTable', type: 'boolean', label: 'Show Mini SR & Vol Table', default: false },
    ],
    plots: [
      { key: 'supTop', type: 'line', title: 'Latest Support', style: { color: SUP_COLOR, lineWidth: 1 } },
      { key: 'resBot', type: 'line', title: 'Latest Resistance', style: { color: RES_COLOR, lineWidth: 1 } },
    ],
    calc(bars, settings) {
      const res = computeSR(bars, settings)
      if (settings.showLines !== true) {
        const empty = new Array(bars.length).fill(null)
        return { supTop: empty, resBot: empty, _meta: res }
      }
      return { supTop: res.supTop, resBot: res.resBot, _meta: res }
    },
    draws({ bars, values, settings }) {
      if (settings.showZones === false || bars.length === 0) return []
      const meta = values._meta ?? computeSR(bars, settings)
      const out = []
      for (const z of meta.zones) {
        const isSup = z.kind === 'sup'
        const baseColor = isSup ? SUP_COLOR : RES_COLOR
        const flipColor = isSup ? RES_COLOR : SUP_COLOR
        const color = z.broken ? flipColor : baseColor
        out.push({
          kind: 'box',
          from: { time: z.fromTime, price: z.top },
          to: { time: z.toTime, price: z.bot },
          color,
          fillColor: color,
          opacity: z.broken ? 0.16 : 0.28,
          lineWidth: z.broken ? 1 : 1.5,
          text: `Vol: ${formatVol(z.vol)}`,
          textColor: '#ffffff',
          fontSize: 11,
          textAlign: 'center',
        })
      }
      return out
    },
    barColors({ bars, values, settings }) {
      if (settings.showYellow === false) return new Array(bars.length).fill(null)
      const meta = values._meta ?? computeSR(bars, settings)
      return meta.barCols
    },
    markers({ bars, values, settings }) {
      const meta = values._meta ?? computeSR(bars, settings)
      const showLabels = settings.showLabels !== false
      const showHolds = settings.showHolds !== false
      const pad = markerPad(bars)
      const out = []

      for (const ev of meta.events) {
        const bar = bars[ev.index]
        if (!bar) continue
        if (ev.type === 'breakRes' && showLabels) {
          out.push({
            time: bar.time,
            position: 'atPrice',
            price: bar.low - pad,
            shape: 'labelUp',
            size: 'small',
            color: '#2b6d2d',
            text: 'Break Res',
          })
        } else if (ev.type === 'breakSup' && showLabels) {
          out.push({
            time: bar.time,
            position: 'atPrice',
            price: bar.high + pad,
            shape: 'labelDown',
            size: 'small',
            color: '#7e1e1e',
            text: 'Break Sup',
          })
        } else if (ev.type === 'holdRes' && showHolds) {
          out.push({
            time: bar.time,
            position: 'atPrice',
            price: bar.high + pad * 0.6,
            shape: 'arrowDown',
            size: 'small',
            color: RES_COLOR,
            text: '◆',
          })
        } else if (ev.type === 'holdSup' && showHolds) {
          out.push({
            time: bar.time,
            position: 'atPrice',
            price: bar.low - pad * 0.6,
            shape: 'arrowUp',
            size: 'small',
            color: SUP_COLOR,
            text: '◆',
          })
        } else if (ev.type === 'buyers' && showLabels) {
          out.push({
            time: bar.time,
            position: 'atPrice',
            price: bar.low - pad * 1.4,
            shape: 'labelUp',
            size: 'small',
            color: HIGH_VOL_COLOR,
            text: `Buyers +${formatVol(ev.vol)}`,
          })
        } else if (ev.type === 'sellers' && showLabels) {
          out.push({
            time: bar.time,
            position: 'atPrice',
            price: bar.high + pad * 1.4,
            shape: 'labelDown',
            size: 'small',
            color: HIGH_VOL_COLOR,
            text: `Sellers -${formatVol(ev.vol)}`,
          })
        }
      }
      return out
    },
    table({ bars, values, settings }) {
      if (settings.showTable === false || bars.length === 0) return null
      const meta = values._meta ?? computeSR(bars, settings)
      const lastIdx = bars.length - 1
      const ratio = meta.avgVol[lastIdx] > 0 ? meta.effVol[lastIdx] / meta.avgVol[lastIdx] : 1
      const lastRes = meta.resBot[lastIdx]
      const lastSup = meta.supTop[lastIdx]
      const dv = meta.deltaVol[lastIdx]

      return {
        rows: [
          [
            { text: `SR Vol (${meta.volSource})`, bold: true, textColor: '#ffffff' },
            { text: `${ratio.toFixed(2)}x Avg`, textColor: ratio >= (settings.volMulti ?? 1.3) ? HIGH_VOL_COLOR : '#d1d4dc' },
          ],
          [
            { text: 'Resistance', textColor: RES_COLOR },
            { text: lastRes != null ? lastRes.toFixed(2) : '—', textColor: '#ffffff' },
          ],
          [
            { text: 'Support', textColor: SUP_COLOR },
            { text: lastSup != null ? lastSup.toFixed(2) : '—', textColor: '#ffffff' },
          ],
          [
            { text: 'Delta Bias', textColor: '#d1d4dc' },
            { text: `${dv >= 0 ? 'Bullish' : 'Bearish'} (${formatVol(dv)})`, textColor: dv >= 0 ? SUP_COLOR : RES_COLOR },
          ],
        ],
        options: { position: 'top-right' },
      }
    },
  })
}
