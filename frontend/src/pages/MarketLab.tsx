import {
  Activity,
  BarChart3,
  ChevronLeft,
  ExternalLink,
  FlaskConical,
  Layers,
  RefreshCw,
  Search,
  Sparkles,
  TrendingUp,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { OpenAlgoChart } from '@/components/chart/OpenAlgoChart'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  createMarketLabFeed,
  type MarketLabChartMeta,
} from '@/lib/chart/feeds/marketLabFeed'
import { chartHref } from '@/lib/trading/chartLink'
import { cn } from '@/lib/utils'
import { useThemeStore } from '@/stores/themeStore'

type LabTab = 'smart' | 'sector' | 'lab'

interface ShoonyaStatus {
  connected: boolean
  broker: string | null
  source: string
}

interface LabStatus {
  ready: boolean
  progress?: string
  time?: string | null
  classified?: number
  history?: number
  shoonya?: ShoonyaStatus
}

interface ChartTarget {
  symbol: string
  exchange: string
  interval: string
  strat?: string | null
}

interface ResearchReport {
  error?: string
  sym?: string
  name?: string
  sector?: string
  industry?: string
  score?: number
  summary?: string
  verdict?: string
  strengths?: string[]
  weaknesses?: string[]
  valuation?: Record<string, string | number | null>
}

interface LabTrade {
  t_in: number
  t_out?: number
  p_in: number
  p_out?: number
  stop?: number
  target?: number
  R?: number
  pct?: number
  strat?: string
  status?: string
}

interface SearchHit {
  type: 'stock' | 'sector'
  sym?: string
  name?: string
  pct?: number | null
}

const INDEX_EXCHANGES: Record<string, string> = {
  NIFTY: 'NSE_INDEX',
  BANKNIFTY: 'NSE_INDEX',
  FINNIFTY: 'NSE_INDEX',
  MIDCPNIFTY: 'NSE_INDEX',
  INDIAVIX: 'NSE_INDEX',
  SENSEX: 'BSE_INDEX',
}

function resolveExchange(sym: string): string {
  return INDEX_EXCHANGES[sym.toUpperCase()] ?? 'NSE'
}

function toChartInterval(tf?: string | null): string {
  const v = (tf || '1d').toLowerCase()
  if (v === '1m') return '1m'
  if (v === '5m') return '5m'
  if (v === '15m') return '15m'
  if (v === '60m' || v === '1h') return '1h'
  return 'D'
}

const INTERVAL_OPTIONS = [
  { value: '1m', label: '1m' },
  { value: '5m', label: '5m' },
  { value: '15m', label: '15m' },
  { value: '1h', label: '1h' },
  { value: 'D', label: '1D' },
]

