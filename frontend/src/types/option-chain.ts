export interface OptionChainResponse {
  status: 'success' | 'error'
  underlying: string
  /** Exact market-data reference resolved by the backend for the underlying quote. */
  underlying_symbol: string
  underlying_exchange: string
  underlying_ltp: number
  underlying_prev_close: number
  expiry_date: string
  /** Expiry instant as epoch seconds, carrying the exchange's cut-off time */
  expiry_ts?: number | null
  /** Server time as epoch seconds, used to correct for client clock skew */
  server_ts?: number
  atm_strike: number
  /** Forward price used for Greeks, present when the server computed them */
  forward_price?: number | null
  greeks_included?: boolean
  chain: OptionStrike[]
  message?: string
}

/** Immutable derivative request identity attached when an option-chain poll starts. */
export interface OptionChainDataIdentity {
  exchange: string
  underlying: string
  expiry: string
}

export interface OptionStrike {
  strike: number
  ce: OptionData | null
  pe: OptionData | null
}

export interface OptionData {
  symbol: string
  label: string
  ltp: number
  bid: number
  ask: number
  bid_qty: number
  ask_qty: number
  open: number
  high: number
  low: number
  prev_close: number
  volume: number
  oi: number
  oi_change?: number
  lotsize: number
  tick_size: number
  /**
   * Greeks. Undefined when not computable for this leg (no quote, expired
   * chain), which the UI renders as a dash rather than a zero. Recomputed
   * client-side on every tick; also returned by the API when with_greeks is set.
   */
  implied_volatility?: number
  delta?: number
  gamma?: number
  theta?: number
  vega?: number
}

export interface OptionChainParams {
  underlying: string
  exchange: string
  expiry_date: string
  strike_count?: number
}

export interface MarketMetrics {
  total_ce_oi: number
  total_pe_oi: number
  total_ce_volume: number
  total_pe_volume: number
  pcr: number
}

export interface OptionChainState {
  data: OptionChainResponse | null
  isLoading: boolean
  isConnected: boolean
  error: string | null
  lastUpdate: Date | null
}

// Column configuration types
export type ColumnKey =
  | 'ce_oi'
  | 'ce_oi_change'
  | 'ce_volume'
  | 'ce_bid_qty'
  | 'ce_bid'
  | 'ce_ltp'
  | 'ce_ask'
  | 'ce_ask_qty'
  | 'ce_spread'
  | 'ce_iv'
  | 'ce_delta'
  | 'ce_gamma'
  | 'ce_theta'
  | 'ce_vega'
  | 'ce_open'
  | 'ce_high'
  | 'ce_low'
  | 'ce_prev_close'
  | 'ce_int_value'
  | 'ce_time_value'
  | 'ce_int_value_fut'
  | 'ce_time_value_fut'
  | 'ce_itm_prob'
  | 'ce_pop'
  | 'ce_breakeven'
  | 'ce_analysis'
  | 'ce_dex'
  | 'ce_gex'
  | 'strike'
  | 'pe_spread'
  | 'pe_ask_qty'
  | 'pe_ask'
  | 'pe_ltp'
  | 'pe_bid'
  | 'pe_bid_qty'
  | 'pe_volume'
  | 'pe_oi_change'
  | 'pe_oi'
  | 'pe_iv'
  | 'pe_delta'
  | 'pe_gamma'
  | 'pe_theta'
  | 'pe_vega'
  | 'pe_open'
  | 'pe_high'
  | 'pe_low'
  | 'pe_prev_close'
  | 'pe_int_value'
  | 'pe_time_value'
  | 'pe_int_value_fut'
  | 'pe_time_value_fut'
  | 'pe_itm_prob'
  | 'pe_pop'
  | 'pe_breakeven'
  | 'pe_analysis'
  | 'pe_dex'
  | 'pe_gex'

export type ColumnSide = 'ce' | 'pe' | 'center'

/**
 * Which preset of columns the chain is showing. All modes draw from the same
 * column pool and each keeps its own visibility and ordering.
 */
export type ViewMode = 'price' | 'greeks' | 'straddle' | 'dex_gex' | 'custom'

