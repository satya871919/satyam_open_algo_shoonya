import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type StrikeProfileResponse, strikeProfileApi } from '@/api/strike-profile'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { formatExposure, shortExpiryLabel, toApiExpiry } from '@/lib/strikeProfile'
import {
  analyzeGexProfile,
  buildSnapshotMap,
  detectIndexFromSymbol,
  type GexSnapshotMap,
  type IndexSelection,
  type TradeSignal,
} from '@/lib/trading/gexSignal'
import type { GexChartLevels } from '@/lib/trading/terminal'
import { cn } from '@/lib/utils'
import { PANEL_HEADER, PanelShell } from './panelShell'

const INDEX_OPTIONS: Array<{ label: string; value: IndexSelection['underlying']; exchange: 'NFO' | 'BFO' }> = [
  { label: 'NIFTY', value: 'NIFTY', exchange: 'NFO' },
  { label: 'BANKNIFTY', value: 'BANKNIFTY', exchange: 'NFO' },
  { label: 'SENSEX', value: 'SENSEX', exchange: 'BFO' },
]

interface Props {
  activeSymbol?: string | null
  onSyncChartLevels?: (levels: GexChartLevels | null) => void
}

function signalBadgeClass(signal: TradeSignal): string {
  switch (signal) {
    case 'STRONG_BUY':
      return 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
    case 'BUY':
      return 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
    case 'STRONG_SELL':
      return 'bg-rose-500/20 text-rose-400 border-rose-500/40'
    case 'SELL':
      return 'bg-rose-500/10 text-rose-300 border-rose-500/30'
    default:
      return 'bg-amber-500/10 text-amber-300 border-amber-500/30'
  }
}

function signalLabel(signal: TradeSignal): string {
  switch (signal) {
    case 'STRONG_BUY':
      return 'STRONG BUY (CE)'
    case 'BUY':
      return 'BUY BIAS (CE)'
    case 'STRONG_SELL':
      return 'STRONG SELL (PE)'
    case 'SELL':
      return 'SELL BIAS (PE)'
    default:
      return 'NO TRADE / WAIT'
  }
}

/**
 * ASND-style semi-circular Gamma Balance gauge showing Call vs Put tilt.
 */
function GammaBalanceGauge({
  netGex,
  callGex,
  putGexAbs,
  netDex,
  dominantSide,
  dominanceRatio,
  isTwoToOne,
}: {
  netGex: number
  callGex: number
  putGexAbs: number
  netDex: number
  dominantSide: 'CALL' | 'PUT' | 'BALANCED'
  dominanceRatio: number
  isTwoToOne: boolean
}) {
  const total = callGex + putGexAbs
  // Tilt in [-1, 1]: -1 = 100% Put, +1 = 100% Call
  const tilt = total > 0 ? (callGex - putGexAbs) / total : 0
  const needleAngle = tilt * 75 // degrees from vertical

  return (
    <div className="rounded-lg border border-border/60 bg-card/60 p-2.5">
      <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-muted-foreground">
        <span>Gamma Balance (Cr)</span>
        <span
          className={cn(
            'rounded px-1.5 py-0.5 font-semibold',
            dominantSide === 'CALL'
              ? 'bg-emerald-500/15 text-emerald-400'
              : dominantSide === 'PUT'
                ? 'bg-rose-500/15 text-rose-400'
                : 'bg-muted text-muted-foreground'
          )}
        >
          {dominantSide === 'CALL'
            ? 'Call-tilted'
            : dominantSide === 'PUT'
              ? 'Put-tilted'
              : 'Balanced'}
        </span>
      </div>

      <div className="relative mt-1 flex flex-col items-center">
        <svg viewBox="0 0 180 96" className="h-20 w-44" aria-hidden="true">
          {/* Background arc */}
          <path
            d="M 20 84 A 70 70 0 0 1 160 84"
            fill="none"
            stroke="currentColor"
            strokeWidth="8"
            strokeLinecap="round"
            className="text-muted/40"
          />
          {/* Left (Put) arc */}
          <path
            d="M 20 84 A 70 70 0 0 1 90 14"
            fill="none"
            stroke="#ef4444"
            strokeWidth="8"
            strokeLinecap="round"
            strokeOpacity={dominantSide === 'PUT' ? 0.9 : 0.35}
          />
          {/* Right (Call) arc */}
          <path
            d="M 90 14 A 70 70 0 0 1 160 84"
            fill="none"
            stroke="#22c55e"
            strokeWidth="8"
            strokeLinecap="round"
            strokeOpacity={dominantSide === 'CALL' ? 0.9 : 0.35}
          />
          {/* Needle */}
          <g transform={`translate(90, 84) rotate(${needleAngle})`}>
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="-56"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              className="text-foreground"
            />
            <circle cx="0" cy="0" r="4" fill="currentColor" className="text-foreground" />
          </g>
        </svg>

        <div className="-mt-3 text-center">
          <div
            className={cn(
              'font-mono text-lg font-bold tabular-nums',
              netGex >= 0 ? 'text-emerald-400' : 'text-rose-400'
            )}
          >
            {formatExposure(netGex, true)} Cr
          </div>
          <div className="mt-0.5 flex items-center justify-center gap-2 text-[11px] font-mono">
            <span className="text-emerald-400">Calls {formatExposure(callGex)}</span>
            <span className="text-muted-foreground">·</span>
            <span className="text-rose-400">Puts {formatExposure(putGexAbs)}</span>
          </div>
        </div>
      </div>

      <div className="mt-2 grid grid-cols-2 gap-1.5 border-t border-border/50 pt-2 text-[11px]">
        <div className="flex items-center justify-between rounded bg-muted/30 px-2 py-1">
          <span className="text-muted-foreground">Ratio</span>
          <span
            className={cn(
              'font-mono font-semibold',
              isTwoToOne ? 'text-amber-400' : 'text-foreground'
            )}
          >
            {dominanceRatio >= 50 ? '50+' : dominanceRatio.toFixed(1)} to 1
          </span>
        </div>
        <div className="flex items-center justify-between rounded bg-muted/30 px-2 py-1">
          <span className="text-muted-foreground">Net DEX</span>
          <span
            className={cn(
              'font-mono font-semibold',
              netDex >= 0 ? 'text-emerald-400' : 'text-rose-400'
            )}
          >
            {formatExposure(netDex, true)}
          </span>
        </div>
      </div>
    </div>
  )
}