export default function MarketLab() {
  const navigate = useNavigate()
  const themeMode = useThemeStore((s) => s.mode)
  const [activeTab, setActiveTab] = useState<LabTab>('smart')
  const [status, setStatus] = useState<LabStatus | null>(null)
  const [quickSym, setQuickSym] = useState('')
  const [searchHits, setSearchHits] = useState<SearchHit[]>([])
  const [searchOpen, setSearchOpen] = useState(false)
  const [iframeKey, setIframeKey] = useState(0)
  const [pendingLabSym, setPendingLabSym] = useState<string | null>(null)

  // Shoonya chart modal state
  const [chartTarget, setChartTarget] = useState<ChartTarget | null>(null)
  const [chartMeta, setChartMeta] = useState<MarketLabChartMeta | null>(null)
  const [detailTab, setDetailTab] = useState<'chart' | 'research' | 'signals'>('chart')
  const [research, setResearch] = useState<ResearchReport | null>(null)
  const [researchLoading, setResearchLoading] = useState(false)
  const [trades, setTrades] = useState<LabTrade[]>([])
  const [tradesNote, setTradesNote] = useState<string | null>(null)

  const marketLabFeed = useMemo(
    () =>
      createMarketLabFeed((meta) => {
        setChartMeta(meta)
      }),
    []
  )

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/market-lab/status', { credentials: 'include' })
      if (res.ok) {
        setStatus(await res.json())
      }
    } catch {
      // Ignore transient polling errors
    }
  }, [])

  useEffect(() => {
    void fetchStatus()
    const timer = window.setInterval(fetchStatus, 15000)
    return () => window.clearInterval(timer)
  }, [fetchStatus])

  const openShoonyaChart = useCallback(
    (rawSym: string, tf?: string | null, strat?: string | null) => {
      const symbol = rawSym.trim().toUpperCase()
      if (!symbol) return
      const exchange = resolveExchange(symbol)
      const defaultTf = exchange === 'NSE' ? tf || '1d' : tf || '5m'
      setChartMeta(null)
      setResearch(null)
      setTrades([])
      setTradesNote(null)
      setDetailTab('chart')
      setChartTarget({
        symbol,
        exchange,
        interval: toChartInterval(defaultTf),
        strat: strat ?? null,
      })
    },
    []
  )

  // Listen for chart open requests from embedded Market Lab modules
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return
      const data = event.data
      if (data && data.type === 'OPEN_SHOONYA_CHART' && typeof data.symbol === 'string') {
        openShoonyaChart(data.symbol, data.tf, data.strat)
      } else if (data && data.type === 'OPEN_IN_SHOONYA_TERMINAL' && typeof data.symbol === 'string') {
        const sym = data.symbol.trim().toUpperCase()
        navigate(chartHref(sym, resolveExchange(sym)))
      } else if (data && data.type === 'LAB_SHOW_CHART' && typeof data.symbol === 'string') {
        setPendingLabSym(data.symbol.trim().toUpperCase())
        setActiveTab('sector')
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [openShoonyaChart, navigate])

  // Load research note & strategy signals when modal opens
  useEffect(() => {
    if (!chartTarget) return
    const { symbol, exchange, interval, strat } = chartTarget

    if (exchange === 'NSE') {
      setResearchLoading(true)
      fetch(`/api/market-lab/research?sym=${encodeURIComponent(symbol)}`, {
        credentials: 'include',
      })
        .then((r) => r.json())
        .then((d) => setResearch(d))
        .catch(() => setResearch({ error: 'Could not load company research note.' }))
        .finally(() => setResearchLoading(false))
    }

    const tfParam = interval === 'D' ? '1d' : interval === '1h' ? '60m' : interval
    const stratParam = strat ? `&strat=${encodeURIComponent(strat)}` : ''
    fetch(
      `/api/market-lab/lab/trades?sym=${encodeURIComponent(symbol)}&tf=${encodeURIComponent(tfParam)}${stratParam}`,
      { credentials: 'include' }
    )
      .then((r) => r.json())
      .then((d) => {
        setTrades(Array.isArray(d.trades) ? d.trades : [])
        setTradesNote(d.note || null)
      })
      .catch(() => {
        setTrades([])
      })
  }, [chartTarget])

  useEffect(() => {
    const q = quickSym.trim()
    if (q.length < 2) {
      setSearchHits([])
      setSearchOpen(false)
      return
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/market-lab/search?q=${encodeURIComponent(q)}`, {
          credentials: 'include',
        })
        if (res.ok) {
          const rows: SearchHit[] = await res.json()
          const stockHits = rows.filter((r) => r.type === 'stock' && r.sym).slice(0, 8)
          setSearchHits(stockHits)
          setSearchOpen(stockHits.length > 0)
        }
      } catch {
        setSearchHits([])
      }
    }, 180)
    return () => window.clearTimeout(timer)
  }, [quickSym])

  const handleQuickOpen = async (e: React.FormEvent) => {
    e.preventDefault()
    const raw = quickSym.trim().toUpperCase()
    if (!raw) return
    let target = raw
    // If user typed a partial name like KOTAK, resolve to the top matching NSE symbol
    const exactMatch = searchHits.find((h) => h.sym?.toUpperCase() === raw)
    if (!exactMatch && searchHits.length > 0 && searchHits[0].sym) {
      target = searchHits[0].sym.toUpperCase()
    } else if (!exactMatch && !INDEX_EXCHANGES[raw]) {
      try {
        const res = await fetch(`/api/market-lab/search?q=${encodeURIComponent(raw)}`, {
          credentials: 'include',
        })
        if (res.ok) {
          const rows: SearchHit[] = await res.json()
          const firstStock = rows.find((r) => r.type === 'stock' && r.sym)
          if (firstStock?.sym) target = firstStock.sym.toUpperCase()
        }
      } catch {
        // Use raw input if search fails
      }
    }
    setSearchOpen(false)
    openShoonyaChart(target)
    setQuickSym('')
  }

  const shoonyaConnected = Boolean(status?.shoonya?.connected)
  const viewUrl = `/api/market-lab/view/${activeTab}.html?theme=${themeMode}`

  useEffect(() => {
    const iframe = document.querySelector<HTMLIFrameElement>('iframe[data-market-lab]')
    if (iframe?.contentWindow) {
      iframe.contentWindow.postMessage({ type: 'SET_THEME', theme: themeMode }, window.location.origin)
    }
  }, [themeMode])

  return (
    <div className="flex flex-col h-[calc(100vh-3.5rem)] bg-background">
      {/* Reliable Market Lab Header Bar */}
      <div className="border-b bg-card/80 backdrop-blur px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link
            to="/dashboard"
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground pr-3 border-r border-border transition-colors"
            title="Back to Dashboard"
          >
            <ChevronLeft className="h-4 w-4" />
            <span>Dashboard</span>
          </Link>
          <div className="flex items-center gap-2">
            <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
              <FlaskConical className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-semibold tracking-tight">Market Lab</h1>
                <Badge
                  variant={shoonyaConnected ? 'default' : 'secondary'}
                  className={cn(
                    'text-[10px] px-1.5 py-0 h-5',
                    shoonyaConnected
                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30'
                      : 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30'
                  )}
                >
                  {shoonyaConnected ? 'Shoonya API Active' : 'Public Feed (NSE/Yahoo)'}
                </Badge>
                {status?.ready ? (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 h-5">
                    {status.classified ?? 0} Stocks Ready
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 h-5 animate-pulse">
                    {status?.progress || 'Syncing Market Data...'}
                  </Badge>
                )}
              </div>
              <p className="text-[11px] text-muted-foreground hidden sm:block">
                F&amp;O Smart Money · Sector Rotation · 23 Swing Strategies · Click any stock for Shoonya Chart
              </p>
            </div>
          </div>
        </div>

        {/* Module Switcher Tabs */}
        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as LabTab)}>
          <TabsList className="h-8">
            <TabsTrigger value="smart" className="text-xs gap-1.5 px-3">
              <Activity className="h-3.5 w-3.5" />
              Smart Money
            </TabsTrigger>
            <TabsTrigger value="sector" className="text-xs gap-1.5 px-3">
              <Layers className="h-3.5 w-3.5" />
              Sector Map
            </TabsTrigger>
            <TabsTrigger value="lab" className="text-xs gap-1.5 px-3">
              <TrendingUp className="h-3.5 w-3.5" />
              Swing Lab
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {/* Quick Shoonya Chart Search & Actions */}
        <div className="flex items-center gap-2">
          <form onSubmit={handleQuickOpen} className="flex items-center gap-1.5 relative">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
              <Input
                value={quickSym}
                onChange={(e) => setQuickSym(e.target.value)}
                onFocus={() => searchHits.length > 0 && setSearchOpen(true)}
                onBlur={() => window.setTimeout(() => setSearchOpen(false), 180)}
                placeholder="Open Shoonya chart (e.g. RELIANCE)"
                className="h-8 w-48 sm:w-56 pl-8 text-xs"
              />
              {searchOpen && searchHits.length > 0 && (
                <div className="absolute left-0 top-full mt-1 w-72 rounded-md border bg-popover text-popover-foreground shadow-lg z-50 overflow-hidden">
                  {searchHits.map((hit) => (
                    <button
                      key={hit.sym}
                      type="button"
                      onMouseDown={(ev) => {
                        ev.preventDefault()
                        if (hit.sym) {
                          setSearchOpen(false)
                          setQuickSym('')
                          openShoonyaChart(hit.sym)
                        }
                      }}
                      className="w-full px-3 py-1.5 text-left text-xs hover:bg-muted flex items-center justify-between gap-2"
                    >
                      <span className="font-medium truncate">
                        {hit.sym}{' '}
                        <span className="text-muted-foreground font-normal">{hit.name}</span>
                      </span>
                      {hit.pct != null && (
                        <span
                          className={cn(
                            'font-mono shrink-0',
                            hit.pct >= 0 ? 'text-emerald-500' : 'text-rose-500'
                          )}
                        >
                          {hit.pct >= 0 ? '+' : ''}
                          {hit.pct}%
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <Button type="submit" size="sm" variant="secondary" className="h-8 text-xs">
              Chart
            </Button>
          </form>

          {!shoonyaConnected && (
            <Button asChild size="sm" variant="outline" className="h-8 text-xs hidden md:inline-flex">
              <Link to="/broker-select">Connect Shoonya</Link>
            </Button>
          )}

          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8"
            title="Reload module"
            onClick={() => {
              setIframeKey((k) => k + 1)
              void fetchStatus()
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* Module Workspace */}
      <div className="flex-1 min-h-0 relative bg-muted/20">
        <iframe
          data-market-lab="true"
          key={`${activeTab}-${iframeKey}`}
          src={viewUrl}
          title={`Market Lab - ${activeTab}`}
          className="w-full h-full border-0 block"
          onLoad={(e) => {
            if (activeTab === 'sector' && pendingLabSym) {
              const win = e.currentTarget.contentWindow
              if (win) {
                window.setTimeout(() => {
                  win.postMessage({ type: 'LAB_SHOW', sym: pendingLabSym }, window.location.origin)
                  setPendingLabSym(null)
                }, 400)
              }
            }
          }}
        />
      </div>

      {/* Shoonya Chart + Research + Signals Modal (replaces TradingView modal) */}
      <Dialog open={Boolean(chartTarget)} onOpenChange={(open) => !open && setChartTarget(null)}>
        <DialogContent className="max-w-6xl w-[95vw] h-[88vh] flex flex-col p-0 gap-0 overflow-hidden">
          <DialogHeader className="px-4 py-3 border-b flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-3 flex-wrap">
              <DialogTitle className="text-base font-semibold flex items-center gap-2">
                <BarChart3 className="h-4 w-4 text-primary" />
                {chartTarget?.symbol}
                <Badge variant="outline" className="text-[11px] font-normal">
                  {chartTarget?.exchange}
                </Badge>
              </DialogTitle>

              {chartMeta?.ltp != null && (
                <div className="flex items-center gap-2 text-sm font-mono">
                  <span className="font-semibold">₹{chartMeta.ltp.toLocaleString('en-IN')}</span>
                  {chartMeta.prev ? (
                    <span
                      className={cn(
                        'text-xs',
                        chartMeta.ltp >= chartMeta.prev
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-600 dark:text-rose-400'
                      )}
                    >
                      {chartMeta.ltp >= chartMeta.prev ? '+' : ''}
                      {(((chartMeta.ltp - chartMeta.prev) / chartMeta.prev) * 100).toFixed(2)}%
                    </span>
                  ) : null}
                  <Badge variant="secondary" className="text-[10px]">
                    {chartMeta.source === 'shoonya' ? 'Shoonya Feed' : 'Public Feed'}
                  </Badge>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 pr-6">
              {/* Timeframe Switcher */}
              <div className="flex items-center rounded-md border bg-muted/40 p-0.5">
                {INTERVAL_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() =>
                      setChartTarget((prev) => (prev ? { ...prev, interval: opt.value } : prev))
                    }
                    className={cn(
                      'px-2 py-0.5 text-xs rounded-sm transition-colors',
                      chartTarget?.interval === opt.value
                        ? 'bg-background text-foreground shadow-sm font-medium'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {/* Sub-view Switcher */}
              <div className="flex items-center rounded-md border bg-muted/40 p-0.5">
                <button
                  type="button"
                  onClick={() => setDetailTab('chart')}
                  className={cn(
                    'px-2.5 py-0.5 text-xs rounded-sm transition-colors',
                    detailTab === 'chart'
                      ? 'bg-background text-foreground shadow-sm font-medium'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  Shoonya Chart
                </button>
                <button
                  type="button"
                  onClick={() => setDetailTab('signals')}
                  className={cn(
                    'px-2.5 py-0.5 text-xs rounded-sm transition-colors',
                    detailTab === 'signals'
                      ? 'bg-background text-foreground shadow-sm font-medium'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  Signals ({trades.length})
                </button>
                {chartTarget?.exchange === 'NSE' && (
                  <button
                    type="button"
                    onClick={() => setDetailTab('research')}
                    className={cn(
                      'px-2.5 py-0.5 text-xs rounded-sm transition-colors flex items-center gap-1',
                      detailTab === 'research'
                        ? 'bg-background text-foreground shadow-sm font-medium'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <Sparkles className="h-3 w-3" />
                    Research
                  </button>
                )}
              </div>

              {chartTarget && (
                <Button
                  size="sm"
                  className="h-7 text-xs gap-1.5"
                  onClick={() => {
                    const href = chartHref(chartTarget.symbol, chartTarget.exchange)
                    setChartTarget(null)
                    navigate(href)
                  }}
                >
                  <ExternalLink className="h-3 w-3" />
                  Open in Shoonya Terminal
                </Button>
              )}
            </div>
          </DialogHeader>

          <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
            {detailTab === 'chart' && chartTarget && (
              <div className="flex-1 min-h-0 w-full">
                <OpenAlgoChart
                  feed={marketLabFeed}
                  symbol={chartTarget.symbol}
                  exchange={chartTarget.exchange}
                  interval={chartTarget.interval}
                  intervals={['1m', '5m', '15m', '1h', 'D']}
                  persistKey={`market-lab-${chartTarget.symbol}`}
                  topbar
                  rail
                  statusline
                  indicators
                  volume
                  className="w-full h-full"
                  onIntervalChange={(iv) =>
                    setChartTarget((prev) => (prev ? { ...prev, interval: iv } : prev))
                  }
                />
              </div>
            )}

            {detailTab === 'signals' && (
              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {tradesNote && (
                  <Card className="p-3 text-xs text-muted-foreground">{tradesNote}</Card>
                )}
                {trades.length === 0 ? (
                  <Card className="p-6 text-center text-sm text-muted-foreground">
                    No strategy signals recorded for {chartTarget?.symbol} on this timeframe.
                  </Card>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                    {trades.slice(0, 30).map((t, idx) => (
                      <Card key={idx} className="p-3 text-xs space-y-1.5">
                        <div className="flex items-center justify-between font-medium">
                          <span>{t.strat || 'Swing Setup'}</span>
                          {t.pct != null && (
                            <span
                              className={cn(
                                'font-mono',
                                t.pct >= 0
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-rose-600 dark:text-rose-400'
                              )}
                            >
                              {t.pct >= 0 ? '+' : ''}
                              {t.pct}%
                            </span>
                          )}
                        </div>
                        <div className="text-muted-foreground flex justify-between">
                          <span>Entry: ₹{t.p_in}</span>
                          {t.stop != null && <span>SL: ₹{t.stop}</span>}
                          {t.target != null && <span>Target: ₹{t.target}</span>}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {new Date(t.t_in * 1000).toLocaleDateString('en-IN', {
                            day: '2-digit',
                            month: 'short',
                            year: 'numeric',
                          })}
                          {t.R != null ? ` · ${t.R >= 0 ? '+' : ''}${t.R}R` : ''}
                        </div>
                      </Card>
                    ))}
                  </div>
                )}
              </div>
            )}

            {detailTab === 'research' && (
              <div className="flex-1 overflow-y-auto p-4 space-y-4">
                {researchLoading ? (
                  <div className="text-sm text-muted-foreground p-6 text-center">
                    Loading company research note...
                  </div>
                ) : research?.error ? (
                  <Card className="p-6 text-sm text-muted-foreground">{research.error}</Card>
                ) : research ? (
                  <div className="space-y-4">
                    <Card className="p-4 space-y-2">
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="font-semibold text-base">
                            {research.name || chartTarget?.symbol}
                          </h3>
                          <p className="text-xs text-muted-foreground">
                            {research.sector} {research.industry ? `· ${research.industry}` : ''}
                          </p>
                        </div>
                        {research.score != null && (
                          <Badge className="text-sm px-3 py-1">
                            Score: {research.score}/100
                          </Badge>
                        )}
                      </div>
                      {research.summary && (
                        <p className="text-sm text-muted-foreground leading-relaxed">
                          {research.summary}
                        </p>
                      )}
                      {research.verdict && (
                        <p className="text-xs font-medium text-primary">{research.verdict}</p>
                      )}
                    </Card>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {research.strengths && research.strengths.length > 0 && (
                        <Card className="p-4 space-y-2">
                          <h4 className="text-xs font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                            Strengths
                          </h4>
                          <ul className="text-xs space-y-1.5 list-disc pl-4 text-muted-foreground">
                            {research.strengths.map((s, i) => (
                              <li key={i}>{s}</li>
                            ))}
                          </ul>
                        </Card>
                      )}
                      {research.weaknesses && research.weaknesses.length > 0 && (
                        <Card className="p-4 space-y-2">
                          <h4 className="text-xs font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                            Weaknesses
                          </h4>
                          <ul className="text-xs space-y-1.5 list-disc pl-4 text-muted-foreground">
                            {research.weaknesses.map((w, i) => (
                              <li key={i}>{w}</li>
                            ))}
                          </ul>
                        </Card>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