export const VIEW_MODES: { value: ViewMode; label: string }[] = [
  { value: 'price', label: 'Price' },
  { value: 'greeks', label: 'Greeks' },
  { value: 'straddle', label: 'Straddle' },
  { value: 'dex_gex', label: 'DEX/GEX' },
  { value: 'custom', label: 'Custom' },
]

export interface ColumnDefinition {
  key: ColumnKey
  label: string
  side: ColumnSide
  width: string
  align: 'left' | 'center' | 'right'
  defaultVisible: boolean
  formatter?: 'number' | 'price' | 'spread' | 'none' | 'iv' | 'greek' | 'gamma' | 'percent'
  /** Marks the 5 core Black-76 Greek columns, so the config UI can group them separately */
  isGreek?: boolean
  /** Marks extended analytics/OHLC/exposure columns */
  group?: 'price' | 'ohlc' | 'greek' | 'analytics' | 'exposure'
}

export const COLUMN_DEFINITIONS: ColumnDefinition[] = [
  // CE columns (left side) - ordered left to right
  {
    key: 'ce_oi',
    label: 'OI',
    side: 'ce',
    width: 'w-20',
    align: 'right',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'ce_oi_change',
    label: 'Chg OI',
    side: 'ce',
    width: 'w-20',
    align: 'right',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'ce_volume',
    label: 'Volume',
    side: 'ce',
    width: 'w-20',
    align: 'right',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'ce_bid_qty',
    label: 'Bid Qty',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'ce_bid',
    label: 'Bid',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: true,
    formatter: 'price',
  },
  {
    key: 'ce_ltp',
    label: 'LTP',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: true,
    formatter: 'price',
  },
  {
    key: 'ce_ask',
    label: 'Ask',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: true,
    formatter: 'price',
  },
  {
    key: 'ce_ask_qty',
    label: 'Ask Qty',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'ce_spread',
    label: 'Spread',
    side: 'ce',
    width: 'w-14',
    align: 'right',
    defaultVisible: true,
    formatter: 'spread',
  },
  // CE Greeks - ordered outermost (IV) to innermost (Delta), so Delta and LTP
  // sit next to the strike where the eye lands
  {
    key: 'ce_iv',
    label: 'IV',
    side: 'ce',
    width: 'w-14',
    align: 'right',
    defaultVisible: false,
    formatter: 'iv',
    isGreek: true,
  },
  {
    key: 'ce_vega',
    label: 'Vega',
    side: 'ce',
    width: 'w-14',
    align: 'right',
    defaultVisible: false,
    formatter: 'greek',
    isGreek: true,
  },
  {
    key: 'ce_theta',
    label: 'Theta',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: false,
    formatter: 'greek',
    isGreek: true,
  },
  {
    key: 'ce_gamma',
    label: 'Gamma',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: false,
    formatter: 'gamma',
    isGreek: true,
  },
  {
    key: 'ce_delta',
    label: 'Delta',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: false,
    formatter: 'greek',
    isGreek: true,
  },
  // CE Extended OHLC, Analytics & Exposure
  {
    key: 'ce_open',
    label: 'Open',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'ohlc',
  },
  {
    key: 'ce_high',
    label: 'High',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'ohlc',
  },
  {
    key: 'ce_low',
    label: 'Low',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'ohlc',
  },
  {
    key: 'ce_prev_close',
    label: 'Prev. Close',
    side: 'ce',
    width: 'w-20',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'ohlc',
  },
  {
    key: 'ce_int_value',
    label: 'Int. Value',
    side: 'ce',
    width: 'w-20',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'ce_time_value',
    label: 'Time Value',
    side: 'ce',
    width: 'w-20',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'ce_int_value_fut',
    label: 'Int. Value FUT',
    side: 'ce',
    width: 'w-24',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'ce_time_value_fut',
    label: 'Time Value FUT',
    side: 'ce',
    width: 'w-24',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'ce_itm_prob',
    label: 'ITM Prob',
    side: 'ce',
    width: 'w-18',
    align: 'right',
    defaultVisible: false,
    formatter: 'percent',
    group: 'analytics',
  },
  {
    key: 'ce_pop',
    label: 'POP',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: false,
    formatter: 'percent',
    group: 'analytics',
  },
  {
    key: 'ce_breakeven',
    label: 'Breakeven',
    side: 'ce',
    width: 'w-20',
    align: 'right',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'ce_analysis',
    label: 'Analysis',
    side: 'ce',
    width: 'w-16',
    align: 'right',
    defaultVisible: false,
    formatter: 'none',
    group: 'analytics',
  },
  {
    key: 'ce_gex',
    label: 'GEX',
    side: 'ce',
    width: 'w-24',
    align: 'right',
    defaultVisible: false,
    formatter: 'number',
    group: 'exposure',
  },
  {
    key: 'ce_dex',
    label: 'DEX',
    side: 'ce',
    width: 'w-24',
    align: 'right',
    defaultVisible: false,
    formatter: 'number',
    group: 'exposure',
  },
  // Center column
  {
    key: 'strike',
    label: 'Strike',
    side: 'center',
    width: 'w-20',
    align: 'center',
    defaultVisible: true,
    formatter: 'none',
  },
  // PE columns (right side) - ordered left to right
  {
    key: 'pe_spread',
    label: 'Spread',
    side: 'pe',
    width: 'w-14',
    align: 'left',
    defaultVisible: true,
    formatter: 'spread',
  },
  {
    key: 'pe_ask_qty',
    label: 'Ask Qty',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'pe_ask',
    label: 'Ask',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: true,
    formatter: 'price',
  },
  {
    key: 'pe_ltp',
    label: 'LTP',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: true,
    formatter: 'price',
  },
  {
    key: 'pe_bid',
    label: 'Bid',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: true,
    formatter: 'price',
  },
  {
    key: 'pe_bid_qty',
    label: 'Bid Qty',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'pe_volume',
    label: 'Volume',
    side: 'pe',
    width: 'w-20',
    align: 'left',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'pe_oi_change',
    label: 'Chg OI',
    side: 'pe',
    width: 'w-20',
    align: 'left',
    defaultVisible: true,
    formatter: 'number',
  },
  {
    key: 'pe_oi',
    label: 'OI',
    side: 'pe',
    width: 'w-20',
    align: 'left',
    defaultVisible: true,
    formatter: 'number',
  },
  // PE Greeks - mirrored, so Delta sits nearest the strike as it does on CE
  {
    key: 'pe_delta',
    label: 'Delta',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: false,
    formatter: 'greek',
    isGreek: true,
  },
  {
    key: 'pe_gamma',
    label: 'Gamma',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: false,
    formatter: 'gamma',
    isGreek: true,
  },
  {
    key: 'pe_theta',
    label: 'Theta',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: false,
    formatter: 'greek',
    isGreek: true,
  },
  {
    key: 'pe_vega',
    label: 'Vega',
    side: 'pe',
    width: 'w-14',
    align: 'left',
    defaultVisible: false,
    formatter: 'greek',
    isGreek: true,
  },
  {
    key: 'pe_iv',
    label: 'IV',
    side: 'pe',
    width: 'w-14',
    align: 'left',
    defaultVisible: false,
    formatter: 'iv',
    isGreek: true,
  },
  // PE Extended OHLC, Analytics & Exposure
  {
    key: 'pe_open',
    label: 'Open',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'ohlc',
  },
  {
    key: 'pe_high',
    label: 'High',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'ohlc',
  },
  {
    key: 'pe_low',
    label: 'Low',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'ohlc',
  },
  {
    key: 'pe_prev_close',
    label: 'Prev. Close',
    side: 'pe',
    width: 'w-20',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'ohlc',
  },
  {
    key: 'pe_int_value',
    label: 'Int. Value',
    side: 'pe',
    width: 'w-20',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'pe_time_value',
    label: 'Time Value',
    side: 'pe',
    width: 'w-20',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'pe_int_value_fut',
    label: 'Int. Value FUT',
    side: 'pe',
    width: 'w-24',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'pe_time_value_fut',
    label: 'Time Value FUT',
    side: 'pe',
    width: 'w-24',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'pe_itm_prob',
    label: 'ITM Prob',
    side: 'pe',
    width: 'w-18',
    align: 'left',
    defaultVisible: false,
    formatter: 'percent',
    group: 'analytics',
  },
  {
    key: 'pe_pop',
    label: 'POP',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: false,
    formatter: 'percent',
    group: 'analytics',
  },
  {
    key: 'pe_breakeven',
    label: 'Breakeven',
    side: 'pe',
    width: 'w-20',
    align: 'left',
    defaultVisible: false,
    formatter: 'price',
    group: 'analytics',
  },
  {
    key: 'pe_analysis',
    label: 'Analysis',
    side: 'pe',
    width: 'w-16',
    align: 'left',
    defaultVisible: false,
    formatter: 'none',
    group: 'analytics',
  },
  {
    key: 'pe_gex',
    label: 'GEX',
    side: 'pe',
    width: 'w-24',
    align: 'left',
    defaultVisible: false,
    formatter: 'number',
    group: 'exposure',
  },
  {
    key: 'pe_dex',
    label: 'DEX',
    side: 'pe',
    width: 'w-24',
    align: 'left',
    defaultVisible: false,
    formatter: 'number',
    group: 'exposure',
  },
]

