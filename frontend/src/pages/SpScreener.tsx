import {
  Bell,
  BellOff,
  CandlestickChart,
  ChevronDown,
  LayoutGrid,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Star,
  Table2,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { chartHref } from '@/lib/trading/chartLink'
import { cn } from '@/lib/utils'

type UniverseId =
  | 'nifty_stocks'
  | 'banknifty_stocks'
  | 'sensex'
  | 'midcap'
  | 'finnifty'
  | 'commodity'
  | 'nifty_options'
  | 'banknifty_options'
  | 'sensex_options'
  | 'hold_positions'

interface ScreenerItem {
  symbol: string
  exchange: string
  instrument_type?: 'INDEX' | 'EQUITY' | 'CALL' | 'PUT' | 'FUT'
  sector?: string
  tf: string
  trend: 'BUY' | 'SELL'
  status: string
  ready: boolean
  fresh: string | null
  breakout?: string
  entry_time?: string
  ltp: number
  change_pct?: number
  score?: number
  spark?: Array<[number, number, number, number]>
  entry: number
  pnl: number
  sl: number
  target: number
  signal_gap: number
  gap_pct: number
  next_flip_label: string
  next_flip_price: number
  ha_candle: 'GREEN' | 'RED'
  _bar_open?: number
  _bar_high?: number
  _bar_low?: number
  _ha_open?: number
  _ref_close?: number
  ai_confluence?: boolean
  kronos_direction?: string
  ultron_trend?: string
  ultron_score?: number | null
}

interface ScanResponse {
  universe: UniverseId
  tf: string
  updated_ist: string
  alerts_enabled: boolean
  total: number
  ready_count: number
  buy_count: number
  sell_count: number
  refreshing?: boolean
  items: ScreenerItem[]
  error?: string
}

type FilterMode = 'all' | 'ready' | 'fresh' | 'buy' | 'sell'

const CATEGORIES: Array<{
  id: UniverseId
  label: string
  variant?: 'default' | 'opt' | 'hold'
}> = [
  { id: 'nifty_stocks', label: 'NIFTY 50' },
  { id: 'banknifty_stocks', label: 'BANKNIFTY' },
  { id: 'sensex', label: 'SENSEX' },
  { id: 'midcap', label: 'MIDCAP' },
  { id: 'finnifty', label: 'FINNIFTY' },
  { id: 'commodity', label: 'COMMODITY' },
  { id: 'nifty_options', label: 'OPT NIFTY', variant: 'opt' },
  { id: 'banknifty_options', label: 'OPT BANKNIFTY', variant: 'opt' },
  { id: 'sensex_options', label: 'OPT SENSEX', variant: 'opt' },
  { id: 'hold_positions', label: 'HOLD POSITIONS', variant: 'hold' },
]

const STAR_KEY = 'sp_screener_starred_v1'
const UNIVERSE_KEY = 'sp_screener_universe_v1'
const TF_MAP_KEY = 'sp_screener_tf_map_v1'
const FILTER_KEY = 'sp_screener_filter_v1'
const VIEW_KEY = 'sp_screener_view_v1'

type ViewMode = 'table' | 'cards'
type SortMode = 'default' | 'score' | 'gainers' | 'losers'

function MiniCandleSvg({
  bars,
  sl,
}: {
  bars?: Array<[number, number, number, number]>
  sl?: number
}) {
  if (!bars || bars.length < 2) {
    return (
      <div className="h-[54px] flex items-center justify-center text-[10px] text-muted-foreground/60">
        No bars
      </div>
    )
  }
  const w = 220
  const h = 54
  const padY = 4
  let lo = Infinity
  let hi = -Infinity
  for (const b of bars) {
    if (b[2] < lo) lo = b[2]
    if (b[1] > hi) hi = b[1]
  }
  if (sl != null && Number.isFinite(sl) && sl > 0) {
    lo = Math.min(lo, sl)
    hi = Math.max(hi, sl)
  }
  const span = Math.max(hi - lo, 0.01)
  const yOf = (p: number) => padY + ((hi - p) / span) * (h - padY * 2)
  const step = w / bars.length
  const bw = Math.max(2.5, step * 0.58)
  const slY = sl != null && Number.isFinite(sl) ? yOf(sl) : null

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-[54px] overflow-visible">
      {slY != null && (
        <line
          x1={0}
          x2={w}
          y1={slY}
          y2={slY}
          stroke="#f59e0b"
          strokeOpacity={0.55}
          strokeWidth={1}
          strokeDasharray="3 3"
        />
      )}
      {bars.map((b, idx) => {
        const [o, high, low, c] = b
        const up = c >= o
        const col = up ? '#10b981' : '#f43f5e'
        const cx = idx * step + step * 0.5
        const top = yOf(Math.max(o, c))
        const bot = yOf(Math.min(o, c))
        const bodyH = Math.max(1.5, bot - top)
        return (
          <g key={idx}>
            <line x1={cx} x2={cx} y1={yOf(high)} y2={yOf(low)} stroke={col} strokeWidth={1} />
            <rect x={cx - bw * 0.5} y={top} width={bw} height={bodyH} rx={0.6} fill={col} />
          </g>
        )
      })}
    </svg>
  )
}

type TfId = '3m' | '5m' | '15m' | '30m'
const VALID_UNIVERSES = new Set<UniverseId>(CATEGORIES.map((c) => c.id))
const VALID_TFS = new Set<TfId>(['3m', '5m', '15m', '30m'])
const VALID_FILTERS = new Set<FilterMode>(['all', 'ready', 'fresh', 'buy', 'sell'])

function defaultTfForUniverse(u: UniverseId): TfId {
  const cat = CATEGORIES.find((c) => c.id === u)
  if (cat?.variant === 'opt') return '3m'
  if (u === 'sensex') return '5m'
  return '30m'
}

