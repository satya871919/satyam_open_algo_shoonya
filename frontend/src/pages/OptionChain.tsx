import {
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  RefreshCw,
  TrendingUp,
  Wifi,
  WifiOff,
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { oiProfileApi } from '@/api/oi-profile'
import {
  BarSettingsDropdown,
  ColumnConfigDropdown,
  ColumnReorderPanel,
  ViewModeToggle,
} from '@/components/option-chain'
import { PlaceOrderDialog } from '@/components/trading'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useOptionChainLive } from '@/hooks/useOptionChainLive'
import { useOptionChainPreferences } from '@/hooks/useOptionChainPreferences'
import { useSupportedExchanges } from '@/hooks/useSupportedExchanges'
import {
  calculateBreakeven,
  calculateBuildup,
  calculateDex,
  calculateDteDays,
  calculateGex,
  calculateIntrinsicValue,
  calculateItmProb,
  calculateMaxPain,
  calculatePctChange,
  calculatePop,
  calculateTimeValue,
  formatExposureCr,
  formatIndianCompact,
} from '@/lib/optionChainAnalytics'
import { serverSentence } from '@/lib/serverSentence'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/authStore'
import type { BarDataSource, BarStyle, ColumnKey, OptionStrike } from '@/types/option-chain'
import { COLUMN_DEFINITIONS } from '@/types/option-chain'
import { showToast } from '@/utils/toast'

// FNO_EXCHANGES and DEFAULT_UNDERLYINGS are now provided by useSupportedExchanges() hook

const STRIKE_COUNTS = [
  { value: 5, label: '5 strikes' },
  { value: 10, label: '10 strikes' },
  { value: 15, label: '15 strikes' },
  { value: 20, label: '20 strikes' },
  { value: 25, label: '25 strikes' },
]

function formatPrice(num: number | undefined | null): string {
  if (num === undefined || num === null) return '0.00'
  return num.toFixed(2)
}

/**
 * Format a Greek, rendering a dash when it is not computable for that leg.
 *
 * A missing Greek is genuinely absent (no quote, expired chain, or an
 * unconvergeable price) and must not be shown as 0.00, which a trader would
 * read as a real value.
 */
function formatGreek(num: number | undefined | null, decimals: number): string {
  if (num === undefined || num === null || !Number.isFinite(num)) return '-'
  return num.toFixed(decimals)
}

/** Dim the placeholder dash so absent Greeks recede instead of reading as data. */
function greekMutedClass(num: number | undefined | null): string {
  return num === undefined || num === null || !Number.isFinite(num)
    ? 'text-muted-foreground/50'
    : ''
}

function convertExpiryForAPI(expiry: string): string {
  if (!expiry) return ''
  const parts = expiry.split('-')
  if (parts.length === 3) {
    return `${parts[0]}${parts[1].toUpperCase()}${parts[2].slice(-2)}`
  }
  return expiry.replace(/-/g, '').toUpperCase()
}

function calculatePCR(chain: OptionStrike[]): number {
  let totalCeOi = 0
  let totalPeOi = 0

  chain.forEach((strike) => {
    if (strike.ce?.oi) totalCeOi += strike.ce.oi
    if (strike.pe?.oi) totalPeOi += strike.pe?.oi ?? 0
  })

  if (totalCeOi === 0) return 0
  return totalPeOi / totalCeOi
}

function calculateTotals(chain: OptionStrike[]): {
  ceVolume: number
  peVolume: number
  ceOi: number
  peOi: number
  ceOiChange: number
  peOiChange: number
} {
  let ceVolume = 0
  let peVolume = 0
  let ceOi = 0
  let peOi = 0
  let ceOiChange = 0
  let peOiChange = 0

  chain.forEach((strike) => {
    if (strike.ce) {
      ceVolume += strike.ce.volume ?? 0
      ceOi += strike.ce.oi ?? 0
      ceOiChange += strike.ce.oi_change ?? 0
    }
    if (strike.pe) {
      peVolume += strike.pe.volume ?? 0
      peOi += strike.pe.oi ?? 0
      peOiChange += strike.pe.oi_change ?? 0
    }
  })

  return { ceVolume, peVolume, ceOi, peOi, ceOiChange, peOiChange }
}

function getMaxValue(chain: OptionStrike[], dataSource: BarDataSource): number {
  let maxVal = 0
  chain.forEach((strike) => {
    const ceVal = dataSource === 'oi' ? strike.ce?.oi : strike.ce?.volume
    const peVal = dataSource === 'oi' ? strike.pe?.oi : strike.pe?.volume
    if (ceVal && ceVal > maxVal) maxVal = ceVal
    if (peVal && peVal > maxVal) maxVal = peVal
  })
  return maxVal || 1
}

interface ChainExtremes {
  maxCeOi: number
  maxPeOi: number
  maxCeOiChg: number
  maxPeOiChg: number
  maxCeVol: number
  maxPeVol: number
  maxAbsGex: number
  maxAbsDex: number
}

function getChainExtremes(
  chain: OptionStrike[],
  spotPrice: number
): ChainExtremes {
  let maxCeOi = 0
  let maxPeOi = 0
  let maxCeOiChg = 0
  let maxPeOiChg = 0
  let maxCeVol = 0
  let maxPeVol = 0
  let maxAbsGex = 0
  let maxAbsDex = 0

  chain.forEach((strike) => {
    const ceOi = strike.ce?.oi ?? 0
    const peOi = strike.pe?.oi ?? 0
    const ceOiChg = Math.abs(strike.ce?.oi_change ?? 0)
    const peOiChg = Math.abs(strike.pe?.oi_change ?? 0)
    const ceVol = strike.ce?.volume ?? 0
    const peVol = strike.pe?.volume ?? 0

    if (ceOi > maxCeOi) maxCeOi = ceOi
    if (peOi > maxPeOi) maxPeOi = peOi
    if (ceOiChg > maxCeOiChg) maxCeOiChg = ceOiChg
    if (peOiChg > maxPeOiChg) maxPeOiChg = peOiChg
    if (ceVol > maxCeVol) maxCeVol = ceVol
    if (peVol > maxPeVol) maxPeVol = peVol

    const ceGex = calculateGex(strike.ce?.gamma, ceOi, spotPrice, 'ce')
    const peGex = calculateGex(strike.pe?.gamma, peOi, spotPrice, 'pe')
    const ceDex = calculateDex(strike.ce?.delta, ceOi, spotPrice)
    const peDex = calculateDex(strike.pe?.delta, peOi, spotPrice)

    if (ceGex !== null) maxAbsGex = Math.max(maxAbsGex, Math.abs(ceGex))
    if (peGex !== null) maxAbsGex = Math.max(maxAbsGex, Math.abs(peGex))
    if (ceDex !== null) maxAbsDex = Math.max(maxAbsDex, Math.abs(ceDex))
    if (peDex !== null) maxAbsDex = Math.max(maxAbsDex, Math.abs(peDex))
  })

  return {
    maxCeOi: maxCeOi || 1,
    maxPeOi: maxPeOi || 1,
    maxCeOiChg: maxCeOiChg || 1,
    maxPeOiChg: maxPeOiChg || 1,
    maxCeVol: maxCeVol || 1,
    maxPeVol: maxPeVol || 1,
    maxAbsGex: maxAbsGex || 1,
    maxAbsDex: maxAbsDex || 1,
  }
}

interface PlaceOrderParams {
  symbol: string
  exchange: string
  action: 'BUY' | 'SELL'
  lotSize: number
  tickSize: number
}

