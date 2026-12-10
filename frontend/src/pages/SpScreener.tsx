import {
  Bell,
  BellOff,
  CandlestickChart,
  RefreshCw,
  Send,
  Star,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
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
  instrument_type?: 'INDEX' | 'EQUITY' | 'CALL' | 'PUT'
  tf: string
  trend: 'BUY' | 'SELL'
  status: string
  ready: boolean
  fresh: string | null
  breakout?: string
  entry_time?: string
  ltp: number
  entry: number
  pnl: number
  sl: number
  target: number
  signal_gap: number
  gap_pct: number
  next_flip_label: string
  next_flip_price: number
  ha_candle: 'GREEN' | 'RED'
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
  items: ScreenerItem[]
  error?: string
}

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

export default function SpScreener() {
  const [universe, setUniverse] = useState<UniverseId>('nifty_stocks')
  const [tf, setTf] = useState<'5m' | '15m'>('5m')
  const [data, setData] = useState<ScanResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [alertsOn, setAlertsOn] = useState(false)
  const [toastMsg, setToastMsg] = useState<string | null>(null)
  const [wsLive, setWsLive] = useState(false)
  const [starred, setStarred] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem(STAR_KEY) || '{}')
    } catch {
      return {}
    }
  })

  const prevLtpRef = useRef<Record<string, number>>({})
  const tabCacheRef = useRef<Record<string, ScanResponse>>({})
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
    async (force = false, silent = false) => {
      if (!silent) setLoading(true)
      if (!silent) setError(null)
      try {
        const res = await fetch(
          `/api/sp-screener/scan?universe=${universe}&tf=${tf}&force=${force ? '1' : '0'}`,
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
      } catch (err) {
        if (!silent) setError(err instanceof Error ? err.message : 'Scan failed')
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [universe, tf]
  )

  useEffect(() => {
    const cached = tabCacheRef.current[`${universe}:${tf}`]
    if (cached) {
      setData(cached)
      void runScan(false, true)
    } else {
      void runScan(false, false)
    }
    const id = window.setInterval(() => void runScan(false, true), 15000)
    return () => window.clearInterval(id)
  }, [runScan, universe, tf])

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
                  const pnl = isBuy ? ltp - it.entry : it.entry - ltp
                  const signal_gap = Math.abs(ltp - it.sl)
                  const gap_pct = ltp > 0 ? (signal_gap / ltp) * 100 : it.gap_pct
                  const ready = it.fresh != null || gap_pct <= 0.35
                  const breakout =
                    it.fresh === 'BUY' || (isBuy && ltp >= it.target)
                      ? 'BREAK UP'
                      : it.fresh === 'SELL' || (!isBuy && ltp <= it.target)
                        ? 'BREAK DOWN'
                        : '-'
                  return {
                    ...it,
                    ltp: Number(ltp.toFixed(2)),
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
  }, [universe, data?.total])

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

  const sortedItems = useMemo(() => {
    const items = [...(data?.items ?? [])]
    items.sort((a, b) => {
      const sa = starred[`${a.exchange}:${a.symbol}`] ? 1 : 0
      const sb = starred[`${b.exchange}:${b.symbol}`] ? 1 : 0
      if (sa !== sb) return sb - sa
      return 0
    })
    return items
  }, [data, starred])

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
              const isAlertGap = item.gap_pct <= 0.35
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
                  <td className="py-1.5 px-2 font-bold tracking-wide">{item.symbol}</td>
                  <td className="py-1.5 px-1.5 text-[10.5px] text-muted-foreground uppercase">
                    {item.instrument_type || 'EQUITY'}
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
                onClick={() => setUniverse(c.id)}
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
            {(['5m', '15m'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTf(t)}
                className={cn(
                  'px-2 py-0.5 text-[11px] rounded font-semibold',
                  tf === t ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'
                )}
              >
                {t}
              </button>
            ))}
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
            {renderTable(ceItems)}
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
            {renderTable(peItems)}
          </div>
        </div>
      ) : (
        renderTable(sortedItems)
      )}
      </div>
    </div>
  )
}
