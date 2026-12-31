import {
  Activity,
  BarChart3,
  ChevronLeft,
  ExternalLink,
  FlaskConical,
  Layers,
  Maximize2,
  Minimize2,
  RefreshCw,
  Search,
  Sparkles,
  TrendingUp,
  X,
} from 'lucide-react'
import { registerTransformChartTypes } from 'openalgo-charts/transform'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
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

type LabTab = 'smart' | 'orderflow' | 'sector' | 'lab'
const VALID_LAB_TABS = new Set<LabTab>(['smart', 'orderflow', 'sector', 'lab'])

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
  side?: number
  reason?: string
  strat?: string
  status?: string
}

interface LabTradesSummary {
  n?: number
  win?: number | null
  totR?: number
  avgR?: number | null
  pct?: number
}

type SearchCategory = 'all' | 'index' | 'cash' | 'fno' | 'currency' | 'commodity'

interface SymbolSearchRow {
  symbol: string
  name?: string
  exchange: string
  instrumenttype?: string
}

const SEARCH_CATEGORIES: Array<{ id: SearchCategory; label: string; exchange?: string }> = [
  { id: 'all', label: 'ALL' },
  { id: 'index', label: 'Index', exchange: 'NSE_INDEX,BSE_INDEX' },
  { id: 'cash', label: 'Cash', exchange: 'NSE,BSE' },
  { id: 'fno', label: 'F&O', exchange: 'NFO,BFO' },
  { id: 'currency', label: 'Currency', exchange: 'CDS,BCD' },
  { id: 'commodity', label: 'Commodity', exchange: 'MCX,NCDEX' },
]

function highlightMatch(text: string, query: string) {
  const q = query.trim()
  if (!q) return text
  const idx = text.toUpperCase().indexOf(q.toUpperCase())
  if (idx === -1) return text
  return (
    <>
      {text.slice(0, idx)}
      <span className="text-primary font-semibold">{text.slice(idx, idx + q.length)}</span>
      {text.slice(idx + q.length)}
    </>
  )
}