export function GexPanel({ activeSymbol, onSyncChartLevels }: Props) {
  const detected = useMemo(() => detectIndexFromSymbol(activeSymbol), [activeSymbol])

  const [selectedIndex, setSelectedIndex] = useState<IndexSelection>(
    () => detected ?? { exchange: 'NFO', underlying: 'NIFTY' }
  )
  const [expiries, setExpiries] = useState<string[]>([])
  const [selectedExpiry, setSelectedExpiry] = useState<string>('')
  const [metric, setMetric] = useState<'gex' | 'dex'>('gex')
  const [syncChart, setSyncChart] = useState(true)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [profile, setProfile] = useState<StrikeProfileResponse | null>(null)

  const prevSnapshotRef = useRef<GexSnapshotMap | null>(null)
  const requestIdRef = useRef(0)

  // Follow chart symbol when switching between NIFTY, BANKNIFTY, SENSEX
  useEffect(() => {
    if (detected) {
      setSelectedIndex((prev) =>
        prev.underlying === detected.underlying && prev.exchange === detected.exchange
          ? prev
          : detected
      )
    }
  }, [detected])

  // Load expiries whenever selected index changes
  useEffect(() => {
    let cancelled = false
    setExpiries([])
    setSelectedExpiry('')
    setProfile(null)
    prevSnapshotRef.current = null

    strikeProfileApi
      .getExpiries(selectedIndex.exchange, selectedIndex.underlying)
      .then((res) => {
        if (cancelled) return
        if (res.status === 'success' && res.expiries.length > 0) {
          setExpiries(res.expiries)
          setSelectedExpiry(res.expiries[0])
        } else {
          setError(res.status === 'error' ? 'No expiries found' : 'No expiries available')
        }
      })
      .catch(() => {
        if (!cancelled) setError('Failed to fetch expiries')
      })

    return () => {
      cancelled = true
    }
  }, [selectedIndex.exchange, selectedIndex.underlying])

  const fetchGex = useCallback(async () => {
    if (!selectedExpiry) return
    const reqId = ++requestIdRef.current
    setLoading(true)
    setError(null)
    try {
      const apiExpiry = toApiExpiry(selectedExpiry)
      const res = await strikeProfileApi.getProfileData({
        underlying: selectedIndex.underlying,
        exchange: selectedIndex.exchange,
        expiry_dates: [apiExpiry],
        range_pct: 2,
      })
      if (reqId !== requestIdRef.current) return
      if (res.status !== 'success') {
        setError(res.message || 'Failed to load GEX data')
        return
      }
      setProfile(res)
    } catch {
      if (reqId === requestIdRef.current) {
        setError('Could not fetch GEX/DEX data')
      }
    } finally {
      if (reqId === requestIdRef.current) setLoading(false)
    }
  }, [selectedExpiry, selectedIndex.exchange, selectedIndex.underlying])

  useEffect(() => {
    void fetchGex()
  }, [fetchGex])

  useEffect(() => {
    if (!autoRefresh || !selectedExpiry) return
    const id = setInterval(() => {
      void fetchGex()
    }, 30_000)
    return () => clearInterval(id)
  }, [autoRefresh, selectedExpiry, fetchGex])

  const analysis = useMemo(() => {
    if (!profile?.strikes || !profile.expiries?.[0]?.cells || !profile.spot_price) return null
    return analyzeGexProfile({
      strikes: profile.strikes,
      cells: profile.expiries[0].cells,
      spot: profile.spot_price,
      flip: profile.flip ?? null,
      callWall: profile.call_wall ?? null,
      putWall: profile.put_wall ?? null,
      prevSnapshot: prevSnapshotRef.current,
    })
  }, [profile])

  // Save snapshot after analysis for outgrowing-strike detection on next refresh
  useEffect(() => {
    if (analysis) {
      prevSnapshotRef.current = buildSnapshotMap(analysis.rows)
    }
  }, [analysis])

  // Sync horizontal levels onto the active chart (works across any timeframe)
  useEffect(() => {
    if (!onSyncChartLevels) return
    if (!syncChart || !analysis) {
      onSyncChartLevels(null)
      return
    }
    onSyncChartLevels({
      callWall: analysis.callWall,
      putWall: analysis.putWall,
      flip: analysis.flip,
      magnet: analysis.magnetStrike,
    })
  }, [analysis, onSyncChartLevels, syncChart])

  // Clean up chart lines when panel unmounts
  useEffect(() => {
    return () => {
      onSyncChartLevels?.(null)
    }
  }, [onSyncChartLevels])

  const maxBarAbs = useMemo(() => {
    if (!analysis) return 1
    let m = 0.1
    for (const r of analysis.rows) {
      if (metric === 'gex') {
        m = Math.max(m, r.callGex, r.putGexAbs)
      } else {
        m = Math.max(m, Math.abs(r.dex))
      }
    }
    return m
  }, [analysis, metric])

  // Show top ~17 strikes centered around spot so the panel stays scannable
  const visibleRows = useMemo(() => {
    if (!analysis) return []
    const rows = analysis.rows
    if (rows.length <= 17) return rows
    let nearestIdx = 0
    let bestDiff = Infinity
    rows.forEach((r, idx) => {
      const diff = Math.abs(r.strike - analysis.spot)
      if (diff < bestDiff) {
        bestDiff = diff
        nearestIdx = idx
      }
    })
    const start = Math.max(0, nearestIdx - 8)
    return rows.slice(start, start + 17)
  }, [analysis])

  return (
    <PanelShell
      id="oa-panel-gex"
      label="GEX / DEX"
      storageKey="oa-trading-gex-width"
      defaultWidth={360}
    >
      <div className={PANEL_HEADER}>
        <div className="flex items-center gap-1.5">
          <Select
            value={selectedIndex.underlying}
            onValueChange={(val) => {
              const found = INDEX_OPTIONS.find((o) => o.value === val)
              if (found) setSelectedIndex({ exchange: found.exchange, underlying: found.value })
            }}
          >
            <SelectTrigger className="h-7 w-[108px] text-xs font-medium">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {INDEX_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value} className="text-xs">
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select value={selectedExpiry} onValueChange={setSelectedExpiry} disabled={!expiries.length}>
            <SelectTrigger className="h-7 w-[92px] text-xs">
              <SelectValue placeholder="Expiry" />
            </SelectTrigger>
            <SelectContent>
              {expiries.map((exp) => (
                <SelectItem key={exp} value={exp} className="text-xs">
                  {shortExpiryLabel(toApiExpiry(exp))}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant={syncChart ? 'default' : 'outline'}
            size="sm"
            className="h-7 px-2 text-[11px]"
            onClick={() => setSyncChart((v) => !v)}
            title="Plot Call Wall, Put Wall, Flip & Magnet lines on the chart (any timeframe)"
          >
            Lines {syncChart ? 'On' : 'Off'}
          </Button>
          <Button
            type="button"
            variant={autoRefresh ? 'secondary' : 'ghost'}
            size="sm"
            className="h-7 px-1.5 text-[11px]"
            onClick={() => setAutoRefresh((v) => !v)}
            title="Auto-refresh every 30s"
          >
            30s
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => void fetchGex()}
            disabled={loading}
            aria-label="Refresh GEX"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          </Button>
        </div>
      </div>

      <div className="flex-1 space-y-2.5 overflow-y-auto p-2.5 text-xs">
        {error && (
          <div className="rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-rose-300">
            {error}
          </div>
        )}

        {!analysis && !error && (
          <div className="py-8 text-center text-muted-foreground">
            {loading ? 'Loading live GEX & DEX...' : 'Select an index & expiry to load GEX'}
          </div>
        )}

        {analysis && (
          <>
            <GammaBalanceGauge
              netGex={analysis.netGex}
              callGex={analysis.totalCallGex}
              putGexAbs={analysis.totalPutGexAbs}
              netDex={analysis.netDex}
              dominantSide={analysis.dominantSide}
              dominanceRatio={analysis.dominanceRatio}
              isTwoToOne={analysis.isTwoToOne}
            />

            {/* 3-Step Qualifier Card */}
            <div className="rounded-lg border border-border/60 bg-card/60 p-2.5 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  3-Step Intraday Setup
                </span>
                <span
                  className={cn(
                    'rounded border px-1.5 py-0.5 text-[10px] font-semibold',
                    signalBadgeClass(analysis.signal)
                  )}
                >
                  {signalLabel(analysis.signal)}
                </span>
              </div>

              <div className="text-[11px] text-foreground/90">{analysis.signalReason}</div>

              <div className="grid grid-cols-3 gap-1 pt-1 text-[10px] font-mono">
                <div className="rounded bg-emerald-500/10 px-1.5 py-1 text-center">
                  <div className="text-muted-foreground">CALL WALL</div>
                  <div className="font-semibold text-emerald-400">
                    {analysis.callWall ?? '--'}
                  </div>
                  {analysis.callWallChgOi !== null && (
                    <div
                      className={cn(
                        'text-[9px]',
                        analysis.callWallChgOi >= 0 ? 'text-emerald-300/80' : 'text-amber-400'
                      )}
                    >
                      {analysis.callWallChgOi >= 0 ? 'Writing' : 'Unwind'}
                    </div>
                  )}
                </div>
                <div className="rounded bg-amber-500/10 px-1.5 py-1 text-center">
                  <div className="text-muted-foreground">FLIP</div>
                  <div className="font-semibold text-amber-400">
                    {analysis.flip ? Math.round(analysis.flip) : '--'}
                  </div>
                  <div className="text-[9px] text-muted-foreground">
                    ΔGEX {formatExposure(analysis.flowNetGex, true)}
                  </div>
                </div>
                <div className="rounded bg-rose-500/10 px-1.5 py-1 text-center">
                  <div className="text-muted-foreground">PUT WALL</div>
                  <div className="font-semibold text-rose-400">
                    {analysis.putWall ?? '--'}
                  </div>
                  {analysis.putWallChgOi !== null && (
                    <div
                      className={cn(
                        'text-[9px]',
                        analysis.putWallChgOi >= 0 ? 'text-rose-300/80' : 'text-amber-400'
                      )}
                    >
                      {analysis.putWallChgOi >= 0 ? 'Writing' : 'Unwind'}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-border/40 pt-1.5 text-[10px]">
                <span className="text-muted-foreground">
                  Regime:{' '}
                  <strong
                    className={
                      analysis.regime === 'TRENDING' ? 'text-amber-400' : 'text-sky-400'
                    }
                  >
                    {analysis.regime === 'TRENDING'
                      ? 'Negative Gamma (Fast)'
                      : analysis.regime === 'RANGE_BOUND'
                        ? 'Positive Gamma (Pin/Slow)'
                        : 'Unknown'}
                  </strong>
                </span>
                {analysis.magnetStrike && (
                  <span className="font-mono font-semibold text-purple-400">
                    Target: {analysis.magnetStrike}
                    {analysis.outgrowingStrike === analysis.magnetStrike ? ' ⚡' : ''}
                  </span>
                )}
              </div>
            </div>

            {/* ASND-Style Strike Graph */}
            <div className="rounded-lg border border-border/60 bg-card/60 p-2">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {metric === 'gex' ? 'GEX Graph (Cr)' : 'DEX Graph (Cr)'} · Spot{' '}
                  <span className="font-mono text-amber-400">{analysis.spot.toFixed(1)}</span>
                </span>
                <div className="flex rounded border border-border/60 p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => setMetric('gex')}
                    className={cn(
                      'rounded px-1.5 py-0.5 font-medium',
                      metric === 'gex' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
                    )}
                  >
                    GEX
                  </button>
                  <button
                    type="button"
                    onClick={() => setMetric('dex')}
                    className={cn(
                      'rounded px-1.5 py-0.5 font-medium',
                      metric === 'dex' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
                    )}
                  >
                    DEX
                  </button>
                </div>
              </div>

              <div className="space-y-1">
                {visibleRows.map((row, idx) => {
                  const nextRow = visibleRows[idx + 1]
                  const showSpotHere =
                    nextRow && row.strike >= analysis.spot && nextRow.strike < analysis.spot
                  const callPct =
                    metric === 'gex'
                      ? Math.min(100, (row.callGex / maxBarAbs) * 100)
                      : row.dex > 0
                        ? Math.min(100, (row.dex / maxBarAbs) * 100)
                        : 0
                  const putPct =
                    metric === 'gex'
                      ? Math.min(100, (row.putGexAbs / maxBarAbs) * 100)
                      : row.dex < 0
                        ? Math.min(100, (Math.abs(row.dex) / maxBarAbs) * 100)
                        : 0

                  return (
                    <div key={row.strike}>
                      <div
                        className={cn(
                          'grid grid-cols-[1fr_54px_1fr] items-center gap-1 rounded px-1 py-0.5 text-[10px] font-mono',
                          row.isOutgrowing && 'bg-purple-500/15 ring-1 ring-purple-500/40',
                          !row.isOutgrowing && row.isCallWall && 'bg-emerald-500/10',
                          !row.isOutgrowing && row.isPutWall && 'bg-rose-500/10'
                        )}
                      >
                        {/* Left: Call bar (grows right-to-left) */}
                        <div className="flex items-center justify-end gap-1">
                          <span className="text-[9px] text-emerald-400/90">
                            {metric === 'gex'
                              ? row.callGex > 0.05
                                ? formatExposure(row.callGex)
                                : ''
                              : row.dex > 0.05
                                ? formatExposure(row.dex)
                                : ''}
                          </span>
                          <div className="h-2.5 w-14 overflow-hidden rounded-sm bg-muted/30">
                            <div
                              className="ml-auto h-full bg-emerald-500/80"
                              style={{ width: `${callPct}%` }}
                            />
                          </div>
                        </div>

                        {/* Center: Strike */}
                        <div className="text-center font-semibold text-foreground/90">
                          {row.strike}
                          {row.isOutgrowing && (
                            <span className="ml-0.5 text-[9px] text-purple-400" title="Outgrowing">
                              ⚡
                            </span>
                          )}
                        </div>

                        {/* Right: Put bar (grows left-to-right) */}
                        <div className="flex items-center gap-1">
                          <div className="h-2.5 w-14 overflow-hidden rounded-sm bg-muted/30">
                            <div
                              className="h-full bg-rose-500/80"
                              style={{ width: `${putPct}%` }}
                            />
                          </div>
                          <span className="text-[9px] text-rose-400/90">
                            {metric === 'gex'
                              ? row.putGexAbs > 0.05
                                ? formatExposure(row.putGexAbs)
                                : ''
                              : row.dex < -0.05
                                ? formatExposure(Math.abs(row.dex))
                                : ''}
                          </span>
                        </div>
                      </div>

                      {showSpotHere && (
                        <div className="my-0.5 flex items-center gap-1.5 px-1">
                          <div className="h-px flex-1 border-t border-dashed border-amber-400/70" />
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.2 font-mono text-[9px] font-semibold text-amber-300">
                            SPOT {analysis.spot.toFixed(1)}
                          </span>
                          <div className="h-px flex-1 border-t border-dashed border-amber-400/70" />
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </>
        )}
      </div>
    </PanelShell>
  )
}
