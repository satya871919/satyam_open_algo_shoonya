import {
  Activity,
  ArrowLeft,
  Calendar,
  FlaskConical,
  Layers,
  Play,
  RefreshCw,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { cn } from '@/lib/utils'

interface LotInfo {
  symbol: string
  lot_size: number
  current_contract: string
  expiry: string
  tick_size: number
  source: string
}

interface BacktestSummary {
  capital: number
  usable_margin: number
  cash_buffer_pct: number
  margin_pct: number
  lots_per_trade: number
  total_trades: number
  wins: number
  losses: number
  win_rate: number
  profit_factor: number
  gross_pnl: number
  total_charges: number
  total_slippage: number
  net_pnl: number
  roi_pct: number
  max_drawdown: number
  max_drawdown_pct: number
  peak_margin_used: number
  peak_margin_pct: number
  skipped_margin_signals: number
  rollover_count: number
}

interface MonthlyRow {
  month: string
  month_label: string
  trades: number
  wins: number
  losses: number
  win_rate: number
  gross_pnl: number
  charges: number
  slippage: number
  net_pnl: number
  roi_pct: number
}

interface StockRow {
  symbol: string
  current_contract: string
  lot_size: number
  lot_source: string
  trades: number
  buy_trades: number
  sell_trades: number
  wins: number
  win_rate: number
  avg_margin: number
  gross_pnl: number
  charges: number
  slippage: number
  net_pnl: number
}

interface TradeRow {
  symbol: string
  contract: string
  month: string
  month_label: string
  side: 'BUY' | 'SELL'
  lots: number
  lot_size: number
  qty: number
  entry_time: string
  entry_price: number
  exit_time: string
  exit_price: number
  exit_reason: string
  margin_used: number
  gross_pnl: number
  brokerage: number
  stt: number
  exchange_txn: number
  sebi_ipft: number
  stamp_duty: number
  gst: number
  total_charges: number
  slippage: number
  net_pnl: number
}

interface EquityPoint {
  trade_no: number
  time: string
  cum_pnl: number
  equity: number
}

interface BacktestResult {
  summary: BacktestSummary
  monthly_summary: MonthlyRow[]
  stock_summary: StockRow[]
  trades: TradeRow[]
  equity_curve: EquityPoint[]
  meta: {
    universe: string
    tf: string
    months: number
    strategy: string
    exit_mode: string
    symbols_total: number
    symbols_loaded: number
    data_sources: Record<string, string>
    generated_ist: string
  }
  error?: string
}

const UNIVERSES = [
  { id: 'banknifty_stocks', label: 'BANKNIFTY (12)' },
  { id: 'nifty_stocks', label: 'NIFTY 50 (51)' },
  { id: 'midcap', label: 'MIDCAP' },
  { id: 'finnifty', label: 'FINNIFTY' },
  { id: 'sensex', label: 'SENSEX' },
  { id: 'all', label: 'ALL CORE' },
]

function formatINR(val: number): string {
  const abs = Math.abs(val)
  const sign = val < 0 ? '-' : ''
  if (abs >= 10_000_000) return `${sign}₹${(abs / 10_000_000).toFixed(2)} Cr`
  if (abs >= 100_000) return `${sign}₹${(abs / 100_000).toFixed(2)} L`
  return `${sign}₹${abs.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function EquityCurveSvg({ points, capital }: { points: EquityPoint[]; capital: number }) {
  if (!points || points.length < 2) {
    return (
      <div className="h-[200px] flex items-center justify-center text-xs text-muted-foreground">
        Not enough trades to plot equity curve
      </div>
    )
  }
  const w = 720
  const h = 190
  const pad = 16
  const vals = points.map((p) => p.equity)
  const minV = Math.min(capital, ...vals)
  const maxV = Math.max(capital, ...vals)
  const span = Math.max(1, maxV - minV)

  const coords = points.map((p, idx) => {
    const x = pad + (idx / (points.length - 1)) * (w - pad * 2)
    const y = h - pad - ((p.equity - minV) / span) * (h - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const baseY = h - pad - ((capital - minV) / span) * (h - pad * 2)
  const lastEq = points[points.length - 1]?.equity ?? capital
  const isUp = lastEq >= capital

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-[200px]">
      <line
        x1={pad}
        y1={baseY}
        x2={w - pad}
        y2={baseY}
        stroke="currentColor"
        strokeOpacity={0.2}
        strokeDasharray="4 4"
      />
      <polyline
        fill="none"
        stroke={isUp ? '#22c55e' : '#ef4444'}
        strokeWidth="2.2"
        points={coords.join(' ')}
      />
    </svg>
  )
}

export default function SpScreenerBacktest() {
  const [universe, setUniverse] = useState('banknifty_stocks')
  const [tf, setTf] = useState('1h')
  const [months, setMonths] = useState(6)
  const [strategy, setStrategy] = useState<'sp_bot' | 'sandeep_pro_v3'>('sp_bot')
  const [exitMode, setExitMode] = useState<'flip' | 'target_or_flip'>('flip')
  const [capital, setCapital] = useState(10_000_000)
  const [lotsPerTrade, setLotsPerTrade] = useState(1)
  const [cashBufferPct, setCashBufferPct] = useState(20)
  const [marginPct, setMarginPct] = useState(22)
  const [brokerage, setBrokerage] = useState(20)
  const [slippagePct, setSlippagePct] = useState(0.05)

  const [lotPreview, setLotPreview] = useState<LotInfo[]>([])
  const [loadingLots, setLoadingLots] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<BacktestResult | null>(null)
  const [activeTab, setActiveTab] = useState<'monthly' | 'stocks' | 'trades' | 'costs'>('monthly')
  const [tradeSearch, setTradeSearch] = useState('')

  const fetchLots = useCallback(async (u: string) => {
    setLoadingLots(true)
    try {
      const res = await fetch(`/api/sp-screener/lot-sizes?universe=${encodeURIComponent(u)}`, {
        credentials: 'include',
      })
      if (res.ok) {
        const data = await res.json()
        setLotPreview(data.items || [])
      }
    } catch {
      // ignore preview failure
    } finally {
      setLoadingLots(false)
    }
  }, [])

  useEffect(() => {
    fetchLots(universe)
  }, [universe, fetchLots])

  const runBacktest = async () => {
    setRunning(true)
    setError(null)
    try {
      const csrfRes = await fetch('/auth/csrf-token', { credentials: 'include' })
      const csrfJson = csrfRes.ok ? await csrfRes.json() : {}
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (csrfJson?.csrf_token) {
        headers['X-CSRFToken'] = csrfJson.csrf_token
      }

      const res = await fetch('/api/sp-screener/backtest', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          universe,
          tf,
          months,
          strategy,
          exit_mode: exitMode,
          capital,
          lots_per_trade: lotsPerTrade,
          cash_buffer_pct: cashBufferPct,
          margin_pct: marginPct,
          brokerage_per_order: brokerage,
          slippage_pct: slippagePct,
        }),
      })
      const data: BacktestResult = await res.json()
      if (!res.ok || data.error) {
        setError(data.error || `Request failed (${res.status})`)
      } else {
        setResult(data)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backtest request failed')
    } finally {
      setRunning(false)
    }
  }

  const filteredTrades = useMemo(() => {
    if (!result?.trades) return []
    const q = tradeSearch.trim().toUpperCase()
    if (!q) return result.trades
    return result.trades.filter(
      (t) =>
        t.symbol.toUpperCase().includes(q) ||
        t.contract.toUpperCase().includes(q) ||
        t.month_label.toUpperCase().includes(q) ||
        t.side.includes(q)
    )
  }, [result, tradeSearch])

  const s = result?.summary

  return (
    <div className="space-y-6 pb-10">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <Link to="/dashboard">
            <Button variant="outline" size="sm" className="gap-1.5">
              <ArrowLeft className="h-4 w-4" />
              Dashboard
            </Button>
          </Link>
          <div>
            <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2">
              <FlaskConical className="h-6 w-6 text-emerald-500" />
              Screener Backtest (6M Futures)
            </h1>
            <p className="text-xs text-muted-foreground">
              SP Screener signals simulated on monthly NSE Futures contracts with exact Lot Sizes, STT, Stamp Duty, Slippage & Margin Cap
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link to="/sp-screener">
            <Button variant="outline" size="sm">
              Open Live SP Screener
            </Button>
          </Link>
          <Button onClick={runBacktest} disabled={running} className="gap-2 bg-emerald-600 hover:bg-emerald-700 text-white">
            {running ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {running ? 'Running Backtest...' : `Run ${months}M Futures Backtest`}
          </Button>
        </div>
      </div>

      {/* Config Panel */}
      <Card className="p-4 space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6 gap-3">
          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Universe</label>
            <select
              value={universe}
              onChange={(e) => setUniverse(e.target.value)}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            >
              {UNIVERSES.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Timeframe</label>
            <select
              value={tf}
              onChange={(e) => setTf(e.target.value)}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            >
              <option value="5m">5m</option>
              <option value="15m">15m</option>
              <option value="30m">30m</option>
              <option value="1h">1h (Best 6M)</option>
              <option value="1d">1d</option>
            </select>
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Months</label>
            <input
              type="number"
              min={1}
              max={12}
              value={months}
              onChange={(e) => setMonths(Math.max(1, Math.min(12, Number(e.target.value) || 6)))}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            />
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Strategy</label>
            <select
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as 'sp_bot' | 'sandeep_pro_v3')}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            >
              <option value="sp_bot">SP BOT (HA + ATR)</option>
              <option value="sandeep_pro_v3">Sandeep Pro v3</option>
            </select>
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Exit Mode</label>
            <select
              value={exitMode}
              onChange={(e) => setExitMode(e.target.value as 'flip' | 'target_or_flip')}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            >
              <option value="flip">Stop & Reverse (Flip)</option>
              <option value="target_or_flip">Target Hit or Flip</option>
            </select>
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Total Margin (₹)</label>
            <input
              type="number"
              step={500000}
              value={capital}
              onChange={(e) => setCapital(Math.max(100000, Number(e.target.value) || 10_000_000))}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            />
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Lots / Trade</label>
            <input
              type="number"
              min={1}
              max={50}
              value={lotsPerTrade}
              onChange={(e) => setLotsPerTrade(Math.max(1, Number(e.target.value) || 1))}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            />
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Cash Buffer (%)</label>
            <input
              type="number"
              min={0}
              max={60}
              value={cashBufferPct}
              onChange={(e) => setCashBufferPct(Math.max(0, Math.min(60, Number(e.target.value) || 0)))}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            />
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Margin / Lot (%)</label>
            <input
              type="number"
              min={10}
              max={100}
              value={marginPct}
              onChange={(e) => setMarginPct(Math.max(10, Math.min(100, Number(e.target.value) || 22)))}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            />
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Brokerage / Order (₹)</label>
            <input
              type="number"
              min={0}
              max={200}
              value={brokerage}
              onChange={(e) => setBrokerage(Math.max(0, Number(e.target.value) || 0))}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            />
          </div>

          <div>
            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Slippage / Side (%)</label>
            <input
              type="number"
              step={0.01}
              min={0}
              max={2}
              value={slippagePct}
              onChange={(e) => setSlippagePct(Math.max(0, Number(e.target.value) || 0))}
              className="w-full h-9 rounded-md border bg-background px-2.5 text-xs"
            />
          </div>
        </div>

        {/* Lot Size Strip */}
        <div className="pt-2 border-t flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-muted-foreground font-medium mr-1">
            NFO Lot Sizes ({loadingLots ? 'loading...' : `${lotPreview.length} symbols`}):
          </span>
          {lotPreview.slice(0, 14).map((item) => (
            <Badge key={item.symbol} variant="secondary" className="text-[10px] font-mono">
              {item.symbol}: {item.lot_size}
            </Badge>
          ))}
          {lotPreview.length > 14 && (
            <span className="text-muted-foreground">+{lotPreview.length - 14} more</span>
          )}
        </div>
      </Card>

      {error && (
        <Card className="p-4 border-red-500/40 bg-red-500/10 text-red-400 text-sm flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </Card>
      )}

      {s && result && (
        <>
          {/* KPI Summary Cards */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
            <Card className="p-4">
              <div className="text-xs text-muted-foreground">Net P&L ({months}M)</div>
              <div className={cn('text-xl font-bold mt-1', s.net_pnl >= 0 ? 'text-green-500' : 'text-red-500')}>
                {formatINR(s.net_pnl)}
              </div>
              <div className="text-[11px] text-muted-foreground mt-1">
                ROI: <span className={s.roi_pct >= 0 ? 'text-green-500' : 'text-red-500'}>{s.roi_pct}%</span> on {formatINR(s.capital)}
              </div>
            </Card>

            <Card className="p-4">
              <div className="text-xs text-muted-foreground">Gross P&L</div>
              <div className={cn('text-xl font-bold mt-1', s.gross_pnl >= 0 ? 'text-green-400' : 'text-red-400')}>
                {formatINR(s.gross_pnl)}
              </div>
              <div className="text-[11px] text-muted-foreground mt-1">Before taxes & slippage</div>
            </Card>

            <Card className="p-4">
              <div className="text-xs text-muted-foreground">Charges + Slippage</div>
              <div className="text-xl font-bold mt-1 text-amber-400">
                -{formatINR(s.total_charges + s.total_slippage)}
              </div>
              <div className="text-[11px] text-muted-foreground mt-1">
                Tax: {formatINR(s.total_charges)} | Slip: {formatINR(s.total_slippage)}
              </div>
            </Card>

            <Card className="p-4">
              <div className="text-xs text-muted-foreground">Trades & Win Rate</div>
              <div className="text-xl font-bold mt-1">
                {s.total_trades} <span className="text-sm font-normal text-muted-foreground">({s.win_rate}%)</span>
              </div>
              <div className="text-[11px] text-muted-foreground mt-1">
                W: {s.wins} / L: {s.losses} | PF: {s.profit_factor}
              </div>
            </Card>

            <Card className="p-4">
              <div className="text-xs text-muted-foreground">Max Drawdown</div>
              <div className="text-xl font-bold mt-1 text-red-400">-{formatINR(s.max_drawdown)}</div>
              <div className="text-[11px] text-muted-foreground mt-1">-{s.max_drawdown_pct}% from peak</div>
            </Card>

            <Card className="p-4">
              <div className="text-xs text-muted-foreground">Peak Margin Used</div>
              <div className="text-xl font-bold mt-1 text-blue-400">
                {formatINR(s.peak_margin_used)}
              </div>
              <div className="text-[11px] text-muted-foreground mt-1">
                {s.peak_margin_pct}% | Skipped: {s.skipped_margin_signals} | Roll: {s.rollover_count}
              </div>
            </Card>
          </div>

          {/* Meta Info */}
          <div className="text-xs text-muted-foreground flex flex-wrap items-center gap-3">
            <span>Loaded: {result.meta.symbols_loaded}/{result.meta.symbols_total} symbols</span>
            <span>Strategy: {result.meta.strategy}</span>
            <span>Exit: {result.meta.exit_mode}</span>
            <span>Generated: {result.meta.generated_ist}</span>
          </div>

          {/* Tabs */}
          <div className="flex flex-wrap gap-2 border-b pb-2">
            {[
              { id: 'monthly', label: `Month-wise P&L (${result.monthly_summary.length})`, icon: Calendar },
              { id: 'stocks', label: `Stock & Lot Size (${result.stock_summary.length})`, icon: Layers },
              { id: 'trades', label: `Trade Book (${result.trades.length})`, icon: Activity },
              { id: 'costs', label: 'Equity Curve & Cost Rules', icon: TrendingUp },
            ].map((tab) => {
              const Icon = tab.icon
              return (
                <Button
                  key={tab.id}
                  variant={activeTab === tab.id ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setActiveTab(tab.id as typeof activeTab)}
                  className="gap-1.5"
                >
                  <Icon className="h-3.5 w-3.5" />
                  {tab.label}
                </Button>
              )
            })}
          </div>

          {/* Monthly Tab */}
          {activeTab === 'monthly' && (
            <Card className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="border-b bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="text-left p-3">Month</th>
                    <th className="text-right p-3">Trades</th>
                    <th className="text-right p-3">Wins / Losses</th>
                    <th className="text-right p-3">Win Rate</th>
                    <th className="text-right p-3">Gross P&L</th>
                    <th className="text-right p-3">Charges</th>
                    <th className="text-right p-3">Slippage</th>
                    <th className="text-right p-3">Net P&L</th>
                    <th className="text-right p-3">ROI %</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {result.monthly_summary.map((m) => (
                    <tr key={m.month} className="hover:bg-muted/20">
                      <td className="p-3 font-medium">{m.month_label}</td>
                      <td className="p-3 text-right">{m.trades}</td>
                      <td className="p-3 text-right">
                        <span className="text-green-500">{m.wins}</span> / <span className="text-red-500">{m.losses}</span>
                      </td>
                      <td className="p-3 text-right">{m.win_rate}%</td>
                      <td className={cn('p-3 text-right font-mono', m.gross_pnl >= 0 ? 'text-green-400' : 'text-red-400')}>
                        {formatINR(m.gross_pnl)}
                      </td>
                      <td className="p-3 text-right font-mono text-amber-400">-{formatINR(m.charges)}</td>
                      <td className="p-3 text-right font-mono text-amber-400">-{formatINR(m.slippage)}</td>
                      <td className={cn('p-3 text-right font-mono font-semibold', m.net_pnl >= 0 ? 'text-green-500' : 'text-red-500')}>
                        {formatINR(m.net_pnl)}
                      </td>
                      <td className={cn('p-3 text-right font-mono', m.roi_pct >= 0 ? 'text-green-500' : 'text-red-500')}>
                        {m.roi_pct}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}

          {/* Stocks Tab */}
          {activeTab === 'stocks' && (
            <Card className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="border-b bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="text-left p-3">Symbol</th>
                    <th className="text-left p-3">Futures Contract</th>
                    <th className="text-left p-3">Chart Source</th>
                    <th className="text-right p-3">Lot Size</th>
                    <th className="text-right p-3">Trades (B/S)</th>
                    <th className="text-right p-3">Win Rate</th>
                    <th className="text-right p-3">Avg Margin</th>
                    <th className="text-right p-3">Gross P&L</th>
                    <th className="text-right p-3">Charges + Slip</th>
                    <th className="text-right p-3">Net P&L</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {result.stock_summary.map((st) => (
                    <tr key={st.symbol} className="hover:bg-muted/20">
                      <td className="p-3 font-semibold">{st.symbol}</td>
                      <td className="p-3 font-mono text-muted-foreground">{st.current_contract}</td>
                      <td className="p-3 font-mono text-[11px] text-blue-400">
                        {result.meta.data_sources?.[st.symbol] || 'N/A'}
                      </td>
                      <td className="p-3 text-right font-mono">
                        {st.lot_size}
                        <span className="ml-1 text-[10px] text-muted-foreground">({st.lot_source})</span>
                      </td>
                      <td className="p-3 text-right">
                        {st.trades} <span className="text-muted-foreground">({st.buy_trades}/{st.sell_trades})</span>
                      </td>
                      <td className="p-3 text-right">{st.win_rate}%</td>
                      <td className="p-3 text-right font-mono">{formatINR(st.avg_margin)}</td>
                      <td className={cn('p-3 text-right font-mono', st.gross_pnl >= 0 ? 'text-green-400' : 'text-red-400')}>
                        {formatINR(st.gross_pnl)}
                      </td>
                      <td className="p-3 text-right font-mono text-amber-400">-{formatINR(st.charges + st.slippage)}</td>
                      <td className={cn('p-3 text-right font-mono font-semibold', st.net_pnl >= 0 ? 'text-green-500' : 'text-red-500')}>
                        {formatINR(st.net_pnl)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}

          {/* Trades Tab */}
          {activeTab === 'trades' && (
            <div className="space-y-3">
              <input
                type="text"
                placeholder="Filter by symbol, contract (e.g. DECFUT), month, or BUY/SELL..."
                value={tradeSearch}
                onChange={(e) => setTradeSearch(e.target.value)}
                className="w-full sm:w-96 h-9 rounded-md border bg-background px-3 text-xs"
              />
              <Card className="overflow-x-auto max-h-[540px]">
                <table className="w-full text-xs">
                  <thead className="border-b bg-muted/40 text-muted-foreground sticky top-0">
                    <tr>
                      <th className="text-left p-2.5">Contract</th>
                      <th className="text-left p-2.5">Side</th>
                      <th className="text-right p-2.5">Qty (Lots×Size)</th>
                      <th className="text-left p-2.5">Entry Time</th>
                      <th className="text-right p-2.5">Entry</th>
                      <th className="text-left p-2.5">Exit Time</th>
                      <th className="text-right p-2.5">Exit</th>
                      <th className="text-left p-2.5">Reason</th>
                      <th className="text-right p-2.5">Gross P&L</th>
                      <th className="text-right p-2.5">Charges</th>
                      <th className="text-right p-2.5">Slippage</th>
                      <th className="text-right p-2.5">Net P&L</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {filteredTrades.slice(0, 500).map((t, idx) => (
                      <tr key={`${t.contract}-${t.entry_time}-${idx}`} className="hover:bg-muted/20">
                        <td className="p-2.5 font-mono font-medium">{t.contract}</td>
                        <td className="p-2.5">
                          <Badge variant={t.side === 'BUY' ? 'default' : 'destructive'} className="text-[10px]">
                            {t.side === 'BUY' ? <TrendingUp className="h-3 w-3 mr-1" /> : <TrendingDown className="h-3 w-3 mr-1" />}
                            {t.side}
                          </Badge>
                        </td>
                        <td className="p-2.5 text-right font-mono">
                          {t.qty} <span className="text-muted-foreground">({t.lots}×{t.lot_size})</span>
                        </td>
                        <td className="p-2.5 text-muted-foreground">{t.entry_time}</td>
                        <td className="p-2.5 text-right font-mono">{t.entry_price.toFixed(2)}</td>
                        <td className="p-2.5 text-muted-foreground">{t.exit_time}</td>
                        <td className="p-2.5 text-right font-mono">{t.exit_price.toFixed(2)}</td>
                        <td className="p-2.5">
                          <Badge variant="outline" className="text-[10px]">
                            {t.exit_reason}
                          </Badge>
                        </td>
                        <td className={cn('p-2.5 text-right font-mono', t.gross_pnl >= 0 ? 'text-green-400' : 'text-red-400')}>
                          {formatINR(t.gross_pnl)}
                        </td>
                        <td className="p-2.5 text-right font-mono text-amber-400">-{t.total_charges.toFixed(2)}</td>
                        <td className="p-2.5 text-right font-mono text-amber-400">-{t.slippage.toFixed(2)}</td>
                        <td className={cn('p-2.5 text-right font-mono font-semibold', t.net_pnl >= 0 ? 'text-green-500' : 'text-red-500')}>
                          {formatINR(t.net_pnl)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            </div>
          )}

          {/* Equity Curve & Costs Tab */}
          {activeTab === 'costs' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <Card className="p-4">
                <h3 className="text-sm font-semibold mb-2">Portfolio Equity Curve (Starting: {formatINR(s.capital)})</h3>
                <EquityCurveSvg points={result.equity_curve} capital={s.capital} />
              </Card>
              <Card className="p-4 space-y-2 text-xs">
                <h3 className="text-sm font-semibold mb-2">NSE Futures Cost & Margin Rules Applied</h3>
                <ul className="space-y-1.5 text-muted-foreground list-disc pl-4">
                  <li><strong>Brokerage:</strong> ₹{brokerage} per order (₹{brokerage * 2} round-trip)</li>
                  <li><strong>STT (Securities Transaction Tax):</strong> 0.02% on Sell value</li>
                  <li><strong>Exchange Txn Charges:</strong> 0.00173% on total turnover</li>
                  <li><strong>Stamp Duty:</strong> 0.002% on Buy value</li>
                  <li><strong>SEBI + IPFT Charges:</strong> 0.0002% on total turnover</li>
                  <li><strong>GST:</strong> 18% on (Brokerage + Exchange + SEBI + IPFT)</li>
                  <li><strong>Slippage:</strong> {slippagePct}% per side (Buy & Sell)</li>
                  <li><strong>Monthly Rollover:</strong> Open positions crossing monthly expiry are closed & re-opened in next month&apos;s contract with rollover costs.</li>
                  <li><strong>Margin Cap:</strong> {formatINR(s.usable_margin)} usable ({cashBufferPct}% cash buffer kept free from {formatINR(s.capital)}).</li>
                </ul>
              </Card>
            </div>
          )}
        </>
      )}
    </div>
  )
}