function readStoredTfMap(): Partial<Record<UniverseId, TfId>> {
  try {
    const raw = JSON.parse(localStorage.getItem(TF_MAP_KEY) || '{}')
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

export default function SpScreener() {
  const [searchParams, setSearchParams] = useSearchParams()

  const [universe, setUniverse] = useState<UniverseId>(() => {
    const fromUrl = searchParams.get('universe') as UniverseId | null
    if (fromUrl && VALID_UNIVERSES.has(fromUrl)) return fromUrl
    try {
      const saved = localStorage.getItem(UNIVERSE_KEY) as UniverseId | null
      if (saved && VALID_UNIVERSES.has(saved)) return saved
    } catch {
      // ignore storage errors
    }
    return 'nifty_stocks'
  })

  const [tfMap, setTfMap] = useState<Partial<Record<UniverseId, TfId>>>(() => readStoredTfMap())

  const [filter, setFilter] = useState<FilterMode>(() => {
    const fromUrl = searchParams.get('filter') as FilterMode | null
    if (fromUrl && VALID_FILTERS.has(fromUrl)) return fromUrl
    try {
      const saved = localStorage.getItem(FILTER_KEY) as FilterMode | null
      if (saved && VALID_FILTERS.has(saved)) return saved
    } catch {
      // ignore storage errors
    }
    return 'all'
  })

  const [tf, setTf] = useState<TfId>(() => {
    const fromUrl = searchParams.get('tf') as TfId | null
    if (fromUrl && VALID_TFS.has(fromUrl)) return fromUrl
    const stored = readStoredTfMap()[universe]
    if (stored && VALID_TFS.has(stored)) return stored
    return defaultTfForUniverse(universe)
  })

  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      const saved = localStorage.getItem(VIEW_KEY)
      if (saved === 'cards' || saved === 'table') return saved
    } catch {
      // ignore
    }
    return 'table'
  })
  const [sectorFilter, setSectorFilter] = useState<string>('ALL')
  const [sortBy, setSortBy] = useState<SortMode>('default')
  const [aiConfluence, setAiConfluence] = useState<boolean>(false)

  useEffect(() => {
    try {
      localStorage.setItem(UNIVERSE_KEY, universe)
      localStorage.setItem(FILTER_KEY, filter)
      localStorage.setItem(VIEW_KEY, viewMode)
    } catch {
      // ignore storage errors
    }
    setSearchParams({ universe, tf, filter }, { replace: true })
  }, [universe, tf, filter, viewMode, setSearchParams])
  const [data, setData] = useState<ScanResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [alertsOn, setAlertsOn] = useState(false)
  const [toastMsg, setToastMsg] = useState<string | null>(null)
  const [wsLive, setWsLive] = useState(false)
  const [strategyMenuOpen, setStrategyMenuOpen] = useState(false)
  const [spSettingsOpen, setSpSettingsOpen] = useState(false)
  const [sandeepSettingsOpen, setSandeepSettingsOpen] = useState(false)
  const [activeStrategy, setActiveStrategy] = useState<'sp_bot' | 'sandeep_v3'>(() => {
    try {
      return localStorage.getItem('sp_screener_strategy') === 'sandeep_v3' ? 'sandeep_v3' : 'sp_bot'
    } catch {
      return 'sp_bot'
    }
  })
  const [sandeepCfg, setSandeepCfg] = useState<{
    frequency: 'Strict' | 'Balanced' | 'Active'
    fast_len: string
    slow_len: string
    atr_mult: string
    target_mult: string
  }>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('sp_screener_sandeep_cfg') || '{}')
      return {
        frequency: raw.frequency === 'Strict' || raw.frequency === 'Active' ? raw.frequency : 'Balanced',
        fast_len: raw.fast_len || '10',
        slow_len: raw.slow_len || '20',
        atr_mult: raw.atr_mult || '1.8',
        target_mult: raw.target_mult || '2.0',
      }
    } catch {
      return { frequency: 'Balanced', fast_len: '10', slow_len: '20', atr_mult: '1.8', target_mult: '2.0' }
    }
  })
  const [sandeepDraft, setSandeepDraft] = useState(sandeepCfg)
  const [spCfg, setSpCfg] = useState<{
    mode: 'auto' | 'custom'
    atr_mult: string
    atr_period: string
    target_mult: string
  }>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('sp_screener_bot_cfg') || '{}')
      return {
        mode: raw.mode === 'custom' ? 'custom' : 'auto',
        atr_mult: raw.atr_mult || '1.65',
        atr_period: raw.atr_period || '10',
        target_mult: raw.target_mult || '1.9',
      }
    } catch {
      return { mode: 'auto', atr_mult: '1.65', atr_period: '10', target_mult: '1.9' }
    }
  })
  const [spDraft, setSpDraft] = useState(spCfg)
  const [starred, setStarred] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem(STAR_KEY) || '{}')
    } catch {
      return {}
    }
  })

  const prevLtpRef = useRef<Record<string, number>>({})
  const tabCacheRef = useRef<Record<string, ScanResponse>>({})
  const quickRefreshTimerRef = useRef<number | null>(null)
  const [ltpDir, setLtpDir] = useState<Record<string, 'up' | 'down'>>({})
  const wsRef = useRef<WebSocket | null>(null)
  const wsAuthedRef = useRef(false)
  const subbedRef = useRef<Array<{ symbol: string; exchange: string }>>([])

  const toggleStar = (key: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setStarred((prev) => {
      const next = { ...prev, [key]: !prev[key] }
      try {
        localStorage.setItem(STAR_KEY, JSON.stringify(next))
      } catch {
        // ignore storage quota
      }
      return next
    })
  }

  const runScan = useCallback(
    async (force = false, silent = false, includeQuotes = !wsAuthedRef.current) => {
      if (!silent) setLoading(true)
      if (!silent) setError(null)
      try {
        const quotesParam = force || includeQuotes ? '1' : '0'
        const spParams =
          activeStrategy === 'sandeep_v3'
            ? `&strategy=sandeep_v3&frequency=${encodeURIComponent(sandeepCfg.frequency)}&fast_len=${encodeURIComponent(sandeepCfg.fast_len)}&slow_len=${encodeURIComponent(sandeepCfg.slow_len)}&atr_mult=${encodeURIComponent(sandeepCfg.atr_mult)}&target_mult=${encodeURIComponent(sandeepCfg.target_mult)}`
            : spCfg.mode === 'custom'
              ? `&strategy=sp_bot&atr_mult=${encodeURIComponent(spCfg.atr_mult)}&atr_period=${encodeURIComponent(spCfg.atr_period)}&target_mult=${encodeURIComponent(spCfg.target_mult)}`
              : '&strategy=sp_bot'
        const aiParam = aiConfluence ? '&ai_confluence=1' : ''
        const res = await fetch(
          `/api/sp-screener/scan?universe=${universe}&tf=${tf}&force=${force ? '1' : '0'}&quotes=${quotesParam}${spParams}${aiParam}`,
          { credentials: 'include' }
        )
        const json = (await res.json()) as ScanResponse
        if (!res.ok || json.error) {
          throw new Error(json.error || `HTTP ${res.status}`)
        }
        const nextDir: Record<string, 'up' | 'down'> = {}
        const nextPrev: Record<string, number> = { ...prevLtpRef.current }
        for (const it of json.items) {
          const k = `${it.exchange}:${it.symbol}`
          const old = nextPrev[k]
          if (old != null && it.ltp !== old) {
            nextDir[k] = it.ltp > old ? 'up' : 'down'
          }
          nextPrev[k] = it.ltp
        }
        prevLtpRef.current = nextPrev
        setLtpDir(nextDir)
        tabCacheRef.current[`${universe}:${tf}`] = json
        setData(json)
        setAlertsOn(Boolean(json.alerts_enabled))
        if (json.refreshing && quickRefreshTimerRef.current == null) {
          quickRefreshTimerRef.current = window.setTimeout(() => {
            quickRefreshTimerRef.current = null
            void runScan(false, true, true)
          }, 1500)
        }
        if (json.refreshing && quickRefreshTimerRef.current == null) {
          quickRefreshTimerRef.current = window.setTimeout(() => {
            quickRefreshTimerRef.current = null
            void runScan(false, true, true)
          }, 1500)
        }
      } catch (err) {
        if (!silent) setError(err instanceof Error ? err.message : 'Scan failed')
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [universe, tf, aiConfluence]
  )

  useEffect(() => {
    if (quickRefreshTimerRef.current != null) {
      window.clearTimeout(quickRefreshTimerRef.current)
      quickRefreshTimerRef.current = null
    }
    const cached = tabCacheRef.current[`${universe}:${tf}`]
    if (cached) {
      setData(cached)
      void runScan(false, true, true)
    } else {
      void runScan(false, false, true)
    }
    const id = window.setInterval(() => void runScan(false, true), wsLive ? 20000 : 15000)
    return () => {
      window.clearInterval(id)
      if (quickRefreshTimerRef.current != null) {
        window.clearTimeout(quickRefreshTimerRef.current)
        quickRefreshTimerRef.current = null
      }
    }
  }, [runScan, universe, tf, wsLive])

  useEffect(() => {
    let closed = false
    async function connectWs() {
      try {
        const csrfRes = await fetch('/auth/csrf-token', { credentials: 'include' })
        const csrfJson = csrfRes.ok ? await csrfRes.json() : {}
        const headers: Record<string, string> = csrfJson?.csrf_token
          ? { 'X-CSRFToken': csrfJson.csrf_token }
          : {}
        const [cfgRes, keyRes] = await Promise.all([
          fetch('/api/websocket/config', { headers, credentials: 'include' }),
          fetch('/api/websocket/apikey', { headers, credentials: 'include' }),
        ])
        if (!cfgRes.ok || !keyRes.ok || closed) return
        const cfg = await cfgRes.json()
        const keyData = await keyRes.json()
        if (!cfg?.websocket_url || !keyData?.api_key || closed) return

        const socket = new WebSocket(cfg.websocket_url)
        wsRef.current = socket

        socket.onopen = () => {
          socket.send(JSON.stringify({ action: 'authenticate', api_key: keyData.api_key }))
        }
        socket.onclose = () => {
          wsAuthedRef.current = false
          setWsLive(false)
          if (!closed) {
            window.setTimeout(() => {
              if (!closed) void connectWs()
            }, 3000)
          }
        }
        socket.onmessage = (evt) => {
          try {
            const msg = JSON.parse(evt.data)
            if (msg.type === 'auth' && msg.status === 'success') {
              wsAuthedRef.current = true
              setWsLive(true)
              if (subbedRef.current.length > 0) {
                socket.send(
                  JSON.stringify({ action: 'subscribe', symbols: subbedRef.current, mode: 'LTP' })
                )
              }
            } else if (msg.type === 'market_data' && msg.data?.ltp != null) {
              const sym = String(msg.symbol || '').toUpperCase().replace(/:(?:50|30|20)$/, '')
              const exch = String(msg.exchange || '').toUpperCase()
              const ltp = Number(msg.data.ltp)
              if (!sym || !Number.isFinite(ltp) || ltp <= 0) return

              const k = `${exch}:${sym}`
              const old = prevLtpRef.current[k]
              if (old != null && old !== ltp) {
                setLtpDir((prev) => ({ ...prev, [k]: ltp > old ? 'up' : 'down' }))
              }
              prevLtpRef.current[k] = ltp

              setData((prev) => {
                if (!prev) return prev
                let changed = false
                const nextItems = prev.items.map((it) => {
                  if (it.symbol.toUpperCase() !== sym || it.exchange.toUpperCase() !== exch) {
                    return it
                  }
                  changed = true
                  const isBuy = it.trend === 'BUY'
                  let haClose = ltp
                  let haSrc = ltp
                  let nextSpark = it.spark
                  if (
                    it._bar_open != null &&
                    it._bar_high != null &&
                    it._bar_low != null &&
                    it._ha_open != null
                  ) {
                    const bHigh = Math.max(it._bar_high, ltp)
                    const bLow = Math.min(it._bar_low, ltp)
                    haClose = (it._bar_open + bHigh + bLow + ltp) * 0.25
                    const haHigh = Math.max(bHigh, it._ha_open, haClose)
                    const haLow = Math.min(bLow, it._ha_open, haClose)
                    haSrc = (it._ha_open + haHigh + haLow + haClose) * 0.25
                    if (it.spark && it.spark.length > 0) {
                      nextSpark = [
                        ...it.spark.slice(0, -1),
                        [
                          Number(it._ha_open.toFixed(2)),
                          Number(haHigh.toFixed(2)),
                          Number(haLow.toFixed(2)),
                          Number(haClose.toFixed(2)),
                        ],
                      ]
                    }
                  }
                  const change_pct =
                    it._ref_close && it._ref_close > 0
                      ? ((ltp - it._ref_close) / it._ref_close) * 100
                      : it.change_pct
                  const pnl = isBuy ? haClose - it.entry : it.entry - haClose
                  const signal_gap = Math.abs(haSrc - it.sl)
                  const gap_pct = haSrc > 0 ? (signal_gap / haSrc) * 100 : it.gap_pct
                  const ready = it.fresh != null || gap_pct <= 0.35
                  const breakout =
                    it.fresh === 'BUY' || (isBuy && haClose >= it.target)
                      ? 'BREAK UP'
                      : it.fresh === 'SELL' || (!isBuy && haClose <= it.target)
                        ? 'BREAK DOWN'
                        : '-'
                  return {
                    ...it,
                    ltp: Number(ltp.toFixed(2)),
                    change_pct: change_pct != null ? Number(change_pct.toFixed(2)) : it.change_pct,
                    spark: nextSpark,
                    pnl: Number(pnl.toFixed(2)),
                    signal_gap: Number(signal_gap.toFixed(2)),
                    gap_pct: Number(gap_pct.toFixed(2)),
                    ready,
                    breakout,
                  }
                })
                if (!changed) return prev
                return {
                  ...prev,
                  items: nextItems,
                  ready_count: nextItems.filter((r) => r.ready).length,
                }
              })
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // silent fallback to poll
      }
    }
    void connectWs()
    return () => {
      closed = true
      if (wsRef.current) {
        try {
          wsRef.current.close()
        } catch {
          // ignore
        }
        wsRef.current = null
      }
    }
  }, [])

  const itemKeys = useMemo(
    () => (data?.items ?? []).map((i) => `${i.exchange}:${i.symbol}`).join(','),
    [data?.items]
  )

  useEffect(() => {
    const nextSyms = (data?.items ?? []).map((i) => ({ symbol: i.symbol, exchange: i.exchange }))
    const sock = wsRef.current
    if (sock && sock.readyState === WebSocket.OPEN && wsAuthedRef.current) {
      if (subbedRef.current.length > 0) {
        sock.send(JSON.stringify({ action: 'unsubscribe', symbols: subbedRef.current }))
      }
      if (nextSyms.length > 0) {
        sock.send(JSON.stringify({ action: 'subscribe', symbols: nextSyms, mode: 'LTP' }))
      }
    }
    subbedRef.current = nextSyms
  }, [itemKeys])

  async function postWithCsrf(url: string, body: Record<string, unknown>) {
    const csrfRes = await fetch('/auth/csrf-token', { credentials: 'include' })
    const csrfJson = csrfRes.ok ? await csrfRes.json() : {}
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (csrfJson?.csrf_token) {
      headers['X-CSRFToken'] = csrfJson.csrf_token
    }
    return fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(body),
    })
  }

  async function handleToggleAlerts() {
    const res = await postWithCsrf('/api/sp-screener/alerts/toggle', { enabled: !alertsOn })
    if (res.ok) {
      const json = await res.json()
      setAlertsOn(Boolean(json.alerts_enabled))
      setToastMsg(json.alerts_enabled ? 'Telegram/WhatsApp alerts ON.' : 'Alerts OFF.')
    }
  }

  async function handleTestAlert() {
    const res = await postWithCsrf('/api/sp-screener/alerts/test', {})
    if (res.ok) {
      setToastMsg('Test alert sent to linked Telegram & WhatsApp users.')
    }
  }

  const availableSectors = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const it of data?.items ?? []) {
      const sec = it.sector || 'Other'
      counts[sec] = (counts[sec] || 0) + 1
    }
    return Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [data?.items])

  useEffect(() => {
    if (sectorFilter !== 'ALL' && !availableSectors.some(([s]) => s === sectorFilter)) {
      setSectorFilter('ALL')
    }
  }, [availableSectors, sectorFilter])

  const sortedItems = useMemo(() => {
    let items = [...(data?.items ?? [])]
    if (filter === 'ready') items = items.filter((i) => i.ready)
    else if (filter === 'fresh') items = items.filter((i) => Boolean(i.fresh))
    else if (filter === 'buy') items = items.filter((i) => i.trend === 'BUY')
    else if (filter === 'sell') items = items.filter((i) => i.trend === 'SELL')

    if (sectorFilter !== 'ALL') {
      items = items.filter((i) => (i.sector || 'Other') === sectorFilter)
    }

    items.sort((a, b) => {
      const sa = starred[`${a.exchange}:${a.symbol}`] ? 1 : 0
      const sb = starred[`${b.exchange}:${b.symbol}`] ? 1 : 0
      if (sa !== sb) return sb - sa

      if (sortBy === 'score') {
        const diff = (b.score ?? 0) - (a.score ?? 0)
        if (diff !== 0) return diff
      } else if (sortBy === 'gainers') {
        const diff = (b.change_pct ?? 0) - (a.change_pct ?? 0)
        if (diff !== 0) return diff
      } else if (sortBy === 'losers') {
        const diff = (a.change_pct ?? 0) - (b.change_pct ?? 0)
        if (diff !== 0) return diff
      } else {
        const ia = a.instrument_type === 'INDEX' || a.exchange.endsWith('_INDEX') ? 1 : 0
        const ib = b.instrument_type === 'INDEX' || b.exchange.endsWith('_INDEX') ? 1 : 0
        if (ia !== ib) return ib - ia
      }

      return a.symbol.localeCompare(b.symbol)
    })
    return items
  }, [data, starred, filter, sectorFilter, sortBy])

  const activeCatLabel = CATEGORIES.find((c) => c.id === universe)?.label ?? 'SP SCREENER'
  const isOptionsTab =
    universe === 'nifty_options' || universe === 'banknifty_options' || universe === 'sensex_options'
  const ceItems = useMemo(
    () => sortedItems.filter((i) => i.instrument_type === 'CALL' || i.symbol.endsWith('CE')),
    [sortedItems]
  )
  const peItems = useMemo(
    () => sortedItems.filter((i) => i.instrument_type === 'PUT' || i.symbol.endsWith('PE')),
    [sortedItems]
  )

  const renderCards = (rows: ScreenerItem[]) => {
    if (error) {
      return (
        <Card className="p-6 text-center text-sm text-rose-500">Error: {error}</Card>
      )
    }
    if (rows.length === 0) {
      return (
        <Card className="p-8 text-center text-xs text-muted-foreground">
          {loading ? 'Loading SP BOT Screener...' : 'No instruments found in this category.'}
        </Card>
      )
    }
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2.5">
        {rows.map((item) => {
          const k = `${item.exchange}:${item.symbol}`
          const isStar = Boolean(starred[k])
          const isBuy = item.trend === 'BUY'
          const dir = ltpDir[k]
          const chg = item.change_pct ?? 0
          return (
            <Card
              key={k}
              className={cn(
                'p-2.5 space-y-2 border transition-colors bg-card/80',
                item.fresh
                  ? isBuy
                    ? 'border-emerald-500/60'
                    : 'border-rose-500/60'
                  : 'border-border/80'
              )}
            >
              <div className="flex items-start justify-between gap-1.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={(e) => toggleStar(k, e)}
                      className={cn(
                        'hover:scale-110 transition-transform shrink-0',
                        isStar ? 'text-amber-400' : 'text-muted-foreground/40 hover:text-amber-400'
                      )}
                    >
                      <Star className={cn('h-3.5 w-3.5', isStar && 'fill-amber-400')} />
                    </button>
                    <span className="font-bold text-xs truncate">{item.symbol}</span>
                  </div>
                  <div className="flex items-center gap-1.5 mt-0.5 pl-5">
                    {item.sector && (
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-muted text-muted-foreground font-medium">
                        {item.sector}
                      </span>
                    )}
                    {item.score != null && (
                      <span className="text-[10px] font-mono text-amber-400 font-semibold">
                        Score {item.score}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold border',
                      isBuy
                        ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/35'
                        : 'bg-rose-500/15 text-rose-400 border-rose-500/35'
                    )}
                  >
                    {item.trend}
                    <span className={cn('w-1.5 h-1.5 rounded-full', isBuy ? 'bg-emerald-400' : 'bg-rose-400')} />
                  </span>
                  <Link
                    to={chartHref(item.symbol, item.exchange)}
                    title={`Open ${item.symbol} Chart`}
                    className="inline-flex items-center justify-center h-6 w-6 rounded border hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                  >
                    <CandlestickChart className="h-3.5 w-3.5" />
                  </Link>
                </div>
              </div>

              <div className="flex items-baseline justify-between gap-2 px-0.5">
                <div className="flex items-baseline gap-1.5">
                  <span
                    className={cn(
                      'font-mono font-bold text-sm tabular-nums',
                      dir === 'up' ? 'text-emerald-400' : dir === 'down' ? 'text-rose-400' : ''
                    )}
                  >
                    ₹{item.ltp.toFixed(2)}
                  </span>
                  <span
                    className={cn(
                      'font-mono text-[11px] font-semibold tabular-nums',
                      chg >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    )}
                  >
                    {chg >= 0 ? '+' : ''}
                    {chg.toFixed(2)}%
                  </span>
                </div>
                <div
                  className={cn(
                    'font-mono text-[11px] font-bold tabular-nums',
                    item.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  )}
                >
                  P/L {item.pnl >= 0 ? '+' : ''}
                  {item.pnl.toFixed(2)}
                </div>
              </div>

              <div className="rounded border border-border/50 bg-background/50 px-1.5 py-1">
                <MiniCandleSvg bars={item.spark} sl={item.sl} />
              </div>

              <div className="grid grid-cols-3 gap-1 text-[10px] font-mono pt-0.5">
                <div>
                  <div className="text-muted-foreground">ENTRY</div>
                  <div className="font-semibold">₹{item.entry.toFixed(2)}</div>
                </div>
                <div className="text-center">
                  <div className="text-muted-foreground">{isBuy ? 'NEXT SELL' : 'NEXT BUY'}</div>
                  <div className="font-semibold text-amber-400">₹{item.next_flip_price.toFixed(2)}</div>
                </div>
                <div className="text-right">
                  <div className="text-muted-foreground">TARGET</div>
                  <div className="font-semibold text-cyan-400">₹{item.target.toFixed(2)}</div>
                </div>
              </div>
            </Card>
          )
        })}
      </div>
    )
  }

  const renderView = (rows: ScreenerItem[]) =>
    viewMode === 'cards' ? renderCards(rows) : renderTable(rows)

  const renderTable = (rows: ScreenerItem[]) => (
    <Card className="overflow-x-auto">
      {error ? (
        <div className="p-6 text-center text-sm text-rose-500">Error: {error}</div>
      ) : rows.length === 0 ? (
        <div className="p-8 text-center text-xs text-muted-foreground">
          {loading ? 'Loading SP BOT Screener...' : 'No instruments found in this category.'}
        </div>
      ) : (
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b text-[10.5px] uppercase tracking-wider text-muted-foreground bg-muted/30">
              <th className="py-2 px-2 text-center w-8">★</th>
              <th className="py-2 px-2 text-left">STOCK / STRIKE</th>
              <th className="py-2 px-1.5 text-left">TYPE</th>
              <th className="py-2 px-2 text-right">LTP</th>
              <th className="py-2 px-2 text-center">SIGNAL</th>
              <th className="py-2 px-2 text-left">ENTRY TIME</th>
              <th className="py-2 px-2 text-right">ENTRY PRICE</th>
              <th className="py-2 px-2 text-right">CURRENT P&amp;L</th>
              <th className="py-2 px-2 text-right">TARGET PRICE</th>
              <th className="py-2 px-2 text-right">SIGNAL GAP</th>
              <th className="py-2 px-2 text-center">BREAKOUT</th>
              <th className="py-2 px-2 text-right">NEXT BUY/SELL</th>
              <th className="py-2 px-2 text-center">CHART</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/40">
            {rows.map((item) => {
              const key = `${item.exchange}:${item.symbol}`
              const isBuy = item.trend === 'BUY'
              const isStarred = Boolean(starred[key])
              const tickDir = ltpDir[key]
              const isAlertGap = item.signal_gap <= 5.5
              return (
                <tr key={key} className="hover:bg-muted/40 transition-colors">
                  <td className="py-1.5 px-2 text-center cursor-pointer" onClick={(e) => toggleStar(key, e)}>
                    <Star
                      className={cn(
                        'h-3.5 w-3.5 inline',
                        isStarred ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground/50'
                      )}
                    />
                  </td>
                  <td className="py-1.5 px-2 font-bold tracking-wide">
                    <span className="inline-flex items-center gap-1.5">
                      {item.symbol}
                      {item.ai_confluence ? (
                        <span
                          title={`Kronos: ${item.kronos_direction ?? ''} | Ultron: ${item.ultron_trend ?? ''} (${item.ultron_score ?? ''})`}
                          className="px-1 py-0.2 rounded bg-violet-500/20 text-violet-400 border border-violet-500/40 text-[9px] font-semibold"
                        >
                          AI✓
                        </span>
                      ) : aiConfluence && item.ultron_trend ? (
                        <span
                          title={`Kronos: ${item.kronos_direction ?? ''} | Ultron: ${item.ultron_trend ?? ''} (${item.ultron_score ?? ''})`}
                          className="px-1 py-0.2 rounded bg-muted text-muted-foreground border border-border text-[9px]"
                        >
                          U:{item.ultron_score ?? 0}
                        </span>
                      ) : null}
                    </span>
                  </td>
                  <td className="py-1.5 px-1.5 text-[10.5px] uppercase whitespace-nowrap">
                    {item.instrument_type?.includes('ATM') ? (
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400 border border-amber-500/40 font-bold">
                        {item.instrument_type}
                      </span>
                    ) : item.instrument_type?.includes('ITM') ? (
                      <span className="text-sky-400 font-semibold">{item.instrument_type}</span>
                    ) : (
                      <span className="text-muted-foreground">{item.instrument_type || 'EQUITY'}</span>
                    )}
                  </td>
                  <td
                    className={cn(
                      'py-1.5 px-2 text-right font-mono font-bold transition-colors',
                      tickDir === 'up' && 'text-emerald-400 bg-emerald-500/15',
                      tickDir === 'down' && 'text-rose-400 bg-rose-500/15'
                    )}
                  >
                    ₹{item.ltp.toFixed(2)}
                  </td>
                  <td className="py-1.5 px-2 text-center">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] font-bold',
                        isBuy
                          ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                          : 'bg-rose-500/15 text-rose-400 border border-rose-500/30'
                      )}
                    >
                      {item.trend} {isBuy ? '🟢' : '🔴'}
                    </span>
                  </td>
                  <td className="py-1.5 px-2 text-[11px] text-muted-foreground whitespace-nowrap">
                    {item.entry_time || '-'}
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono text-muted-foreground">
                    ₹{item.entry.toFixed(2)}
                  </td>
                  <td
                    className={cn(
                      'py-1.5 px-2 text-right font-mono font-bold',
                      item.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    )}
                  >
                    {item.pnl >= 0 ? '+' : ''}
                    {item.pnl.toFixed(2)}
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono font-semibold text-amber-400">
                    ₹{item.target.toFixed(2)}
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono">
                    {isAlertGap ? (
                      <span className="text-amber-400 font-bold">🚨 {item.signal_gap.toFixed(2)} 🚨</span>
                    ) : (
                      <span>{item.signal_gap.toFixed(2)}</span>
                    )}
                  </td>
                  <td className="py-1.5 px-2 text-center font-bold text-[10.5px]">
                    {item.breakout === 'BREAK UP' ? (
                      <span className="inline-flex items-center gap-1 text-emerald-400">
                        BREAK UP <TrendingUp className="h-3 w-3" />
                      </span>
                    ) : item.breakout === 'BREAK DOWN' ? (
                      <span className="inline-flex items-center gap-1 text-rose-400">
                        BREAK DOWN <TrendingDown className="h-3 w-3" />
                      </span>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono text-[11.5px] whitespace-nowrap">
                    <span className="text-muted-foreground">{isBuy ? 'SELL' : 'BUY'} : </span>
                    <span className="font-semibold">{item.next_flip_price.toFixed(2)}</span>
                  </td>
                  <td className="py-1.5 px-2 text-center">
                    <Link
                      to={chartHref(item.symbol, item.exchange)}
                      title={`Open ${item.symbol} Chart`}
                      className="inline-flex items-center justify-center h-6 w-6 rounded border hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                    >
                      <CandlestickChart className="h-3.5 w-3.5" />
                    </Link>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </Card>
  )

  return (
    <div className="h-full overflow-y-auto">
      <div className="p-2 space-y-2 max-w-[1380px] mx-auto">
      {/* Category Bar (matches SP BOT PRO) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card/60 px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mr-1">
            CATEGORY:
          </span>
          {CATEGORIES.map((c) => {
            const active = universe === c.id
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => {
                  setUniverse(c.id)
                  setFilter('all')
                  const savedTf = tfMap[c.id]
                  setTf(savedTf && VALID_TFS.has(savedTf) ? savedTf : defaultTfForUniverse(c.id))
                }}
                className={cn(
                  'px-2.5 py-1 rounded text-[11px] font-bold transition-colors border',
                  active
                    ? 'bg-amber-500 text-black border-amber-400'
                    : c.variant === 'opt'
                      ? 'border-amber-500/40 text-amber-400 hover:bg-amber-500/10'
                      : c.variant === 'hold'
                        ? 'border-emerald-500/40 text-emerald-400 hover:bg-emerald-500/10'
                        : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/50'
                )}
              >
                {c.label}
              </button>
            )
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Badge
            variant="outline"
            className={cn(
              'text-[10px]',
              wsLive ? 'border-emerald-500/50 text-emerald-400 bg-emerald-500/10' : 'text-muted-foreground'
            )}
          >
            {wsLive ? 'WS Live' : 'Polling'}
          </Badge>
          <div className="flex items-center rounded border bg-background p-0.5">
            {(['3m', '5m', '15m', '30m'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => {
                  setTf(t)
                  setTfMap((prev) => {
                    const next = { ...prev, [universe]: t }
                    try {
                      localStorage.setItem(TF_MAP_KEY, JSON.stringify(next))
                    } catch {
                      // ignore storage errors
                    }
                    return next
                  })
                }}
                className={cn(
                  'px-2 py-0.5 text-[11px] rounded font-semibold',
                  tf === t ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
                )}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="flex items-center rounded border bg-background p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('table')}
              title="Table View"
              className={cn(
                'px-2 py-0.5 text-[11px] rounded font-semibold inline-flex items-center gap-1',
                viewMode === 'table' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
              )}
            >
              <Table2 className="h-3 w-3" />
              Table
            </button>
            <button
              type="button"
              onClick={() => setViewMode('cards')}
              title="Visual Cards View"
              className={cn(
                'px-2 py-0.5 text-[11px] rounded font-semibold inline-flex items-center gap-1',
                viewMode === 'cards' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
              )}
            >
              <LayoutGrid className="h-3 w-3" />
              Cards
            </button>
          </div>
          <Button
            size="sm"
            variant={alertsOn ? 'default' : 'outline'}
            onClick={handleToggleAlerts}
            className="h-7 px-2.5 text-[11px] gap-1"
          >
            {alertsOn ? <Bell className="h-3 w-3" /> : <BellOff className="h-3 w-3" />}
            Alerts
          </Button>
          <Button size="sm" variant="outline" onClick={handleTestAlert} className="h-7 px-2 text-[11px] gap-1">
            <Send className="h-3 w-3" />
            Test
          </Button>
          <div className="relative">
            <Button
              size="sm"
              variant={spCfg.mode === 'custom' || activeStrategy === 'sandeep_v3' ? 'default' : 'outline'}
              onClick={() => {
                setSpSettingsOpen(false)
                setSandeepSettingsOpen(false)
                setStrategyMenuOpen((v) => !v)
              }}
              className="h-7 px-2.5 text-[11px] gap-1"
            >
              <SlidersHorizontal className="h-3 w-3" />
              {activeStrategy === 'sandeep_v3' ? 'Sandeep Pro v3' : 'Strategy'}
              <ChevronDown className="h-3 w-3 opacity-70" />
            </Button>
            {strategyMenuOpen && (
              <div className="absolute right-0 mt-1 w-64 rounded-md border bg-popover p-1 shadow-lg z-40 space-y-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setStrategyMenuOpen(false)
                    setActiveStrategy('sp_bot')
                    try { localStorage.setItem('sp_screener_strategy', 'sp_bot') } catch {}
                    setSpDraft(spCfg)
                    setSpSettingsOpen(true)
                  }}
                  className={cn(
                    'w-full flex items-center justify-between px-2.5 py-2 rounded text-left text-xs hover:bg-accent',
                    activeStrategy === 'sp_bot' && 'bg-accent/60'
                  )}
                >
                  <span className="font-bold text-amber-400">⚡ SP BOT</span>
                  <span className="text-[10px] text-muted-foreground">
                    {spCfg.mode === 'custom'
                      ? `${spCfg.atr_mult} · ATR ${spCfg.atr_period} · ${spCfg.target_mult}R`
                      : 'Auto · Settings'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setStrategyMenuOpen(false)
                    setActiveStrategy('sandeep_v3')
                    try { localStorage.setItem('sp_screener_strategy', 'sandeep_v3') } catch {}
                    setSandeepDraft(sandeepCfg)
                    setSandeepSettingsOpen(true)
                  }}
                  className={cn(
                    'w-full flex items-center justify-between px-2.5 py-2 rounded text-left text-xs hover:bg-accent',
                    activeStrategy === 'sandeep_v3' && 'bg-accent/60'
                  )}
                >
                  <span className="font-bold text-emerald-400">🎯 Sandeep Pro v3</span>
                  <span className="text-[10px] text-muted-foreground">
                    {sandeepCfg.frequency} · {sandeepCfg.fast_len}/{sandeepCfg.slow_len}
                  </span>
                </button>
              </div>
            )}
            {sandeepSettingsOpen && (
              <div className="absolute right-0 mt-1 w-72 rounded-md border border-emerald-500/40 bg-popover p-2.5 shadow-xl z-50 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-emerald-400 text-[11px]">🎯 Sandeep Pro v3</span>
                  <span className="text-[10px] text-muted-foreground">{sandeepDraft.frequency}</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <label className="flex flex-col gap-0.5 col-span-2">
                    <span className="text-[10px] text-muted-foreground">Signal Frequency</span>
                    <select
                      value={sandeepDraft.frequency}
                      onChange={(e) => setSandeepDraft((d) => ({ ...d, frequency: e.target.value as 'Strict' | 'Balanced' | 'Active' }))}
                      className="h-7 w-full rounded border bg-background px-1.5 text-xs"
                    >
                      <option value="Strict">Strict (6/7 votes, ADX ≥ 25)</option>
                      <option value="Balanced">Balanced (5/7 votes, ADX ≥ 20)</option>
                      <option value="Active">Active (4/7 votes, ADX ≥ 16)</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">Fast MA</span>
                    <input type="number" min="1" max="100" value={sandeepDraft.fast_len} onChange={(e) => setSandeepDraft((d) => ({ ...d, fast_len: e.target.value }))} className="h-7 w-full rounded border bg-background px-1.5 text-xs font-mono" />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">Slow MA</span>
                    <input type="number" min="2" max="200" value={sandeepDraft.slow_len} onChange={(e) => setSandeepDraft((d) => ({ ...d, slow_len: e.target.value }))} className="h-7 w-full rounded border bg-background px-1.5 text-xs font-mono" />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">SL ATR Mult</span>
                    <input type="number" step="0.1" min="0.1" max="10" value={sandeepDraft.atr_mult} onChange={(e) => setSandeepDraft((d) => ({ ...d, atr_mult: e.target.value }))} className="h-7 w-full rounded border bg-background px-1.5 text-xs font-mono" />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">Target R</span>
                    <input type="number" step="0.1" min="0.5" max="10" value={sandeepDraft.target_mult} onChange={(e) => setSandeepDraft((d) => ({ ...d, target_mult: e.target.value }))} className="h-7 w-full rounded border bg-background px-1.5 text-xs font-mono" />
                  </label>
                </div>
                <div className="flex items-center justify-end gap-1 pt-0.5">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[10px]"
                    onClick={() => {
                      const def = { frequency: 'Balanced' as const, fast_len: '10', slow_len: '20', atr_mult: '1.8', target_mult: '2.0' }
                      setSandeepCfg(def); setSandeepDraft(def)
                      try { localStorage.setItem('sp_screener_sandeep_cfg', JSON.stringify(def)) } catch {}
                      setSandeepSettingsOpen(false)
                    }}
                  >
                    Default
                  </Button>
                  <Button
                    size="sm"
                    className="h-6 px-2 text-[10px]"
                    onClick={() => {
                      setActiveStrategy('sandeep_v3')
                      setSandeepCfg(sandeepDraft)
                      try {
                        localStorage.setItem('sp_screener_strategy', 'sandeep_v3')
                        localStorage.setItem('sp_screener_sandeep_cfg', JSON.stringify(sandeepDraft))
                      } catch {}
                      setSandeepSettingsOpen(false)
                    }}
                  >
                    Apply
                  </Button>
                  <Button size="sm" variant="ghost" className="h-6 px-1.5 text-[10px]" onClick={() => setSandeepSettingsOpen(false)}>✕</Button>
                </div>
              </div>
            )}
            {spSettingsOpen && (
              <div className="absolute right-0 mt-1 w-64 rounded-md border border-amber-500/40 bg-popover p-2.5 shadow-xl z-50 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-amber-400 text-[11px]">⚡ SP BOT Settings</span>
                  <span className="text-[10px] text-muted-foreground">
                    {spDraft.mode === 'auto' ? 'Auto' : 'Custom'}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">Mult</span>
                    <input
                      type="number"
                      step="0.05"
                      min="0.1"
                      max="10"
                      value={spDraft.atr_mult}
                      onChange={(e) => setSpDraft((d) => ({ ...d, mode: 'custom', atr_mult: e.target.value }))}
                      className="h-7 w-full rounded border bg-background px-1.5 text-xs font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">ATR</span>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      max="100"
                      value={spDraft.atr_period}
                      onChange={(e) => setSpDraft((d) => ({ ...d, mode: 'custom', atr_period: e.target.value }))}
                      className="h-7 w-full rounded border bg-background px-1.5 text-xs font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[10px] text-muted-foreground">Target R</span>
                    <input
                      type="number"
                      step="0.1"
                      min="0.5"
                      max="10"
                      value={spDraft.target_mult}
                      onChange={(e) => setSpDraft((d) => ({ ...d, mode: 'custom', target_mult: e.target.value }))}
                      className="h-7 w-full rounded border bg-background px-1.5 text-xs font-mono"
                    />
                  </label>
                </div>
                <div className="flex items-center justify-end gap-1 pt-0.5">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[10px]"
                    onClick={() => {
                      const next = { mode: 'auto' as const, atr_mult: '1.65', atr_period: '10', target_mult: '1.9' }
                      setSpCfg(next)
                      setSpDraft(next)
                      try { localStorage.setItem('sp_screener_bot_cfg', JSON.stringify(next)) } catch {}
                      setSpSettingsOpen(false)
                    }}
                  >
                    Auto
                  </Button>
                  <Button
                    size="sm"
                    className="h-6 px-2 text-[10px]"
                    onClick={() => {
                      const next = { ...spDraft, mode: 'custom' as const }
                      setSpCfg(next)
                      try { localStorage.setItem('sp_screener_bot_cfg', JSON.stringify(next)) } catch {}
                      setSpSettingsOpen(false)
                    }}
                  >
                    Apply
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-1.5 text-[10px]"
                    onClick={() => setSpSettingsOpen(false)}
                  >
                    ✕
                  </Button>
                </div>
              </div>
            )}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void runScan(true, false)}
            disabled={loading}
            className="h-7 px-2.5 text-[11px] gap-1"
          >
            <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
          </Button>
        </div>
      </div>

      {toastMsg && (
        <div className="text-xs px-3 py-1.5 rounded border bg-muted/40 flex items-center justify-between">
          <span>{toastMsg}</span>
          <button type="button" onClick={() => setToastMsg(null)} className="text-muted-foreground hover:text-foreground">
            Dismiss
          </button>
        </div>
      )}

      {/* Section Header + Tracked / BUY / SELL / Alerts Summary */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold tracking-wide">{activeCatLabel}</span>
          {data?.updated_ist && (
            <span className="text-[11px] text-muted-foreground">({data.updated_ist} IST)</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
          <span className="px-2.5 py-1 rounded border bg-card">
            Tracked: <span className="text-foreground">{data?.total ?? 0}</span>
          </span>
          <span className="px-2.5 py-1 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-400">
            BUY 🟢 {data?.buy_count ?? 0}
          </span>
          <span className="px-2.5 py-1 rounded border border-rose-500/40 bg-rose-500/10 text-rose-400">
            SELL 🔴 {data?.sell_count ?? 0}
          </span>
          <span className="px-2.5 py-1 rounded border border-amber-500/40 bg-amber-500/10 text-amber-400">
            Alerts 🚨 {data?.ready_count ?? 0}
          </span>
        </div>
      </div>

      {/* Bullish / Bearish Breadth Bar */}
      {(data?.total ?? 0) > 0 && (
        <div className="px-1">
          <div className="h-1.5 w-full rounded-full overflow-hidden bg-muted flex">
            <div
              className="bg-emerald-500 transition-all duration-300"
              style={{ width: `${((data?.buy_count ?? 0) / Math.max(1, data?.total ?? 1)) * 100}%` }}
            />
            <div
              className="bg-rose-500 transition-all duration-300"
              style={{ width: `${((data?.sell_count ?? 0) / Math.max(1, data?.total ?? 1)) * 100}%` }}
            />
          </div>
        </div>
      )}

      {/* Filter Pills + Sector Filter + Sort Selector */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['all', 'All'],
              ['ready', 'Ready for Trade'],
              ['fresh', 'Fresh Breakouts'],
              ['buy', 'BUY Active'],
              ['sell', 'SELL Active'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className={cn(
                'px-2.5 py-0.5 rounded-full text-[11px] font-medium border transition-colors',
                filter === id
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'bg-card text-muted-foreground hover:text-foreground'
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {availableSectors.length > 1 && (
            <select
              value={sectorFilter}
              onChange={(e) => setSectorFilter(e.target.value)}
              className="h-6 rounded border bg-card px-2 text-[11px] font-medium text-foreground outline-none"
            >
              <option value="ALL">Sector: All ({data?.total ?? 0})</option>
              {availableSectors.map(([sec, cnt]) => (
                <option key={sec} value={sec}>
                  {sec} ({cnt})
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => setAiConfluence((prev) => !prev)}
            className={cn(
              'h-6 rounded border px-2 text-[11px] font-medium transition-colors',
              aiConfluence
                ? 'bg-violet-500/20 text-violet-400 border-violet-500/50'
                : 'bg-card text-muted-foreground hover:text-foreground'
            )}
            title="Enable Kronos + MWS-Ultron AI Confluence check on top signals"
          >
            AI Confluence: {aiConfluence ? 'ON' : 'OFF'}
          </button>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortMode)}
            className="h-6 rounded border bg-card px-2 text-[11px] font-medium text-foreground outline-none"
          >
            <option value="default">Sort: Index + A–Z</option>
            <option value="score">Sort: Setup Score</option>
            <option value="gainers">Sort: Top Gainers %</option>
            <option value="losers">Sort: Top Losers %</option>
          </select>
        </div>
      </div>

      {isOptionsTab ? (
        <div className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-bold text-emerald-400 uppercase tracking-wider">
                CALL OPTIONS (CE)
              </span>
              <span className="text-[11px] text-muted-foreground">
                Tracked: {ceItems.length} · BUY: {ceItems.filter((r) => r.trend === 'BUY').length} · SELL:{' '}
                {ceItems.filter((r) => r.trend === 'SELL').length}
              </span>
            </div>
            {renderView(ceItems)}
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-bold text-rose-400 uppercase tracking-wider">
                PUT OPTIONS (PE)
              </span>
              <span className="text-[11px] text-muted-foreground">
                Tracked: {peItems.length} · BUY: {peItems.filter((r) => r.trend === 'BUY').length} · SELL:{' '}
                {peItems.filter((r) => r.trend === 'SELL').length}
              </span>
            </div>
            {renderView(peItems)}
          </div>
        </div>
      ) : (
        renderView(sortedItems)
      )}
      </div>
    </div>
  )
}