export const ALL_COLUMN_KEYS: ColumnKey[] = COLUMN_DEFINITIONS.map((col) => col.key)

/**
 * A column as a trader thinks of it: one entry covering both sides.
 *
 * The chain is a mirrored table, so Delta means the CE and PE delta columns
 * together. Visibility is toggled through these pairs rather than the
 * underlying `ce_*` / `pe_*` keys, which would otherwise need unchecking twice
 * to disappear from the table.
 *
 * Ordering stays per side and is handled separately by the reorder panel.
 */
export interface LogicalColumn {
  label: string
  isGreek: boolean
  group?: 'price' | 'ohlc' | 'greek' | 'analytics' | 'exposure'
  /** The CE and PE keys this entry controls */
  keys: ColumnKey[]
}

export const LOGICAL_COLUMNS: LogicalColumn[] = COLUMN_DEFINITIONS.filter(
  (col) => col.side === 'ce'
).map((col) => {
  const base = col.key.slice(3)
  const peKey = `pe_${base}` as ColumnKey
  return {
    label: col.label,
    isGreek: Boolean(col.isGreek),
    group: col.group ?? (col.isGreek ? 'greek' : 'price'),
    keys: COLUMN_DEFINITIONS.some((c) => c.key === peKey) ? [col.key, peKey] : [col.key],
  }
})