registerTransformChartTypes()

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
  const [searchParams, setSearchParams] = useSearchParams()
  const themeMode = useThemeStore((s) => s.mode)
  const rawTab = searchParams.get('tab') as LabTab | null
  const activeTab: LabTab = rawTab && VALID_LAB_TABS.has(rawTab) ? rawTab : 'smart'
  const setActiveTab = useCallback(
    (nextTab: LabTab) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          next.set('tab', nextTab)
          return next
        },
        { replace: true }
      )
    },
    [setSearchParams]
  )
  const [status, setStatus] = useState<LabStatus | null>(null)
  const [quickSym, setQuickSym] = useState('')
  const [symbolSearchOpen, setSymbolSearchOpen] = useState(false)
  const [searchCategory, setSearchCategory] = useState<SearchCategory>('all')
  const [symbolResults, setSymbolResults] = useState<SymbolSearchRow[]>([])
  const [symbolLoading, setSymbolLoading] = useState(false)
  const [selectedRowIdx, setSelectedRowIdx] = useState(0)
  const searchBoxRef = useRef<HTMLDivElement | null>(null)
  const [iframeKey, setIframeKey] = useState(0)
  const [pendingLabSym, setPendingLabSym] = useState<string | null>(null)

  // Shoonya chart modal state
  const [chartTarget, setChartTarget] = useState<ChartTarget | null>(null)
  const [chartType, setChartType] = useState<'candlestick' | 'heikin-ashi'>('candlestick')
  const [modalExpanded, setModalExpanded] = useState(false)
  const [modalPos, setModalPos] = useState({ x: 0, y: 0 })
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null)
  const [chartMeta, setChartMeta] = useState<MarketLabChartMeta | null>(null)
  const [detailTab, setDetailTab] = useState<'chart' | 'research' | 'signals'>('chart')
  const [research, setResearch] = useState<ResearchReport | null>(null)
  const [researchLoading, setResearchLoading] = useState(false)
  const [trades, setTrades] = useState<LabTrade[]>([])
  const [tradesSummary, setTradesSummary] = useState<LabTradesSummary | null>(null)
  const [tradesStrat, setTradesStrat] = useState<string | null>(null)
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
    (rawSym: string, tf?: string | null, strat?: string | null, explicitExchange?: string | null) => {
      const symbol = rawSym.trim().toUpperCase()
      if (!symbol) return
      const exchange = explicitExchange?.trim().toUpperCase() || resolveExchange(symbol)
      const defaultTf = exchange === 'NSE' || exchange === 'BSE' ? tf || '1d' : tf || '5m'
      setChartMeta(null)
      setResearch(null)
      setTrades([])
      setTradesSummary(null)
      setTradesStrat(null)
      setTradesNote(null)
      setDetailTab('chart')
      setModalPos({ x: 0, y: 0 })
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
        setTradesSummary(d.summary || null)
        setTradesStrat(d.strat || null)
        setTradesNote(d.note || null)
      })
      .catch(() => {
        setTrades([])
        setTradesSummary(null)
      })
  }, [chartTarget])

  useEffect(() => {
    const onDocMouseDown = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setSymbolSearchOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [])

  useEffect(() => {
    if (!symbolSearchOpen) return
    const q = quickSym.trim()
    const cat = SEARCH_CATEGORIES.find((c) => c.id === searchCategory)
    if (!q && !cat?.exchange) {
      setSymbolResults([])
      setSymbolLoading(false)
      return
    }
    const ctrl = new AbortController()
    setSymbolLoading(true)
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams()
        if (q) params.set('q', q)
        if (cat?.exchange) params.set('exchange', cat.exchange)
        const res = await fetch(`/search/api/search?${params.toString()}`, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: ctrl.signal,
        })
        if (res.ok) {
          const data = await res.json()
          const rows: SymbolSearchRow[] = Array.isArray(data?.results) ? data.results : []
          setSymbolResults(rows.slice(0, 40))
          setSelectedRowIdx(0)
        } else {
          setSymbolResults([])
        }
      } catch {
        if (!ctrl.signal.aborted) setSymbolResults([])
      } finally {
        if (!ctrl.signal.aborted) setSymbolLoading(false)
      }
    }, 140)
    return () => {
      ctrl.abort()
      window.clearTimeout(timer)
    }
  }, [symbolSearchOpen, quickSym, searchCategory])

  const selectSymbolRow = useCallback(
    (row: SymbolSearchRow) => {
      setSymbolSearchOpen(false)
      setQuickSym('')
      openShoonyaChart(row.symbol, undefined, undefined, row.exchange)
    },
    [openShoonyaChart]
  )

  const handleQuickOpen = (e: React.FormEvent) => {
    e.preventDefault()
    if (symbolResults[selectedRowIdx]) {
      selectSymbolRow(symbolResults[selectedRowIdx])
    } else if (quickSym.trim()) {
      setSymbolSearchOpen(false)
      openShoonyaChart(quickSym.trim())
      setQuickSym('')
    } else {
      setSymbolSearchOpen(true)
    }
  }

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return
      setModalPos({
        x: dragRef.current.origX + (e.clientX - dragRef.current.startX),
        y: dragRef.current.origY + (e.clientY - dragRef.current.startY),
      })
    }
    const onUp = () => {
      dragRef.current = null
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [])

  useEffect(() => {
    if (!chartTarget) return
    const filterMenu = (menu: Element) => {
      menu.querySelectorAll('.oac-head').forEach((el) => el.remove())
      menu.querySelectorAll('.oac-menu__row').forEach((row) => {
        const label = (row.textContent || '').trim()
        if (label !== 'Candles' && label !== 'Heikin Ashi') {
          row.remove()
        }
      })
    }
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (!(node instanceof Element)) continue
          if (node.matches('.oac-menu[aria-label="Chart type"]')) {
            filterMenu(node)
          }
          node.querySelectorAll('.oac-menu[aria-label="Chart type"]').forEach(filterMenu)
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [chartTarget])

  const onHeaderMouseDown = (e: React.MouseEvent) => {
    if (modalExpanded) return
    const target = e.target as HTMLElement
    if (target.closest('button, a, input, select')) return
    e.preventDefault()
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: modalPos.x,
      origY: modalPos.y,
    }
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
      <div className="relative z-30 border-b bg-card/80 backdrop-blur px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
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
            <TabsTrigger value="orderflow" className="text-xs gap-1.5 px-3">
              <BarChart3 className="h-3.5 w-3.5" />
              Order Flow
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
          <div ref={searchBoxRef} className="relative">
            <form onSubmit={handleQuickOpen} className="flex items-center gap-1.5">
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <Input
                  value={quickSym}
                  onFocus={() => setSymbolSearchOpen(true)}
                  onChange={(e) => {
                    setQuickSym(e.target.value)
                    setSymbolSearchOpen(true)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setSymbolSearchOpen(false)
                    } else if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      setSymbolSearchOpen(true)
                      setSelectedRowIdx((i) => Math.min(i + 1, Math.max(0, symbolResults.length - 1)))
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      setSelectedRowIdx((i) => Math.max(i - 1, 0))
                    } else if (e.key === 'Enter' && symbolSearchOpen && symbolResults[selectedRowIdx]) {
                      e.preventDefault()
                      selectSymbolRow(symbolResults[selectedRowIdx])
                    }
                  }}
                  placeholder="Search stock (e.g. KOTAK, RELIANCE)"
                  className="h-8 w-52 sm:w-64 pl-8 pr-7 text-xs"
                />
                {quickSym && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuickSym('')
                      setSymbolResults([])
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    title="Clear search"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <Button type="submit" size="sm" variant="secondary" className="h-8 text-xs">
                Chart
              </Button>
            </form>

            {symbolSearchOpen && (
              <div className="absolute -right-10 top-full mt-1.5 w-[440px] max-w-[92vw] rounded-lg border bg-popover text-popover-foreground shadow-2xl z-50 flex flex-col overflow-hidden">
                <div className="px-3 py-2 border-b flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1">
                    {SEARCH_CATEGORIES.map((cat) => (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setSearchCategory(cat.id)}
                        className={cn(
                          'px-2.5 py-0.5 rounded-full text-[11px] font-medium transition-colors',
                          searchCategory === cat.id
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-muted/70 text-muted-foreground hover:text-foreground hover:bg-muted'
                        )}
                      >
                        {cat.label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSymbolSearchOpen(false)}
                    className="text-muted-foreground hover:text-foreground p-0.5"
                    title="Close"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="px-3 py-1.5 border-b grid grid-cols-12 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  <div className="col-span-5">Symbol</div>
                  <div className="col-span-4">Description</div>
                  <div className="col-span-3 text-right">Exchange</div>
                </div>

                <div className="max-h-72 overflow-y-auto divide-y divide-border/40">
                  {symbolLoading ? (
                    <div className="p-5 text-center text-xs text-muted-foreground">Searching…</div>
                  ) : symbolResults.length === 0 ? (
                    <div className="p-5 text-center text-xs text-muted-foreground">
                      {quickSym.trim()
                        ? `No symbols found for "${quickSym.trim()}"`
                        : 'Type a symbol (e.g. KOTAK, RELIANCE) or pick a category.'}
                    </div>
                  ) : (
                    symbolResults.map((row, idx) => (
                      <button
                        key={`${row.exchange}:${row.symbol}`}
                        type="button"
                        onClick={() => selectSymbolRow(row)}
                        onMouseEnter={() => setSelectedRowIdx(idx)}
                        className={cn(
                          'w-full px-3 py-2 grid grid-cols-12 items-center text-left text-xs transition-colors',
                          idx === selectedRowIdx ? 'bg-primary/15' : 'hover:bg-muted/50'
                        )}
                      >
                        <div className="col-span-5 font-medium truncate pr-2">
                          {highlightMatch(row.symbol, quickSym)}
                        </div>
                        <div className="col-span-4 text-muted-foreground truncate pr-2 text-[11px]">
                          {highlightMatch(row.name || row.symbol, quickSym)}
                        </div>
                        <div className="col-span-3 text-right flex items-center justify-end gap-1 font-mono">
                          {row.instrumenttype && (
                            <span className="text-[10px] text-muted-foreground uppercase">
                              {row.instrumenttype}
                            </span>
                          )}
                          <span className="font-medium text-[11px]">{row.exchange}</span>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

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
      <Dialog
        open={Boolean(chartTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setChartTarget(null)
            setModalExpanded(false)
            setModalPos({ x: 0, y: 0 })
          }
        }}
      >
        <DialogContent
          showCloseButton={false}
          style={
            !modalExpanded && (modalPos.x !== 0 || modalPos.y !== 0)
              ? { transform: `translate(calc(-50% + ${modalPos.x}px), calc(-50% + ${modalPos.y}px))` }
              : undefined
          }
          className={cn(
            'flex flex-col p-0 gap-0 overflow-hidden',
            modalExpanded
              ? 'w-[99vw] h-[96vh] max-w-[99vw] sm:max-w-[99vw] transition-all duration-150'
              : 'w-[95vw] h-[88vh] max-w-6xl sm:max-w-6xl'
          )}
        >
          <DialogHeader
            onMouseDown={onHeaderMouseDown}
            className={cn(
              'px-4 py-2.5 border-b flex-row flex-wrap items-center justify-between gap-2 space-y-0 select-none',
              !modalExpanded && 'cursor-grab active:cursor-grabbing'
            )}
          >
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

            <div className="flex items-center flex-wrap gap-2">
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
                    setModalExpanded(false)
                    navigate(href)
                  }}
                >
                  <ExternalLink className="h-3 w-3" />
                  Open in Shoonya Terminal
                </Button>
              )}

              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                title={modalExpanded ? 'Restore size' : 'Maximize view'}
                onClick={() => setModalExpanded((v) => !v)}
              >
                {modalExpanded ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </Button>

              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                title="Close"
                onClick={() => {
                  setChartTarget(null)
                  setModalExpanded(false)
                }}
              >
                <X className="h-4 w-4" />
              </Button>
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
                  chartType={chartType}
                  persistKey={`market-lab-${chartTarget.symbol}`}
                  topbar
                  rail={false}
                  statusline
                  indicators
                  volume
                  className="w-full h-full"
                  onIntervalChange={(iv) =>
                    setChartTarget((prev) => (prev ? { ...prev, interval: iv } : prev))
                  }
                  onChartTypeChange={(ct) => {
                    if (ct === 'candlestick' || ct === 'heikin-ashi') setChartType(ct)
                  }}
                />
              </div>
            )}

            {detailTab === 'signals' && (
              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {tradesSummary && (
                  <Card className="p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="flex items-center gap-2">
                      <Badge variant="outline" className="font-mono text-[11px]">
                        {chartTarget?.interval}
                      </Badge>
                      <span className="font-medium">
                        {tradesStrat || (chartTarget?.interval === 'D' ? 'Swing Setup' : 'Intraday Setup')}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-4 font-mono">
                      <span>
                        Trades: <b>{tradesSummary.n ?? trades.length}</b>
                      </span>
                      <span>
                        Win rate:{' '}
                        <b>{tradesSummary.win != null ? `${tradesSummary.win}%` : '–'}</b>
                      </span>
                      <span
                        className={cn(
                          (tradesSummary.totR ?? 0) >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                        )}
                      >
                        Net: <b>{(tradesSummary.totR ?? 0) > 0 ? '+' : ''}{tradesSummary.totR ?? 0}R</b>
                      </span>
                      {tradesSummary.pct != null && (
                        <span
                          className={cn(
                            tradesSummary.pct >= 0
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-rose-600 dark:text-rose-400'
                          )}
                        >
                          Sum: <b>{tradesSummary.pct > 0 ? '+' : ''}{tradesSummary.pct}%</b>
                        </span>
                      )}
                    </div>
                  </Card>
                )}
                {tradesNote && (
                  <Card className="p-3 text-xs text-muted-foreground">{tradesNote}</Card>
                )}
                {trades.length === 0 ? (
                  <Card className="p-6 text-center text-sm text-muted-foreground">
                    No strategy signals recorded for {chartTarget?.symbol} on this timeframe.
                  </Card>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                    {trades.slice().reverse().slice(0, 30).map((t, idx) => (
                      <Card key={idx} className="p-3 text-xs space-y-1.5">
                        <div className="flex items-center justify-between gap-2 font-medium">
                          <div className="flex items-center gap-1.5 truncate">
                            <span className="truncate">{t.strat || tradesStrat || 'Setup'}</span>
                            {t.side != null && (
                              <Badge
                                variant="secondary"
                                className={cn(
                                  'text-[10px] px-1 py-0',
                                  t.side > 0
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-rose-600 dark:text-rose-400'
                                )}
                              >
                                {t.side > 0 ? 'LONG' : 'SHORT'}
                              </Badge>
                            )}
                          </div>
                          {t.pct != null && (
                            <span
                              className={cn(
                                'font-mono shrink-0',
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
                        <div className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-0.5 justify-between">
                          <span>Entry: ₹{t.p_in}</span>
                          {t.p_out != null && <span>Exit: ₹{t.p_out}</span>}
                          {t.stop != null && <span>SL: ₹{t.stop}</span>}
                          {t.target != null && <span>Target: ₹{t.target}</span>}
                        </div>
                        <div className="text-[11px] text-muted-foreground flex items-center justify-between gap-2">
                          <span>
                            {new Date(t.t_in * 1000).toLocaleString('en-IN', {
                              timeZone: 'Asia/Kolkata',
                              day: '2-digit',
                              month: 'short',
                              ...(chartTarget?.interval === 'D'
                                ? { year: 'numeric' }
                                : { hour: '2-digit', minute: '2-digit' }),
                            })}
                            {t.R != null ? ` · ${t.R >= 0 ? '+' : ''}${t.R}R` : ''}
                          </span>
                          {t.reason && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted">
                              {t.reason}
                            </span>
                          )}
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
