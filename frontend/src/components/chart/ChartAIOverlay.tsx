import { RefreshCw, Sparkles, X } from 'lucide-react'
import { useCallback, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface ChartContextLike {
  symbol?: string
  exchange?: string
  interval?: string
}

interface OverlayResponse {
  status: string
  symbol: string
  exchange: string
  interval: string
  kronos?: {
    status: string
    engine?: string
    direction?: string
    last_close?: number
    predicted_close?: number
    predicted_high?: number
    predicted_low?: number
    expected_move_pct?: number
    confidence?: number
    message?: string
  }
  ultron?: {
    status: string
    trend?: string
    score?: number
    ema20?: number
    ema50?: number
    rsi_14?: number | null
    smc_untouched_fvgs?: { bullish?: number; bearish?: number }
    message?: string
  }
}

export function ChartAIOverlay({
  readChartContext,
}: {
  readChartContext: () => ChartContextLike | null
}) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<OverlayResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const fetchOverlay = useCallback(async () => {
    const ctx = readChartContext()
    const sym = (ctx?.symbol || 'NIFTY').trim()
    const exch = (ctx?.exchange || 'NSE_INDEX').trim()
    const tf = (ctx?.interval || '5m').trim()
    setLoading(true)
    setErr(null)
    try {
      const res = await fetch(
        `/api/v1/ai/overlay?symbol=${encodeURIComponent(sym)}&exchange=${encodeURIComponent(exch)}&interval=${encodeURIComponent(tf)}`,
        { credentials: 'include' }
      )
      const json = (await res.json()) as OverlayResponse
      if (!res.ok || json.status !== 'success') {
        throw new Error('Failed to load AI overlay')
      }
      setData(json)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Error loading AI overlay')
    } finally {
      setLoading(false)
    }
  }, [readChartContext])

  const handleToggle = () => {
    const next = !open
    setOpen(next)
    if (next) {
      void fetchOverlay()
    }
  }

  const k = data?.kronos
  const u = data?.ultron

  return (
    <>
      <Button
        variant={open ? 'secondary' : 'ghost'}
        size="sm"
        onClick={handleToggle}
        className={cn(
          'h-7 gap-1 px-2 text-[11px] font-medium',
          open && 'border border-violet-500/50 bg-violet-500/15 text-violet-400'
        )}
        title="Show Kronos Forecast + MWS-Ultron SMC Overlay for active chart"
      >
        <Sparkles className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">AI Forecast</span>
      </Button>

      {open && (
        <div className="fixed right-4 top-12 z-50 w-80 rounded-lg border bg-card/95 p-3 shadow-2xl backdrop-blur supports-[backdrop-filter]:bg-card/85 text-xs">
          <div className="flex items-center justify-between border-b pb-2 mb-2">
            <div className="flex items-center gap-1.5 font-semibold">
              <Sparkles className="h-3.5 w-3.5 text-violet-400" />
              <span>
                {data ? `${data.symbol} (${data.interval})` : 'Kronos + Ultron AI'}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={() => void fetchOverlay()}
                disabled={loading}
                title="Refresh AI Forecast"
              >
                <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={() => setOpen(false)}
                title="Close"
              >
                <X className="h-3 w-3" />
              </Button>
            </div>
          </div>

          {err ? (
            <div className="text-rose-400 py-2">{err}</div>
          ) : loading && !data ? (
            <div className="text-muted-foreground py-3">Running Kronos &amp; Ultron...</div>
          ) : (
            <div className="space-y-2.5">
              {/* Kronos Section */}
              <div className="rounded border bg-muted/30 p-2 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[11px] text-muted-foreground uppercase">
                    Kronos Next-Candle
                  </span>
                  {k?.direction && (
                    <Badge
                      variant="outline"
                      className={cn(
                        'text-[10px] px-1.5 py-0',
                        k.direction === 'BULLISH'
                          ? 'border-emerald-500/50 text-emerald-400'
                          : k.direction === 'BEARISH'
                            ? 'border-rose-500/50 text-rose-400'
                            : 'text-muted-foreground'
                      )}
                    >
                      {k.direction}
                    </Badge>
                  )}
                </div>
                {k?.status === 'success' ? (
                  <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[11px]">
                    <span className="text-muted-foreground">Pred Close:</span>
                    <span className="text-right font-mono font-semibold">
                      {k.predicted_close} ({k.expected_move_pct != null && k.expected_move_pct >= 0 ? '+' : ''}
                      {k.expected_move_pct}%)
                    </span>
                    <span className="text-muted-foreground">Pred Range:</span>
                    <span className="text-right font-mono">
                      {k.predicted_low} – {k.predicted_high}
                    </span>
                    <span className="text-muted-foreground">Confidence:</span>
                    <span className="text-right font-mono">
                      {k.confidence != null ? `${Math.round(k.confidence * 100)}%` : '-'}
                    </span>
                  </div>
                ) : (
                  <div className="text-muted-foreground text-[11px]">{k?.message || 'Unavailable'}</div>
                )}
              </div>

              {/* MWS-Ultron + SMC Section */}
              <div className="rounded border bg-muted/30 p-2 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[11px] text-muted-foreground uppercase">
                    MWS-Ultron + SMC
                  </span>
                  {u?.trend && (
                    <Badge
                      variant="outline"
                      className={cn(
                        'text-[10px] px-1.5 py-0',
                        u.trend === 'BULLISH'
                          ? 'border-emerald-500/50 text-emerald-400'
                          : u.trend === 'BEARISH'
                            ? 'border-rose-500/50 text-rose-400'
                            : 'text-muted-foreground'
                      )}
                    >
                      {u.trend} ({u.score != null && u.score > 0 ? `+${u.score}` : u.score})
                    </Badge>
                  )}
                </div>
                {u?.status === 'success' ? (
                  <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[11px]">
                    <span className="text-muted-foreground">EMA 20 / 50:</span>
                    <span className="text-right font-mono">
                      {u.ema20} / {u.ema50}
                    </span>
                    <span className="text-muted-foreground">RSI (14):</span>
                    <span className="text-right font-mono">{u.rsi_14 ?? '-'}</span>
                    <span className="text-muted-foreground">Untouched FVG:</span>
                    <span className="text-right font-mono">
                      {u.smc_untouched_fvgs?.bullish ?? 0} Bull / {u.smc_untouched_fvgs?.bearish ?? 0} Bear
                    </span>
                  </div>
                ) : (
                  <div className="text-muted-foreground text-[11px]">{u?.message || 'Unavailable'}</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  )
}
