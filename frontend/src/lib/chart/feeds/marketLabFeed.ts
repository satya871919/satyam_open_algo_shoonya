/**
 * Chart DataFeed for Market Lab using OpenAlgo's Shoonya backend
 * (with automatic public feed fallback when Shoonya is disconnected).
 */

import type { Bar, BarsRequest, DataFeed } from 'openalgo-charts'

function mapIntervalToTf(interval: string): string {
  const iv = (interval || '1d').toLowerCase()
  if (iv === '1' || iv === '1m') return '1m'
  if (iv === '5' || iv === '5m') return '5m'
  if (iv === '15' || iv === '15m') return '15m'
  if (iv === '60' || iv === '1h' || iv === '60m') return '60m'
  return '1d'
}

export interface MarketLabChartMeta {
  sym: string
  tf: string
  ltp: number | null
  prev: number | null
  source: string
}

export function createMarketLabFeed(
  onMeta?: (meta: MarketLabChartMeta) => void
): DataFeed {
  const cache = new Map<string, Bar[]>()

  return {
    async getBars(req: BarsRequest): Promise<Bar[]> {
      if (!req.symbol) return []
      const tf = mapIntervalToTf(req.interval)
      const cacheKey = `${req.symbol.toUpperCase()}:${tf}`

      let bars = cache.get(cacheKey)
      if (!bars) {
        const res = await fetch(
          `/api/market-lab/chart?sym=${encodeURIComponent(req.symbol)}&tf=${encodeURIComponent(tf)}`,
          { credentials: 'include', signal: req.signal }
        )
        if (!res.ok) {
          throw new Error(`Could not load chart data for ${req.symbol} (${res.status})`)
        }
        const payload = await res.json()
        if (payload.error) {
          throw new Error(payload.error)
        }
        if (onMeta) {
          onMeta({
            sym: payload.sym || req.symbol,
            tf: payload.tf || tf,
            ltp: payload.ltp ?? null,
            prev: payload.prev ?? null,
            source: payload.source || 'public',
          })
        }
        const raw: Array<{
          time: number
          open: number
          high: number
          low: number
          close: number
          volume?: number
        }> = payload.candles || []

        bars = raw
          .filter(
            (c) =>
              Number.isFinite(c.time) &&
              Number.isFinite(c.open) &&
              Number.isFinite(c.high) &&
              Number.isFinite(c.low) &&
              Number.isFinite(c.close)
          )
          .map((c) => ({
            time: Math.round(c.time),
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            ...(Number.isFinite(c.volume) ? { volume: Math.round(c.volume as number) } : {}),
          }))
          .sort((a, b) => a.time - b.time)

        cache.set(cacheKey, bars)
      }

      if (bars.length === 0) return []

      // If DataLoadingController is paging older history before our earliest bar, return []
      if (Number.isFinite(req.to) && (req.to as number) < bars[0].time) {
        return []
      }
      if (Number.isFinite(req.from) || Number.isFinite(req.to)) {
        const from = Number.isFinite(req.from) ? (req.from as number) : -Infinity
        const to = Number.isFinite(req.to) ? (req.to as number) : Infinity
        return bars.filter((b) => b.time >= from && b.time <= to)
      }
      return bars
    },
  }
}