export const DEFAULT_COLUMN_ORDER: ColumnKey[] = ALL_COLUMN_KEYS

export const DEFAULT_VISIBLE_COLUMNS: ColumnKey[] = COLUMN_DEFINITIONS.filter(
  (col) => col.defaultVisible
).map((col) => col.key)

export type BarDataSource = 'oi' | 'volume'
export type BarStyle = 'gradient' | 'solid'

export interface ModePreferences {
  visibleColumns: ColumnKey[]
  columnOrder: ColumnKey[]
}

export interface OptionChainPreferences {
  viewMode: ViewMode
  modes: Record<ViewMode, ModePreferences>
  strikeCount: number
  selectedUnderlying: string
  barDataSource: BarDataSource
  barStyle: BarStyle
}

/**
 * Column order for Price mode: price columns first on each side, Greek columns
 * appended outward. Enabling a Greek here puts it at the far edge rather than
 * displacing the prices.
 */
const PRICE_MODE_ORDER: ColumnKey[] = [
  'ce_gex',
  'ce_dex',
  'ce_pop',
  'ce_time_value_fut',
  'ce_int_value_fut',
  'ce_breakeven',
  'ce_time_value',
  'ce_int_value',
  'ce_vega',
  'ce_theta',
  'ce_gamma',
  'ce_delta',
  'ce_itm_prob',
  'ce_analysis',
  'ce_prev_close',
  'ce_low',
  'ce_high',
  'ce_open',
  'ce_iv',
  'ce_volume',
  'ce_oi',
  'ce_oi_change',
  'ce_spread',
  'ce_ask_qty',
  'ce_ask',
  'ce_bid',
  'ce_bid_qty',
  'ce_ltp',
  'strike',
  'pe_ltp',
  'pe_bid_qty',
  'pe_bid',
  'pe_ask',
  'pe_ask_qty',
  'pe_spread',
  'pe_oi_change',
  'pe_oi',
  'pe_volume',
  'pe_iv',
  'pe_open',
  'pe_high',
  'pe_low',
  'pe_prev_close',
  'pe_analysis',
  'pe_itm_prob',
  'pe_delta',
  'pe_gamma',
  'pe_theta',
  'pe_vega',
  'pe_int_value',
  'pe_time_value',
  'pe_breakeven',
  'pe_int_value_fut',
  'pe_time_value_fut',
  'pe_pop',
  'pe_dex',
  'pe_gex',
]