interface OptionChainSideRowProps {
  side: 'ce' | 'pe'
  strike: OptionStrike
  previousStrike: OptionStrike | undefined
  baselineOiMap: Map<string, number>
  extremes: ChainExtremes
  maxBarValue: number
  spotPrice: number
  forwardPrice: number
  visibleColumns: ColumnKey[]
  barDataSource: BarDataSource
  barStyle: BarStyle
  optionExchange: string
  hoveredStrike: number | null
  onHoverStrike: (strike: number | null) => void
  onPlaceOrder: (params: PlaceOrderParams) => void
}

const COL_WIDTH_CLASS = 'w-[98px] shrink-0 px-2 box-border'

const OptionChainSideRow = React.memo(function OptionChainSideRow({
  side,
  strike,
  previousStrike,
  baselineOiMap,
  extremes,
  maxBarValue,
  spotPrice,
  forwardPrice,
  visibleColumns,
  barDataSource,
  barStyle,
  optionExchange,
  hoveredStrike,
  onHoverStrike,
  onPlaceOrder,
}: OptionChainSideRowProps) {
  const leg = side === 'ce' ? strike.ce : strike.pe
  const prevLeg = side === 'ce' ? previousStrike?.ce : previousStrike?.pe
  const label = strike.ce?.label ?? strike.pe?.label ?? ''
  const isATM = label === 'ATM'
  const isHovered = hoveredStrike === strike.strike

  const isITM =
    side === 'ce'
      ? spotPrice > 0
        ? strike.strike < spotPrice
        : label.startsWith('ITM')
      : spotPrice > 0
        ? strike.strike > spotPrice
        : label.startsWith('OTM')

  const ltpChanged = prevLeg?.ltp !== undefined && prevLeg.ltp !== leg?.ltp
  const flashClass = ltpChanged
    ? leg && prevLeg && leg.ltp > prevLeg.ltp
      ? 'bg-emerald-500/30 rounded px-1'
      : 'bg-rose-500/30 rounded px-1'
    : ''

  const spread = leg && leg.bid > 0 && leg.ask > 0 ? leg.ask - leg.bid : 0
  const spreadClass =
    spread <= 1 ? 'text-emerald-400' : spread <= 2 ? 'text-amber-400' : 'text-rose-400'
  const pctChg = calculatePctChange(leg?.ltp, leg?.prev_close)

  const refFut = forwardPrice > 0 ? forwardPrice : spotPrice
  const intSpot = calculateIntrinsicValue(side, strike.strike, spotPrice)
  const timeSpot = calculateTimeValue(leg?.ltp, intSpot)
  const intFut = calculateIntrinsicValue(side, strike.strike, refFut)
  const timeFut = calculateTimeValue(leg?.ltp, intFut)

  const gex = calculateGex(leg?.gamma, leg?.oi, spotPrice, side)
  const dex = calculateDex(leg?.delta, leg?.oi, spotPrice)
  const sessionOiDelta = leg ? (leg.oi ?? 0) - (baselineOiMap.get(leg.symbol) ?? leg.oi ?? 0) : 0
  const oiDelta =
    typeof leg?.oi_change === 'number' && leg.oi_change !== 0 ? leg.oi_change : sessionOiDelta
  const buildup = calculateBuildup(leg?.ltp, leg?.prev_close, oiDelta)

  const maxSideOi = side === 'ce' ? extremes.maxCeOi : extremes.maxPeOi
  const maxSideOiChg = side === 'ce' ? extremes.maxCeOiChg : extremes.maxPeOiChg
  const maxSideVol = side === 'ce' ? extremes.maxCeVol : extremes.maxPeVol
  const isMaxOi = (leg?.oi ?? 0) > 0 && (leg?.oi ?? 0) >= maxSideOi * 0.999

  const barValue = barDataSource === 'oi' ? leg?.oi : leg?.volume
  const barPercent = barValue ? Math.min((barValue / maxBarValue) * 100, 100) : 0
  const rowBarClass =
    side === 'ce'
      ? barStyle === 'gradient'
        ? 'bg-gradient-to-r from-emerald-500/10 to-transparent'
        : 'bg-emerald-500/10'
      : barStyle === 'gradient'
        ? 'bg-gradient-to-l from-rose-500/10 to-transparent'
        : 'bg-rose-500/10'

  const numClass = 'font-mono tabular-nums text-xs leading-tight'

  const renderBuildup = (code: ReturnType<typeof calculateBuildup>) => {
    if (!code) return <span className={cn(numClass, 'text-muted-foreground/50')}>-</span>
    const bullish = code === 'LB' || code === 'SC'
    return (
      <span
        className={cn(numClass, 'font-semibold', bullish ? 'text-emerald-400' : 'text-rose-400')}
      >
        {bullish ? '↑' : '↓'} {code}
      </span>
    )
  }

  const renderCellBar = (pct: number, tone: 'green' | 'red' | 'amber') => {
    if (pct <= 0) return null
    const color =
      tone === 'green'
        ? 'bg-emerald-500/20'
        : tone === 'amber'
          ? 'bg-amber-500/20'
          : 'bg-rose-500/20'
    return (
      <div
        className={cn(
          'absolute top-0.5 bottom-0.5 pointer-events-none rounded-sm transition-all duration-300',
          side === 'ce' ? 'right-0' : 'left-0',
          color
        )}
        style={{ width: `${Math.min(pct, 100)}%` }}
      />
    )
  }

  const renderValue = (key: ColumnKey) => {
    const metric = key.slice(3)
    switch (metric) {
      case 'oi': {
        const pct = leg?.oi ? (leg.oi / maxSideOi) * 100 : 0
        return (
          <div className="relative w-full">
            {renderCellBar(pct, side === 'ce' ? 'green' : 'red')}
            <span
              className={cn(
                numClass,
                'relative z-10 inline-block',
                isMaxOi &&
                  (side === 'ce'
                    ? 'bg-emerald-500/25 border border-emerald-500/50 text-emerald-300 font-semibold px-1.5 py-0.5 rounded'
                    : 'bg-rose-500/25 border border-rose-500/50 text-rose-300 font-semibold px-1.5 py-0.5 rounded')
              )}
            >
              {formatIndianCompact(leg?.oi)}
            </span>
          </div>
        )
      }
      case 'oi_change': {
        const val = leg?.oi_change ?? 0
        const absVal = Math.abs(val)
        const pct = maxSideOiChg > 0 && absVal > 0 ? (absVal / maxSideOiChg) * 100 : 0
        const isMaxChg = absVal > 0 && absVal >= maxSideOiChg * 0.999
        const tone: 'green' | 'red' = val >= 0 ? 'green' : 'red'
        return (
          <div className="relative w-full">
            {absVal > 0 && renderCellBar(pct, tone)}
            <div
              className={cn(
                'relative z-10 flex flex-col leading-tight',
                side === 'ce' ? 'items-end' : 'items-start'
              )}
            >
              <span
                className={cn(
                  numClass,
                  val > 0
                    ? 'text-emerald-400'
                    : val < 0
                      ? 'text-rose-400'
                      : 'text-muted-foreground/60',
                  isMaxChg &&
                    (val >= 0
                      ? 'bg-emerald-500/25 border border-emerald-500/50 text-emerald-300 font-semibold px-1.5 py-0.5 rounded'
                      : 'bg-rose-500/25 border border-rose-500/50 text-rose-300 font-semibold px-1.5 py-0.5 rounded')
                )}
              >
                {val > 0 ? `+${formatIndianCompact(val)}` : formatIndianCompact(val)}
              </span>
              {absVal > 0 && (
                <span className="font-mono tabular-nums text-[9px] text-muted-foreground">
                  {pct.toFixed(1)}%
                </span>
              )}
            </div>
          </div>
        )
      }
      case 'volume': {
        const pct = leg?.volume ? (leg.volume / maxSideVol) * 100 : 0
        return (
          <div className="relative w-full">
            {renderCellBar(pct, side === 'ce' ? 'green' : 'red')}
            <span className={cn(numClass, 'relative z-10')}>{formatIndianCompact(leg?.volume)}</span>
          </div>
        )
      }
      case 'bid_qty':
        return <span className={numClass}>{leg?.bid_qty ?? 0}</span>
      case 'bid':
        return <span className={cn(numClass, 'text-rose-400')}>{formatPrice(leg?.bid)}</span>
      case 'ltp':
        return (
          <div
            className={cn(
              'flex flex-col leading-tight',
              side === 'ce' ? 'items-end' : 'items-start'
            )}
          >
            <span className={cn(numClass, 'font-semibold', flashClass)}>
              {formatPrice(leg?.ltp)}
            </span>
            {pctChg !== null && (
              <span
                className={cn(
                  'font-mono tabular-nums text-[10px]',
                  pctChg >= 0 ? 'text-emerald-400' : 'text-rose-400'
                )}
              >
                {pctChg >= 0 ? '+' : ''}
                {pctChg.toFixed(2)}%
              </span>
            )}
          </div>
        )
      case 'ask':
        return <span className={cn(numClass, 'text-emerald-400')}>{formatPrice(leg?.ask)}</span>
      case 'ask_qty':
        return <span className={numClass}>{leg?.ask_qty ?? 0}</span>
      case 'spread':
        return <span className={cn(numClass, spreadClass)}>{formatPrice(spread)}</span>
      case 'iv':
        return (
          <span
            className={cn(numClass, 'font-semibold', greekMutedClass(leg?.implied_volatility))}
          >
            {formatGreek(leg?.implied_volatility, 2)}
          </span>
        )
      case 'delta':
        return (
          <span className={cn(numClass, greekMutedClass(leg?.delta))}>
            {formatGreek(leg?.delta, 4)}
          </span>
        )
      case 'gamma':
        return (
          <span className={cn(numClass, greekMutedClass(leg?.gamma))}>
            {formatGreek(leg?.gamma, 4)}
          </span>
        )
      case 'theta':
        return (
          <span className={cn(numClass, greekMutedClass(leg?.theta))}>
            {formatGreek(leg?.theta, 2)}
          </span>
        )
      case 'vega':
        return (
          <span className={cn(numClass, greekMutedClass(leg?.vega))}>
            {formatGreek(leg?.vega, 2)}
          </span>
        )
      case 'open':
        return <span className={numClass}>{formatPrice(leg?.open)}</span>
      case 'high':
        return <span className={numClass}>{formatPrice(leg?.high)}</span>
      case 'low':
        return <span className={numClass}>{formatPrice(leg?.low)}</span>
      case 'prev_close':
        return <span className={numClass}>{formatPrice(leg?.prev_close)}</span>
      case 'int_value':
        return <span className={numClass}>{formatGreek(intSpot, 2)}</span>
      case 'time_value':
        return <span className={numClass}>{formatGreek(timeSpot, 2)}</span>
      case 'int_value_fut':
        return <span className={numClass}>{formatGreek(intFut, 2)}</span>
      case 'time_value_fut':
        return <span className={numClass}>{formatGreek(timeFut, 2)}</span>
      case 'itm_prob': {
        const p = calculateItmProb(leg?.delta)
        return (
          <span className={cn(numClass, greekMutedClass(p))}>
            {p === null ? '-' : `${p.toFixed(2)}%`}
          </span>
        )
      }
      case 'pop': {
        const p = calculatePop(leg?.delta)
        return (
          <span className={cn(numClass, greekMutedClass(p))}>
            {p === null ? '-' : `${p.toFixed(2)}%`}
          </span>
        )
      }
      case 'breakeven': {
        const be = calculateBreakeven(side, strike.strike, leg?.ltp)
        return <span className={cn(numClass, greekMutedClass(be))}>{formatGreek(be, 2)}</span>
      }
      case 'analysis':
        return renderBuildup(buildup)
      case 'gex': {
        const pct = gex !== null ? (Math.abs(gex) / extremes.maxAbsGex) * 100 : 0
        const tone = side === 'pe' ? 'green' : gex !== null && gex >= 0 ? 'amber' : 'red'
        return (
          <div className="relative w-full">
            {renderCellBar(pct, tone)}
            <span className={cn(numClass, 'relative z-10', greekMutedClass(gex))}>
              {formatExposureCr(gex)}
            </span>
          </div>
        )
      }
      case 'dex': {
        const pct = dex !== null ? (Math.abs(dex) / extremes.maxAbsDex) * 100 : 0
        return (
          <div className="relative w-full">
            {renderCellBar(pct, side === 'ce' ? 'amber' : 'green')}
            <span className={cn(numClass, 'relative z-10', greekMutedClass(dex))}>
              {formatExposureCr(dex)}
            </span>
          </div>
        )
      }
      default:
        return null
    }
  }

  return (
    <div
      onMouseEnter={() => onHoverStrike(strike.strike)}
      onMouseLeave={() => onHoverStrike(null)}
      className={cn(
        'relative flex items-center h-11 border-b border-border/50 transition-colors',
        isATM
          ? 'bg-amber-500/15 border-y border-amber-400/40'
          : isITM
            ? side === 'ce'
              ? 'bg-emerald-500/[0.11]'
              : 'bg-rose-500/[0.11]'
            : 'bg-background/20',
        isHovered && 'bg-muted/40'
      )}
      data-strike={strike.strike}
      data-label={label}
    >
      <div
        className={cn(
          'absolute top-0 bottom-0 pointer-events-none z-0 transition-all duration-300',
          side === 'ce' ? 'left-0' : 'right-0',
          rowBarClass
        )}
        style={{ width: `${barPercent}%` }}
      />
      {leg && (
        <div
          className={cn(
            'absolute inset-0 z-20 pointer-events-none flex items-center',
            side === 'ce' ? 'justify-end' : 'justify-start'
          )}
        >
          <div
            className={cn(
              'sticky flex gap-0.5 transition-opacity pointer-events-auto',
              side === 'ce' ? 'right-1' : 'left-1',
              isHovered ? 'opacity-100' : 'opacity-0 pointer-events-none'
            )}
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onPlaceOrder({
                  symbol: leg.symbol,
                  exchange: optionExchange,
                  action: 'BUY',
                  lotSize: leg.lotsize ?? 1,
                  tickSize: leg.tick_size ?? 0.05,
                })
              }}
              className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-emerald-600 text-white hover:bg-emerald-500 shadow"
            >
              B
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onPlaceOrder({
                  symbol: leg.symbol,
                  exchange: optionExchange,
                  action: 'SELL',
                  lotSize: leg.lotsize ?? 1,
                  tickSize: leg.tick_size ?? 0.05,
                })
              }}
              className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-rose-600 text-white hover:bg-rose-500 shadow"
            >
              S
            </button>
          </div>
        </div>
      )}
      <div
        className={cn(
          'relative z-10 flex items-center w-full',
          side === 'ce' ? 'justify-end' : 'justify-start'
        )}
      >
        {visibleColumns.map((key) => (
          <div
            key={key}
            className={cn(
              COL_WIDTH_CLASS,
              side === 'ce' ? 'text-right' : 'text-left',
              key === 'ce_ltp' && 'pr-4',
              key === 'pe_ltp' && 'pl-4'
            )}
          >
            {renderValue(key)}
          </div>
        ))}
      </div>
    </div>
  )
})