/**
 * Column order for Greeks mode: Greeks + Intrinsic/Time/ITM Prob/Analysis.
 */
const GREEKS_MODE_ORDER: ColumnKey[] = [
  'ce_int_value',
  'ce_time_value',
  'ce_iv',
  'ce_vega',
  'ce_theta',
  'ce_gamma',
  'ce_delta',
  'ce_itm_prob',
  'ce_analysis',
  'ce_prev_close',
  'ce_ltp',
  'ce_oi',
  'ce_oi_change',
  'ce_volume',
  'ce_bid_qty',
  'ce_bid',
  'ce_ask',
  'ce_ask_qty',
  'ce_spread',
  'ce_open',
  'ce_high',
  'ce_low',
  'ce_int_value_fut',
  'ce_time_value_fut',
  'ce_pop',
  'ce_breakeven',
  'ce_gex',
  'ce_dex',
  'strike',
  'pe_ltp',
  'pe_prev_close',
  'pe_analysis',
  'pe_itm_prob',
  'pe_delta',
  'pe_gamma',
  'pe_theta',
  'pe_vega',
  'pe_iv',
  'pe_time_value',
  'pe_int_value',
  'pe_spread',
  'pe_ask_qty',
  'pe_ask',
  'pe_bid',
  'pe_bid_qty',
  'pe_volume',
  'pe_oi_change',
  'pe_oi',
  'pe_low',
  'pe_high',
  'pe_open',
  'pe_int_value_fut',
  'pe_time_value_fut',
  'pe_pop',
  'pe_breakeven',
  'pe_dex',
  'pe_gex',
]

const STRADDLE_MODE_ORDER: ColumnKey[] = [
  'ce_oi',
  'ce_oi_change',
  'ce_volume',
  'ce_iv',
  'ce_pop',
  'ce_breakeven',
  'ce_time_value',
  'ce_ltp',
  ...PRICE_MODE_ORDER.filter(
    (k) =>
      k.startsWith('ce_') &&
      ![
        'ce_oi',
        'ce_oi_change',
        'ce_volume',
        'ce_iv',
        'ce_pop',
        'ce_breakeven',
        'ce_time_value',
        'ce_ltp',
      ].includes(k)
  ),
  'strike',
  'pe_ltp',
  'pe_time_value',
  'pe_breakeven',
  'pe_pop',
  'pe_iv',
  'pe_volume',
  'pe_oi_change',
  'pe_oi',
  ...PRICE_MODE_ORDER.filter(
    (k) =>
      k.startsWith('pe_') &&
      ![
        'pe_ltp',
        'pe_time_value',
        'pe_breakeven',
        'pe_pop',
        'pe_iv',
        'pe_volume',
        'pe_oi_change',
        'pe_oi',
      ].includes(k)
  ),
]

const DEX_GEX_MODE_ORDER: ColumnKey[] = [
  'ce_gex',
  'ce_dex',
  'ce_pop',
  'ce_time_value_fut',
  'ce_int_value_fut',
  'ce_breakeven',
  'ce_ltp',
  ...PRICE_MODE_ORDER.filter(
    (k) =>
      k.startsWith('ce_') &&
      !['ce_gex', 'ce_dex', 'ce_pop', 'ce_time_value_fut', 'ce_int_value_fut', 'ce_breakeven', 'ce_ltp'].includes(k)
  ),
  'strike',
  'pe_ltp',
  'pe_breakeven',
  'pe_int_value_fut',
  'pe_time_value_fut',
  'pe_pop',
  'pe_dex',
  'pe_gex',
  ...PRICE_MODE_ORDER.filter(
    (k) =>
      k.startsWith('pe_') &&
      !['pe_ltp', 'pe_breakeven', 'pe_int_value_fut', 'pe_time_value_fut', 'pe_pop', 'pe_dex', 'pe_gex'].includes(k)
  ),
]

export const DEFAULT_MODE_PREFERENCES: Record<ViewMode, ModePreferences> = {
  price: {
    visibleColumns: [
      'ce_gex',
      'ce_dex',
      'ce_pop',
      'ce_time_value_fut',
      'ce_int_value_fut',
      'ce_breakeven',
      'ce_time_value',
      'ce_int_value',
      'ce_vega',
      'ce_theta',
      'ce_gamma',
      'ce_delta',
      'ce_itm_prob',
      'ce_analysis',
      'ce_prev_close',
      'ce_low',
      'ce_high',
      'ce_open',
      'ce_iv',
      'ce_volume',
      'ce_oi',
      'ce_oi_change',
      'ce_ask',
      'ce_bid',
      'ce_ltp',
      'strike',
      'pe_ltp',
      'pe_bid',
      'pe_ask',
      'pe_oi_change',
      'pe_oi',
      'pe_volume',
      'pe_iv',
      'pe_open',
      'pe_high',
      'pe_low',
      'pe_prev_close',
      'pe_analysis',
      'pe_itm_prob',
      'pe_delta',
      'pe_gamma',
      'pe_theta',
      'pe_vega',
      'pe_int_value',
      'pe_time_value',
      'pe_breakeven',
      'pe_int_value_fut',
      'pe_time_value_fut',
      'pe_pop',
      'pe_dex',
      'pe_gex',
    ],
    columnOrder: PRICE_MODE_ORDER,
  },
  greeks: {
    visibleColumns: [
      'ce_int_value',
      'ce_time_value',
      'ce_iv',
      'ce_vega',
      'ce_theta',
      'ce_gamma',
      'ce_delta',
      'ce_itm_prob',
      'ce_analysis',
      'ce_ltp',
      'strike',
      'pe_ltp',
      'pe_analysis',
      'pe_itm_prob',
      'pe_delta',
      'pe_gamma',
      'pe_theta',
      'pe_vega',
      'pe_iv',
      'pe_time_value',
      'pe_int_value',
    ],
    columnOrder: GREEKS_MODE_ORDER,
  },
  straddle: {
    visibleColumns: [
      'ce_oi',
      'ce_oi_change',
      'ce_volume',
      'ce_iv',
      'ce_pop',
      'ce_breakeven',
      'ce_time_value',
      'ce_ltp',
      'strike',
      'pe_ltp',
      'pe_time_value',
      'pe_breakeven',
      'pe_pop',
      'pe_iv',
      'pe_volume',
      'pe_oi_change',
      'pe_oi',
    ],
    columnOrder: STRADDLE_MODE_ORDER,
  },
  dex_gex: {
    visibleColumns: [
      'ce_gex',
      'ce_dex',
      'ce_pop',
      'ce_time_value_fut',
      'ce_int_value_fut',
      'ce_breakeven',
      'ce_ltp',
      'strike',
      'pe_ltp',
      'pe_breakeven',
      'pe_int_value_fut',
      'pe_time_value_fut',
      'pe_pop',
      'pe_dex',
      'pe_gex',
    ],
    columnOrder: DEX_GEX_MODE_ORDER,
  },
  custom: {
    visibleColumns: [
      'ce_oi',
      'ce_oi_change',
      'ce_volume',
      'ce_iv',
      'ce_delta',
      'ce_ltp',
      'ce_bid',
      'ce_ask',
      'strike',
      'pe_bid',
      'pe_ask',
      'pe_ltp',
      'pe_delta',
      'pe_iv',
      'pe_volume',
      'pe_oi_change',
      'pe_oi',
    ],
    columnOrder: PRICE_MODE_ORDER,
  },
}

export const DEFAULT_PREFERENCES: OptionChainPreferences = {
  viewMode: 'price',
  modes: DEFAULT_MODE_PREFERENCES,
  strikeCount: 10,
  selectedUnderlying: 'NIFTY',
  barDataSource: 'oi',
  barStyle: 'gradient',
}

export const LOCALSTORAGE_KEY = 'openalgo_option_chain_prefs'