export default function OptionChain() {
  const { apiKey } = useAuthStore()
  const {
    toolsFnoExchanges: fnoExchanges,
    defaultToolsFnoExchange: defaultFnoExchange,
    defaultUnderlyings,
  } = useSupportedExchanges()
  const {
    viewMode,
    visibleColumns,
    columnOrder,
    strikeCount,
    selectedUnderlying,
    barDataSource,
    barStyle,
    setViewMode,
    toggleColumn,
    reorderColumns,
    setStrikeCount,
    setSelectedUnderlying,
    setBarDataSource,
    setBarStyle,
    resetToDefaults,
  } = useOptionChainPreferences()

  const [selectedExchange, setSelectedExchange] = useState(defaultFnoExchange)
  const [underlyings, setUnderlyings] = useState<string[]>(
    defaultUnderlyings[defaultFnoExchange] || []
  )
  const [underlyingOpen, setUnderlyingOpen] = useState(false)
  const [selectedExpiry, setSelectedExpiry] = useState('')
  const [expiries, setExpiries] = useState<string[]>([])
  const [lotMultiplier, setLotMultiplier] = useState(1)
  const [syncScroll, setSyncScroll] = useState(true)
  const [hoveredStrike, setHoveredStrike] = useState<number | null>(null)
  const ceHeaderScrollRef = useRef<HTMLDivElement>(null)
  const peHeaderScrollRef = useRef<HTMLDivElement>(null)
  const ceScrollRef = useRef<HTMLDivElement>(null)
  const peScrollRef = useRef<HTMLDivElement>(null)
  const ceBottomScrollRef = useRef<HTMLDivElement>(null)
  const peBottomScrollRef = useRef<HTMLDivElement>(null)
  const scrollDriverRef = useRef<'ce' | 'pe' | null>(null)
  const scrollDriverTimerRef = useRef<number | null>(null)
  // Session baseline OI per symbol for live buildup classification (LB/SB/SC/LU)
  const baselineOiRef = useRef<Map<string, number>>(new Map())
  // Use ref for previous data to avoid causing re-renders and enable proper flash animation
  const previousDataRef = useRef<Map<number, OptionStrike>>(new Map())
  const [orderDialog, setOrderDialog] = useState<{
    open: boolean
    symbol: string
    exchange: string
    action: 'BUY' | 'SELL'
    quantity: number
    lotSize: number
    tickSize: number
  } | null>(null)

  // Re-sync exchange when broker capabilities load asynchronously
  useEffect(() => {
    setSelectedExchange((prev) =>
      prev && fnoExchanges.some((ex) => ex.value === prev) ? prev : defaultFnoExchange
    )
  }, [defaultFnoExchange, fnoExchanges])

  const optionExchange = selectedExchange
  // Send NFO/BFO directly — backend resolves correct exchange for index vs stock
  const exchange = selectedExchange

  const {
    data,
    isConnected,
    isStreaming,
    isPaused,
    error,
    lastUpdate,
    refetch,
    isLoading,
    streamingSymbols,
  } = useOptionChainLive(
    apiKey,
    selectedUnderlying,
    exchange,
    optionExchange,
    convertExpiryForAPI(selectedExpiry),
    strikeCount,
    { enabled: !!selectedExpiry, oiRefreshInterval: 30000, pauseWhenHidden: true }
  )

  // Fetch underlyings when exchange changes
  useEffect(() => {
    const defaults = defaultUnderlyings[selectedExchange] || []
    setUnderlyings(defaults)
    setSelectedUnderlying(defaults[0] || '')
    setExpiries([])
    setSelectedExpiry('')

    let cancelled = false
    const fetchUnderlyings = async () => {
      try {
        const response = await oiProfileApi.getUnderlyings(selectedExchange)
        if (cancelled) return
        if (response.status === 'success' && response.underlyings.length > 0) {
          setUnderlyings(response.underlyings)
          if (!response.underlyings.includes(defaults[0])) {
            setSelectedUnderlying(response.underlyings[0])
          }
        }
      } catch {
        // Keep defaults
      }
    }
    fetchUnderlyings()
    return () => {
      cancelled = true
    }
  }, [selectedExchange, defaultUnderlyings[selectedExchange], setSelectedUnderlying])

  // Fetch expiries when underlying changes
  useEffect(() => {
    if (!selectedUnderlying) return
    setExpiries([])
    setSelectedExpiry('')

    let cancelled = false
    const fetchExpiries = async () => {
      try {
        const response = await oiProfileApi.getExpiries(selectedExchange, selectedUnderlying)
        if (cancelled) return
        if (response.status === 'success' && response.expiries.length > 0) {
          setExpiries(response.expiries)
          setSelectedExpiry(response.expiries[0])
        } else {
          setExpiries([])
          setSelectedExpiry('')
        }
      } catch (error) {
        if (cancelled) return
        showToast.error(serverSentence(error, 'Failed to load expiry dates'))
      }
    }
    fetchExpiries()
    return () => {
      cancelled = true
    }
  }, [selectedUnderlying, selectedExchange])

  // Reset session baseline OI when underlying or expiry changes
  useEffect(() => {
    baselineOiRef.current.clear()
  }, [selectedUnderlying, selectedExpiry, selectedExchange])

  // Record initial OI per symbol for buildup analysis and update previous data ref for flash animation
  useEffect(() => {
    if (data?.chain) {
      data.chain.forEach((strike) => {
        if (strike.ce?.symbol && !baselineOiRef.current.has(strike.ce.symbol)) {
          baselineOiRef.current.set(strike.ce.symbol, strike.ce.oi ?? 0)
        }
        if (strike.pe?.symbol && !baselineOiRef.current.has(strike.pe.symbol)) {
          baselineOiRef.current.set(strike.pe.symbol, strike.pe.oi ?? 0)
        }
      })

      // Schedule the ref update for after render so the current render uses old previous data
      const timeoutId = setTimeout(() => {
        const newMap = new Map<number, OptionStrike>()
        data.chain.forEach((strike) => {
          newMap.set(strike.strike, strike)
        })
        previousDataRef.current = newMap
      }, 100) // Short delay to allow flash animation to show
      return () => clearTimeout(timeoutId)
    }
  }, [data?.chain])

  // Keyboard shortcut: G flips Price <-> Greeks. Ignored while the user is
  // typing, so it does not hijack the underlying search box.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'g' || e.ctrlKey || e.metaKey || e.altKey) return

      const target = e.target as HTMLElement | null
      if (target?.isContentEditable) return
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return

      e.preventDefault()
      setViewMode(viewMode === 'greeks' ? 'price' : 'greeks')
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [viewMode, setViewMode])

  const handleUnderlyingChange = (value: string) => {
    setSelectedUnderlying(value)
    setSelectedExpiry('')
    setExpiries([])
  }

  // Clear underlying / expiry / expiries in the SAME React event as the
  // exchange change, so the next render has expiry='' (which makes the
  // polling hook's enabled flag false) BEFORE useOptionChainPolling's
  // dependency-driven effect fires a fetch with the new exchange and the
  // previous exchange's underlying / expiry.
  const handleExchangeChange = (value: string) => {
    if (value === selectedExchange) return
    setSelectedExchange(value)
    setSelectedUnderlying('')
    setExpiries([])
    setSelectedExpiry('')
  }

  const handleRefresh = () => {
    refetch()
  }

  const handlePlaceOrder = useCallback(
    (params: PlaceOrderParams) => {
      const lots = Math.max(1, lotMultiplier)
      setOrderDialog({
        open: true,
        symbol: params.symbol,
        exchange: params.exchange,
        action: params.action,
        quantity: params.lotSize * lots,
        lotSize: params.lotSize,
        tickSize: params.tickSize,
      })
    },
    [lotMultiplier]
  )

  // Memoized callback for dialog close to prevent re-renders
  const handleOrderDialogClose = useCallback((open: boolean) => {
    if (!open) setOrderDialog(null)
  }, [])

  const pcr = useMemo(() => (data?.chain ? calculatePCR(data.chain) : 0), [data?.chain])
  const maxPain = useMemo(() => (data?.chain ? calculateMaxPain(data.chain) : null), [data?.chain])
  const dteDays = useMemo(() => calculateDteDays(data?.expiry_ts), [data?.expiry_ts])
  const totals = useMemo(
    () =>
      data?.chain
        ? calculateTotals(data.chain)
        : { ceVolume: 0, peVolume: 0, ceOi: 0, peOi: 0, ceOiChange: 0, peOiChange: 0 },
    [data?.chain]
  )
  const maxBarValue = useMemo(
    () => (data?.chain ? getMaxValue(data.chain, barDataSource) : 1),
    [data?.chain, barDataSource]
  )
  const extremes = useMemo(
    () =>
      data?.chain
        ? getChainExtremes(data.chain, data.underlying_ltp || 0)
        : {
            maxCeOi: 1,
            maxPeOi: 1,
            maxCeOiChg: 1,
            maxPeOiChg: 1,
            maxCeVol: 1,
            maxPeVol: 1,
            maxAbsGex: 1,
            maxAbsDex: 1,
          },
    [data?.chain, data?.underlying_ltp]
  )

  const atmIv = useMemo(() => {
    if (!data?.chain || !data.atm_strike) return null
    const atmRow = data.chain.find((r) => r.strike === data.atm_strike)
    const ceIv = atmRow?.ce?.implied_volatility
    const peIv = atmRow?.pe?.implied_volatility
    if (ceIv !== undefined && peIv !== undefined) return (ceIv + peIv) / 2
    return ceIv ?? peIv ?? null
  }, [data?.chain, data?.atm_strike])

  const spotChange = useMemo(() => {
    if (!data) return null
    const diff = data.underlying_ltp - data.underlying_prev_close
    const pct = calculatePctChange(data.underlying_ltp, data.underlying_prev_close)
    return { diff, pct }
  }, [data])

  const showBidAsk = useMemo(
    () =>
      visibleColumns.includes('ce_bid') ||
      visibleColumns.includes('ce_ask') ||
      visibleColumns.includes('pe_bid') ||
      visibleColumns.includes('pe_ask'),
    [visibleColumns]
  )

  const handleToggleBidAsk = useCallback(() => {
    const keys: ColumnKey[] = ['ce_bid', 'pe_bid', 'ce_ask', 'pe_ask']
    const anyVisible = keys.some((k) => visibleColumns.includes(k))
    if (anyVisible) {
      if (visibleColumns.includes('ce_bid') || visibleColumns.includes('pe_bid')) {
        toggleColumn(['ce_bid', 'pe_bid'])
      }
      if (visibleColumns.includes('ce_ask') || visibleColumns.includes('pe_ask')) {
        toggleColumn(['ce_ask', 'pe_ask'])
      }
    } else {
      toggleColumn(['ce_bid', 'pe_bid'])
      toggleColumn(['ce_ask', 'pe_ask'])
    }
  }, [visibleColumns, toggleColumn])

  const currentExpiryIdx = expiries.indexOf(selectedExpiry)
  const handlePrevExpiry = () => {
    if (currentExpiryIdx > 0) setSelectedExpiry(expiries[currentExpiryIdx - 1])
  }
  const handleNextExpiry = () => {
    if (currentExpiryIdx >= 0 && currentExpiryIdx < expiries.length - 1) {
      setSelectedExpiry(expiries[currentExpiryIdx + 1])
    }
  }

  const quickUnderlyings = useMemo(() => underlyings.slice(0, 5), [underlyings])

  // Get ordered visible columns for each side
  const visibleCeColumns = useMemo(() => {
    return columnOrder.filter((key) => {
      const col = COLUMN_DEFINITIONS.find((c) => c.key === key)
      return col?.side === 'ce' && visibleColumns.includes(key)
    })
  }, [columnOrder, visibleColumns])

  const visiblePeColumns = useMemo(() => {
    return columnOrder.filter((key) => {
      const col = COLUMN_DEFINITIONS.find((c) => c.key === key)
      return col?.side === 'pe' && visibleColumns.includes(key)
    })
  }, [columnOrder, visibleColumns])

  // Align horizontal scrollbars to the pinned center Strike column on load / mode change
  useEffect(() => {
    const ceEl = ceScrollRef.current
    const peEl = peScrollRef.current
    if (ceEl) {
      const target = Math.max(0, ceEl.scrollWidth - ceEl.clientWidth)
      ceEl.scrollLeft = target
      if (ceHeaderScrollRef.current) ceHeaderScrollRef.current.scrollLeft = target
      if (ceBottomScrollRef.current) ceBottomScrollRef.current.scrollLeft = target
    }
    if (peEl) {
      peEl.scrollLeft = 0
      if (peHeaderScrollRef.current) peHeaderScrollRef.current.scrollLeft = 0
      if (peBottomScrollRef.current) peBottomScrollRef.current.scrollLeft = 0
    }
  }, [viewMode, visibleCeColumns.length, visiblePeColumns.length, !!data])

  const markScrollDriver = useCallback((side: 'ce' | 'pe') => {
    scrollDriverRef.current = side
    if (scrollDriverTimerRef.current !== null) {
      window.clearTimeout(scrollDriverTimerRef.current)
    }
    scrollDriverTimerRef.current = window.setTimeout(() => {
      scrollDriverRef.current = null
      scrollDriverTimerRef.current = null
    }, 150)
  }, [])

  const handleCeBottomScroll = useCallback(() => {
    const bot = ceBottomScrollRef.current
    if (!bot) return
    const sl = bot.scrollLeft
    if (ceScrollRef.current) ceScrollRef.current.scrollLeft = sl
    if (ceHeaderScrollRef.current) ceHeaderScrollRef.current.scrollLeft = sl

    if (!syncScroll || scrollDriverRef.current === 'pe') return
    markScrollDriver('ce')

    const peBot = peBottomScrollRef.current
    const peEl = peScrollRef.current
    const peRef = peEl ?? peBot
    if (!peRef) return
    const maxCe = Math.max(0, bot.scrollWidth - bot.clientWidth)
    const maxPe = Math.max(0, peRef.scrollWidth - peRef.clientWidth)
    const targetPe = Math.min(maxPe, Math.max(0, maxCe - sl))
    if (peBot && Math.abs(peBot.scrollLeft - targetPe) >= 1.5) {
      peBot.scrollLeft = targetPe
    }
    if (peEl) peEl.scrollLeft = targetPe
    if (peHeaderScrollRef.current) peHeaderScrollRef.current.scrollLeft = targetPe
  }, [syncScroll, markScrollDriver])

  const handlePeBottomScroll = useCallback(() => {
    const bot = peBottomScrollRef.current
    if (!bot) return
    const sl = bot.scrollLeft
    if (peScrollRef.current) peScrollRef.current.scrollLeft = sl
    if (peHeaderScrollRef.current) peHeaderScrollRef.current.scrollLeft = sl

    if (!syncScroll || scrollDriverRef.current === 'ce') return
    markScrollDriver('pe')

    const ceBot = ceBottomScrollRef.current
    const ceEl = ceScrollRef.current
    const ceRef = ceEl ?? ceBot
    if (!ceRef) return
    const maxCe = Math.max(0, ceRef.scrollWidth - ceRef.clientWidth)
    const targetCe = Math.max(0, maxCe - sl)
    if (ceBot && Math.abs(ceBot.scrollLeft - targetCe) >= 1.5) {
      ceBot.scrollLeft = targetCe
    }
    if (ceEl) ceEl.scrollLeft = targetCe
    if (ceHeaderScrollRef.current) ceHeaderScrollRef.current.scrollLeft = targetCe
  }, [syncScroll, markScrollDriver])

  if (error) {
    return (
      <div className="flex items-center justify-center py-16">
        <Card className="max-w-md">
          <CardContent className="p-6">
            <div className="text-center text-red-500">
              <h2 className="text-xl font-bold mb-2">Error Loading Option Chain</h2>
              <p>{error}</p>
              <Button onClick={handleRefresh} className="mt-4">
                <RefreshCw className="h-4 w-4 mr-2" />
                Retry
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="py-2 space-y-1.5">
      {/* Row 1: Compact Pro Terminal Header Strip */}
      <div className="flex flex-col xl:flex-row justify-between items-start xl:items-center gap-2 bg-card/60 border border-border/60 rounded-lg px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <TrendingUp className="h-4 w-4 text-primary" />
            <h1 className="text-sm font-bold tracking-tight">Option Chain</h1>
          </div>

          <Select value={selectedExchange} onValueChange={handleExchangeChange}>
            <SelectTrigger className="w-20 h-8 text-xs">
              <SelectValue placeholder="Exch" />
            </SelectTrigger>
            <SelectContent>
              {fnoExchanges.map((ex) => (
                <SelectItem key={ex.value} value={ex.value}>
                  {ex.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Popover open={underlyingOpen} onOpenChange={setUnderlyingOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                role="combobox"
                aria-expanded={underlyingOpen}
                className="w-32 h-8 text-xs justify-between font-semibold"
              >
                {selectedUnderlying || 'Underlying'}
                <ChevronsUpDown className="ml-1 h-3.5 w-3.5 shrink-0 opacity-50" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-48 p-0" align="start">
              <Command>
                <CommandInput placeholder="Search underlying..." />
                <CommandList>
                  <CommandEmpty>No underlying found</CommandEmpty>
                  <CommandGroup>
                    {underlyings.map((u) => (
                      <CommandItem
                        key={u}
                        value={u}
                        onSelect={() => {
                          handleUnderlyingChange(u)
                          setUnderlyingOpen(false)
                        }}
                      >
                        <Check
                          className={`mr-2 h-4 w-4 ${selectedUnderlying === u ? 'opacity-100' : 'opacity-0'}`}
                        />
                        {u}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>

          {data && (
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <div className="flex items-baseline gap-1.5 bg-muted/40 border border-border/60 rounded px-2.5 py-1">
                <span className="text-muted-foreground font-medium">Spot</span>
                <span className="font-mono font-bold text-sm text-foreground">
                  {formatPrice(data.underlying_ltp)}
                </span>
                {spotChange && (
                  <span
                    className={cn(
                      'font-mono text-[11px]',
                      spotChange.diff >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    )}
                  >
                    {spotChange.diff >= 0 ? '+' : ''}
                    {spotChange.diff.toFixed(2)}
                    {spotChange.pct !== null
                      ? ` (${spotChange.pct >= 0 ? '+' : ''}${spotChange.pct.toFixed(2)}%)`
                      : ''}
                  </span>
                )}
              </div>

              {data.forward_price && data.forward_price > 0 && (
                <div className="flex items-baseline gap-1.5 bg-muted/40 border border-border/60 rounded px-2 py-1">
                  <span className="text-muted-foreground">Fut</span>
                  <span className="font-mono font-semibold text-foreground">
                    {formatPrice(data.forward_price)}
                  </span>
                </div>
              )}

              <div className="flex items-center gap-2.5 text-xs">
                <div className="flex items-center gap-1">
                  <span className="text-muted-foreground">PCR</span>
                  <span
                    className={cn(
                      'font-mono font-bold',
                      pcr >= 1 ? 'text-emerald-400' : 'text-amber-400'
                    )}
                  >
                    {pcr.toFixed(2)}
                  </span>
                </div>
                {maxPain !== null && (
                  <div className="flex items-center gap-1">
                    <span className="text-muted-foreground">Max Pain</span>
                    <span className="font-mono font-bold text-foreground">{maxPain}</span>
                  </div>
                )}
                {atmIv !== null && (
                  <div className="flex items-center gap-1">
                    <span className="text-muted-foreground">ATM IV</span>
                    <span className="font-mono font-bold text-sky-400">{atmIv.toFixed(2)}%</span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 bg-muted/30 border border-border/60 rounded-md px-2 h-8">
            <span className="text-[11px] text-muted-foreground">Qty</span>
            <Input
              type="number"
              min={1}
              max={999}
              value={lotMultiplier}
              onChange={(e) => setLotMultiplier(Math.max(1, Number(e.target.value) || 1))}
              className="w-12 h-6 px-1 text-center font-mono text-xs border-0 bg-transparent focus-visible:ring-0"
              aria-label="Lot multiplier"
            />
          </div>
          <Button
            type="button"
            variant={syncScroll ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => setSyncScroll((v) => !v)}
            className="h-8 px-2.5 text-xs"
            title="Toggle synchronized CALLS & PUTS horizontal scrolling"
          >
            Sync Scroll
          </Button>
          <Button
            type="button"
            variant={showBidAsk ? 'secondary' : 'outline'}
            size="sm"
            onClick={handleToggleBidAsk}
            className="h-8 px-2.5 text-xs"
            title="Toggle Bid/Ask columns"
          >
            Bid/Ask
          </Button>
          <BarSettingsDropdown
            barDataSource={barDataSource}
            barStyle={barStyle}
            onBarDataSourceChange={setBarDataSource}
            onBarStyleChange={setBarStyle}
          />
          <ColumnConfigDropdown
            visibleColumns={visibleColumns}
            onToggleColumn={toggleColumn}
            onResetToDefaults={resetToDefaults}
          />
          <ColumnReorderPanel
            columnOrder={columnOrder}
            visibleColumns={visibleColumns}
            onReorderColumns={reorderColumns}
          />
          <Button
            size="sm"
            onClick={handleRefresh}
            disabled={!selectedExpiry || isLoading}
            className="h-8"
          >
            <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${isLoading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Row 2: Expiry Navigation, Quick Underlying Pills & View Mode Tabs */}
      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-2 px-1">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-8 w-7"
              onClick={handlePrevExpiry}
              disabled={currentExpiryIdx <= 0}
              aria-label="Previous expiry"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </Button>
            <Select
              value={selectedExpiry}
              onValueChange={setSelectedExpiry}
              disabled={expiries.length === 0}
            >
              <SelectTrigger className="w-32 h-8 text-xs font-medium">
                <SelectValue placeholder="Expiry" />
              </SelectTrigger>
              <SelectContent>
                {expiries.map((exp) => (
                  <SelectItem key={exp} value={exp}>
                    {exp}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-8 w-7"
              onClick={handleNextExpiry}
              disabled={currentExpiryIdx < 0 || currentExpiryIdx >= expiries.length - 1}
              aria-label="Next expiry"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          {dteDays !== null && (
            <Badge variant="secondary" className="font-mono text-[11px] h-7 px-2">
              {dteDays}D
            </Badge>
          )}

          <Select value={String(strikeCount)} onValueChange={(v) => setStrikeCount(Number(v))}>
            <SelectTrigger className="w-28 h-8 text-xs">
              <SelectValue placeholder="Strikes" />
            </SelectTrigger>
            <SelectContent>
              {STRIKE_COUNTS.map((sc) => (
                <SelectItem key={sc.value} value={String(sc.value)}>
                  {sc.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="hidden sm:flex items-center gap-1 ml-1">
            {quickUnderlyings.map((u) => (
              <Button
                key={u}
                type="button"
                variant={selectedUnderlying === u ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => handleUnderlyingChange(u)}
                className={cn(
                  'h-7 px-2.5 text-xs font-medium',
                  selectedUnderlying === u && 'border border-primary/40 text-primary'
                )}
              >
                {u}
              </Button>
            ))}
          </div>
        </div>

        <ViewModeToggle viewMode={viewMode} onViewModeChange={setViewMode} />
      </div>

      {data && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 bg-card/60 border border-border/60 rounded-md px-3 py-1.5 text-xs">
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">CE OI</span>
                <span className="font-mono font-bold text-emerald-400">
                  {formatIndianCompact(totals.ceOi)}
                </span>
                {totals.ceOiChange !== 0 && (
                  <span
                    className={cn(
                      'font-mono text-[11px]',
                      totals.ceOiChange > 0 ? 'text-emerald-400' : 'text-rose-400'
                    )}
                  >
                    ({totals.ceOiChange > 0 ? '+' : ''}
                    {formatIndianCompact(totals.ceOiChange)})
                  </span>
                )}
                <span className="text-muted-foreground/60">|</span>
                <span className="text-muted-foreground">Vol</span>
                <span className="font-mono font-medium">
                  {formatIndianCompact(totals.ceVolume)}
                </span>
              </div>
              <div className="hidden md:flex items-center gap-2">
                <div className="w-24 h-1.5 bg-rose-500/35 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-emerald-500 transition-all duration-500"
                    style={{
                      width:
                        totals.ceOi + totals.peOi > 0
                          ? `${(totals.ceOi / (totals.ceOi + totals.peOi)) * 100}%`
                          : '50%',
                    }}
                  />
                </div>
                <span className="font-mono text-[11px] text-muted-foreground">
                  PCR {pcr.toFixed(2)}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">PE OI</span>
                <span className="font-mono font-bold text-rose-400">
                  {formatIndianCompact(totals.peOi)}
                </span>
                {totals.peOiChange !== 0 && (
                  <span
                    className={cn(
                      'font-mono text-[11px]',
                      totals.peOiChange > 0 ? 'text-emerald-400' : 'text-rose-400'
                    )}
                  >
                    ({totals.peOiChange > 0 ? '+' : ''}
                    {formatIndianCompact(totals.peOiChange)})
                  </span>
                )}
                <span className="text-muted-foreground/60">|</span>
                <span className="text-muted-foreground">Vol</span>
                <span className="font-mono font-medium">
                  {formatIndianCompact(totals.peVolume)}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1">
                <span className="text-muted-foreground">ATM</span>
                <span className="font-mono font-bold">{data.atm_strike}</span>
              </div>
              <div className="flex items-center gap-1">
                <span className="text-muted-foreground">Max Pain</span>
                <span className="font-mono font-bold text-amber-400">{maxPain ?? '-'}</span>
              </div>
            </div>
          </div>

          <Card className="overflow-hidden border-border/70">
            <CardContent className="p-0">
              {/* Fixed Sticky Header (stays pinned while rows scroll vertically) */}
              <div className="flex w-full items-stretch border-b border-border/70 bg-card">
                {visibleCeColumns.length > 0 && (
                  <div className="flex-1 min-w-0 flex flex-col">
                    <div className="h-7 flex items-center justify-center bg-muted/30 text-emerald-400 font-bold text-xs tracking-wider border-b border-border/40">
                      CALLS
                    </div>
                    <div ref={ceHeaderScrollRef} className="overflow-x-hidden">
                      <div className="min-w-max h-9 flex items-center justify-end bg-muted/50">
                        {visibleCeColumns.map((key) => {
                          const colDef = COLUMN_DEFINITIONS.find((c) => c.key === key)
                          return (
                            <div
                              key={key}
                              className={cn(
                                COL_WIDTH_CLASS,
                                'text-[11px] font-medium text-muted-foreground text-right truncate',
                                key === 'ce_ltp' && 'pr-4'
                              )}
                            >
                              {colDef?.label}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )}

                <div className="w-24 shrink-0 border-x border-border/70 bg-card flex flex-col">
                  <div className="h-7 flex items-center justify-center bg-muted/30 text-[11px] text-muted-foreground font-medium border-b border-border/40">
                    {lotMultiplier > 1 ? `Qty: ${lotMultiplier}L` : 'Qty: 1L'}
                  </div>
                  <div className="h-9 flex flex-col items-center justify-center bg-muted/40 leading-tight">
                    <span className="text-[11px] font-medium">Strike</span>
                    <span className="text-[10px] text-muted-foreground">
                      {viewMode === 'greeks' ? '(IV)' : '(Straddle)'}
                    </span>
                  </div>
                </div>

                {visiblePeColumns.length > 0 && (
                  <div className="flex-1 min-w-0 flex flex-col">
                    <div className="h-7 flex items-center justify-center bg-muted/30 text-rose-400 font-bold text-xs tracking-wider border-b border-border/40">
                      PUTS
                    </div>
                    <div ref={peHeaderScrollRef} className="overflow-x-hidden">
                      <div className="min-w-max h-9 flex items-center justify-start bg-muted/50">
                        {visiblePeColumns.map((key) => {
                          const colDef = COLUMN_DEFINITIONS.find((c) => c.key === key)
                          return (
                            <div
                              key={key}
                              className={cn(
                                COL_WIDTH_CLASS,
                                'text-[11px] font-medium text-muted-foreground text-left truncate',
                                key === 'pe_ltp' && 'pl-4'
                              )}
                            >
                              {colDef?.label}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Vertically Scrollable Body */}
              <div className="max-h-[calc(100vh-250px)] min-h-[340px] overflow-y-auto">
                <div className="flex w-full items-stretch">
                  {/* Left Pane: Calls */}
                  {visibleCeColumns.length > 0 && (
                    <div
                      ref={ceScrollRef}
                      className="flex-1 min-w-0 overflow-x-hidden"
                    >
                      <div className="min-w-max">
                        {data.chain.map((strike, idx) => {
                          const nextStrike = data.chain[idx + 1]
                          const spot = data.underlying_ltp || 0
                          const showSpotDividerHere =
                            spot > 0 &&
                            nextStrike &&
                            strike.strike <= spot &&
                            nextStrike.strike > spot

                          return (
                            <React.Fragment key={strike.strike}>
                              <OptionChainSideRow
                                side="ce"
                                strike={strike}
                                previousStrike={previousDataRef.current.get(strike.strike)}
                                baselineOiMap={baselineOiRef.current}
                                extremes={extremes}
                                maxBarValue={maxBarValue}
                                spotPrice={spot}
                                forwardPrice={data.forward_price ?? spot}
                                visibleColumns={visibleCeColumns}
                                barDataSource={barDataSource}
                                barStyle={barStyle}
                                optionExchange={optionExchange}
                                hoveredStrike={hoveredStrike}
                                onHoverStrike={setHoveredStrike}
                                onPlaceOrder={handlePlaceOrder}
                              />
                              {showSpotDividerHere && (
                                <div className="h-4 flex items-center w-full">
                                  <div className="w-full h-[2px] bg-gradient-to-r from-amber-500/20 to-amber-400" />
                                </div>
                              )}
                            </React.Fragment>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {/* Center Pane: Pinned Strike Column */}
                  <div className="w-24 shrink-0 border-x border-border/70 bg-card z-10">
                    {data.chain.map((strike, idx) => {
                      const nextStrike = data.chain[idx + 1]
                      const spot = data.underlying_ltp || 0
                      const showSpotDividerHere =
                        spot > 0 &&
                        nextStrike &&
                        strike.strike <= spot &&
                        nextStrike.strike > spot

                      const label = strike.ce?.label ?? strike.pe?.label ?? ''
                      const isATM = label === 'ATM'
                      const straddleLtp =
                        strike.ce?.ltp !== undefined && strike.pe?.ltp !== undefined
                          ? strike.ce.ltp + strike.pe.ltp
                          : null
                      const avgIv =
                        strike.ce?.implied_volatility !== undefined &&
                        strike.pe?.implied_volatility !== undefined
                          ? (strike.ce.implied_volatility + strike.pe.implied_volatility) / 2
                          : (strike.ce?.implied_volatility ?? strike.pe?.implied_volatility)

                      return (
                        <React.Fragment key={strike.strike}>
                          <div
                            onMouseEnter={() => setHoveredStrike(strike.strike)}
                            onMouseLeave={() => setHoveredStrike(null)}
                            className={cn(
                              'h-11 flex flex-col items-center justify-center border-b border-border/50 px-1 transition-colors',
                              isATM
                                ? 'bg-amber-500/20 border-y border-amber-400/50'
                                : 'bg-muted/30',
                              hoveredStrike === strike.strike && 'bg-muted/50'
                            )}
                          >
                            <div className="flex items-center gap-1">
                              <span
                                className={cn(
                                  'font-mono font-bold text-sm leading-tight',
                                  isATM && 'text-amber-300'
                                )}
                              >
                                {strike.strike}
                              </span>
                              {isATM && (
                                <span className="px-1 py-0 rounded bg-amber-500/30 text-amber-200 text-[9px] font-bold leading-tight">
                                  ATM
                                </span>
                              )}
                            </div>
                            <div className="font-mono text-[10px] text-muted-foreground leading-tight">
                              {viewMode === 'greeks'
                                ? avgIv !== undefined && Number.isFinite(avgIv)
                                  ? avgIv.toFixed(2)
                                  : '-'
                                : straddleLtp !== null
                                  ? straddleLtp.toFixed(2)
                                  : '-'}
                            </div>
                          </div>
                          {showSpotDividerHere && (
                            <div className="h-4 flex items-center justify-center relative">
                              <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-[2px] bg-amber-400" />
                              <span className="relative z-10 px-2 py-0.5 rounded-full bg-background border border-amber-400/80 text-amber-300 font-mono font-bold text-[10px] shadow-sm leading-none">
                                {formatPrice(spot)}
                              </span>
                            </div>
                          )}
                        </React.Fragment>
                      )
                    })}
                  </div>

                  {/* Right Pane: Puts */}
                  {visiblePeColumns.length > 0 && (
                    <div
                      ref={peScrollRef}
                      className="flex-1 min-w-0 overflow-x-hidden"
                    >
                      <div className="min-w-max">
                        {data.chain.map((strike, idx) => {
                          const nextStrike = data.chain[idx + 1]
                          const spot = data.underlying_ltp || 0
                          const showSpotDividerHere =
                            spot > 0 &&
                            nextStrike &&
                            strike.strike <= spot &&
                            nextStrike.strike > spot

                          return (
                            <React.Fragment key={strike.strike}>
                              <OptionChainSideRow
                                side="pe"
                                strike={strike}
                                previousStrike={previousDataRef.current.get(strike.strike)}
                                baselineOiMap={baselineOiRef.current}
                                extremes={extremes}
                                maxBarValue={maxBarValue}
                                spotPrice={spot}
                                forwardPrice={data.forward_price ?? spot}
                                visibleColumns={visiblePeColumns}
                                barDataSource={barDataSource}
                                barStyle={barStyle}
                                optionExchange={optionExchange}
                                hoveredStrike={hoveredStrike}
                                onHoverStrike={setHoveredStrike}
                                onPlaceOrder={handlePlaceOrder}
                              />
                              {showSpotDividerHere && (
                                <div className="h-4 flex items-center w-full">
                                  <div className="w-full h-[2px] bg-gradient-to-l from-amber-500/20 to-amber-400" />
                                </div>
                              )}
                            </React.Fragment>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Always-visible synchronized bottom horizontal scrollbars */}
              <div className="flex w-full items-stretch border-t border-border bg-muted/40 py-0.5">
                {visibleCeColumns.length > 0 && (
                  <div
                    ref={ceBottomScrollRef}
                    onPointerDown={() => markScrollDriver('ce')}
                    onWheel={() => markScrollDriver('ce')}
                    onScroll={handleCeBottomScroll}
                    className="flex-1 min-w-0 overflow-x-scroll"
                  >
                    <div style={{ width: visibleCeColumns.length * 98, height: 1 }} />
                  </div>
                )}
                <div className="w-24 shrink-0 border-x border-border/70 bg-card" />
                {visiblePeColumns.length > 0 && (
                  <div
                    ref={peBottomScrollRef}
                    onPointerDown={() => markScrollDriver('pe')}
                    onWheel={() => markScrollDriver('pe')}
                    onScroll={handlePeBottomScroll}
                    className="flex-1 min-w-0 overflow-x-scroll"
                  >
                    <div style={{ width: visiblePeColumns.length * 98, height: 1 }} />
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          <div className="flex justify-between items-center text-sm text-muted-foreground">
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-2">
                {isStreaming ? (
                  <Wifi className="h-4 w-4 text-green-500" />
                ) : (
                  <WifiOff className="h-4 w-4 text-muted-foreground" />
                )}
                <Badge
                  variant={isStreaming ? 'default' : isConnected ? 'secondary' : 'destructive'}
                >
                  {isPaused
                    ? 'Paused'
                    : isStreaming
                      ? `Streaming ${streamingSymbols} symbols`
                      : isConnected
                        ? 'Polling'
                        : 'Disconnected'}
                </Badge>
              </div>
              <div className="text-xs">
                Bar: {barDataSource === 'oi' ? 'OI' : 'Volume'} ({barStyle})
              </div>
            </div>
            <div>Last Update: {lastUpdate ? lastUpdate.toLocaleTimeString() : '-'}</div>
          </div>
        </>
      )}

      {!data && !error && (
        <div className="flex items-center justify-center py-16">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
        </div>
      )}

      {/* Place Order Dialog */}
      <PlaceOrderDialog
        open={orderDialog?.open ?? false}
        onOpenChange={handleOrderDialogClose}
        symbol={orderDialog?.symbol}
        exchange={orderDialog?.exchange}
        action={orderDialog?.action}
        quantity={orderDialog?.quantity}
        lotSize={orderDialog?.lotSize}
        tickSize={orderDialog?.tickSize}
        strategy="OptionChain"
      />
    </div>
  )
}
