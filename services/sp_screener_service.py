"""SP Screener Service — Heikin-Ashi + ATR Trailing Stop (SP BOT) Scanner.

Scans 5 universes using the exact SP BOT indicator math:
  1. Nifty 50 Stocks (NSE)
  2. BankNifty Stocks (NSE)
  3. Nifty Options (NFO ATM +/- 2 CE & PE)
  4. BankNifty Options (NFO ATM +/- 2 CE & PE)
  5. Sensex Options (BFO ATM +/- 2 CE & PE)

Detects BUY Active, SELL Active, FRESH BUY/SELL crossovers, and READY FOR TRADE
(when price approaches the ATR trailing stop / Next Flip line), and dispatches
notifications to linked Telegram & WhatsApp users when enabled.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)

_IST = timedelta(hours=5, minutes=30)

NIFTY_STOCKS: list[str] = [
    "RELIANCE", "TCS", "HDFCBANK", "ICICIBANK", "INFY", "BHARTIARTL", "SBIN",
    "LT", "ITC", "AXISBANK", "KOTAKBANK", "BAJFINANCE", "HINDUNILVR", "MARUTI",
    "SUNPHARMA", "TITAN", "M&M", "NTPC", "ULTRACEMCO", "TATAMOTORS", "TATASTEEL",
    "POWERGRID", "ASIANPAINT", "WIPRO", "HCLTECH", "BAJAJFINSV", "ADANIPORTS",
    "COALINDIA", "ONGC", "JSWSTEEL", "GRASIM", "TECHM", "HINDALCO", "DRREDDY",
    "CIPLA", "APOLLOHOSP", "EICHERMOT", "DIVISLAB", "HEROMOTOCO", "INDUSINDBK",
    "TATACONSUM", "NESTLEIND", "SBILIFE", "HDFCLIFE", "BPCL", "BRITANNIA",
    "BEL", "TRENT", "SHRIRAMFIN", "BAJAJ-AUTO",
]

BANKNIFTY_STOCKS: list[str] = [
    "HDFCBANK", "ICICIBANK", "SBIN", "KOTAKBANK", "AXISBANK", "INDUSINDBK",
    "BANKBARODA", "PNB", "FEDERALBNK", "IDFCFIRSTB", "AUBANK", "CANBK",
]

_CORE_SET = set(NIFTY_STOCKS) | set(BANKNIFTY_STOCKS)

MIDCAP_STOCKS: list[str] = [
    s for s in [
        "ASHOKLEY", "ASTRAL", "AUROPHARMA", "BHEL", "COFORGE", "CONCOR",
        "CUMMINSIND", "DIXON", "GODREJPROP", "HINDPETRO", "INDHOTEL", "IRCTC",
        "JUBLFOOD", "LUPIN", "MPHASIS", "MRF", "OBEROIRLTY", "OFSS",
        "PAGEIND", "PERSISTENT", "PETRONET", "PIIND", "POLYCAB", "SAIL",
        "SRF", "SUPREMEIND", "TATACOMM", "VOLTAS",
    ]
    if s not in _CORE_SET
]

FINNIFTY_STOCKS: list[str] = [
    s for s in [
        "BAJAJHLDNG", "CHOLAFIN", "HDFCAMC", "ICICIGI", "ICICIPRULI",
        "LICHSGFIN", "MUTHOOTFIN", "PFC", "RECLTD", "SBICARD",
    ]
    if s not in _CORE_SET
]

_SECTOR_MAP: dict[str, str] = {
    # Banks
    "HDFCBANK": "Banks", "ICICIBANK": "Banks", "SBIN": "Banks", "KOTAKBANK": "Banks",
    "AXISBANK": "Banks", "INDUSINDBK": "Banks", "BANKBARODA": "Banks", "PNB": "Banks",
    "FEDERALBNK": "Banks", "IDFCFIRSTB": "Banks", "AUBANK": "Banks", "CANBK": "Banks",
    # FinServ / NBFC / Insurance
    "BAJFINANCE": "FinServ", "BAJAJFINSV": "FinServ", "SHRIRAMFIN": "FinServ",
    "SBILIFE": "FinServ", "HDFCLIFE": "FinServ", "BAJAJHLDNG": "FinServ",
    "CHOLAFIN": "FinServ", "HDFCAMC": "FinServ", "ICICIGI": "FinServ",
    "ICICIPRULI": "FinServ", "LICHSGFIN": "FinServ", "MUTHOOTFIN": "FinServ",
    "PFC": "FinServ", "RECLTD": "FinServ", "SBICARD": "FinServ",
    # IT
    "TCS": "IT", "INFY": "IT", "WIPRO": "IT", "HCLTECH": "IT", "TECHM": "IT",
    "COFORGE": "IT", "MPHASIS": "IT", "OFSS": "IT", "PERSISTENT": "IT",
    # Auto
    "MARUTI": "Auto", "M&M": "Auto", "TATAMOTORS": "Auto", "EICHERMOT": "Auto",
    "HEROMOTOCO": "Auto", "BAJAJ-AUTO": "Auto", "ASHOKLEY": "Auto", "MRF": "Auto",
    # Pharma & Healthcare
    "SUNPHARMA": "Pharma", "DRREDDY": "Pharma", "CIPLA": "Pharma", "APOLLOHOSP": "Pharma",
    "DIVISLAB": "Pharma", "AUROPHARMA": "Pharma", "LUPIN": "Pharma",
    # Energy & Power
    "RELIANCE": "Energy", "NTPC": "Energy", "POWERGRID": "Energy", "ONGC": "Energy",
    "BPCL": "Energy", "COALINDIA": "Energy", "HINDPETRO": "Energy", "PETRONET": "Energy",
    # Metals & Materials
    "TATASTEEL": "Metals", "JSWSTEEL": "Metals", "HINDALCO": "Metals", "SAIL": "Metals",
    "ULTRACEMCO": "Infra", "GRASIM": "Infra", "LT": "Infra", "ADANIPORTS": "Infra",
    "CONCOR": "Infra", "BHEL": "Infra", "BEL": "Defence", "CUMMINSIND": "Infra",
    "ASTRAL": "Infra", "POLYCAB": "Infra", "SUPREMEIND": "Infra", "VOLTAS": "Consumer",
    # FMCG & Consumer
    "ITC": "FMCG", "HINDUNILVR": "FMCG", "NESTLEIND": "FMCG", "BRITANNIA": "FMCG",
    "TATACONSUM": "FMCG", "ASIANPAINT": "Consumer", "TITAN": "Consumer", "TRENT": "Consumer",
    "DIXON": "Consumer", "INDHOTEL": "Consumer", "IRCTC": "Consumer", "JUBLFOOD": "Consumer",
    "PAGEIND": "Consumer", "GODREJPROP": "Infra", "OBEROIRLTY": "Infra",
    # Chemicals & Telecom
    "SRF": "Chemicals", "PIIND": "Chemicals", "TATACOMM": "Telecom",
}

_LOCK = threading.Lock()
_HIST_LOCK = threading.Lock()
_SHOONYA_HIST_SEM = threading.Semaphore(5)
_BG_REFRESH_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="sp_bg")
_SCAN_POOL = ThreadPoolExecutor(max_workers=6, thread_name_prefix="sp_scan")
_LTP_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sp_ltp")
_SAVE_TIMER: threading.Timer | None = None
_SAVE_LOCK = threading.Lock()
_ALERTS_ENABLED = False
_BG_STARTED = False
_ACTIVE_TARGET: tuple[str, str] = ("banknifty_stocks", "5m")
_LAST_ALERT_TS: dict[tuple[str, str], float] = {}
_CACHE: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
_OPT_SYM_CACHE: dict[tuple[str, str], tuple[str, float, list[tuple[str, str]]]] = {}
_OPT_MONEYNESS: dict[tuple[str, str], str] = {}
_HIST_CACHE: dict[str, dict[str, Any]] = {}
_REFRESHING_KEYS: set[str] = set()
_HIST_LOADED = False
_HIST_CACHE_PATH = Path(__file__).resolve().parent.parent / "market_lab" / "data" / "sp_history_cache.json"

# SP BOT defaults for Stocks (30m: 1.55 / 2) vs Options (3m: 1.65 / 2) vs Indices (5m: 1.65 / 10)
DEFAULT_ATR_MULT = 1.55
DEFAULT_ATR_PERIOD = 2.0
DEFAULT_TARGET_MULT = 2.0
OPT_ATR_MULT = 1.65
OPT_ATR_PERIOD = 2.0
OPT_TARGET_MULT = 1.9
OPT_LINREG_LEN = 15
IDX_ATR_MULT = 1.65
IDX_ATR_PERIOD = 10.0
IDX_TARGET_MULT = 1.9
READY_GAP_PCT = 0.35  # <= 0.35% distance to ATR tstop line => READY FOR TRADE


def _calc_linreg(arr: np.ndarray, length: int) -> np.ndarray:
    """Endpoint linear regression matching SP BOT indicator's calcLinReg."""
    n = len(arr)
    p = max(1, int(length))
    if p == 1 or n < p:
        return arr.copy()
    out = arr.copy()
    x = np.arange(p, dtype=np.float64)
    sum_x = x.sum()
    sum_x2 = (x * x).sum()
    denom = p * sum_x2 - sum_x * sum_x
    if denom == 0:
        return out
    for i in range(p - 1, n):
        y = arr[i - p + 1 : i + 1]
        sum_y = y.sum()
        sum_xy = (x * y).sum()
        slope = (p * sum_xy - sum_x * sum_y) / denom
        intercept = (sum_y - slope * sum_x) / p
        out[i] = intercept + slope * (p - 1)
    return out


def _calc_rma(arr: np.ndarray, length: float) -> np.ndarray:
    alpha = 1.0 / max(0.1, float(length))
    rma = np.empty(len(arr), dtype=np.float64)
    rma[0] = arr[0]
    one_minus = 1.0 - alpha
    for i in range(1, len(arr)):
        rma[i] = alpha * arr[i] + one_minus * rma[i - 1]
    return rma


def _step_tstop(pt: float, ps: float, cs: float, cl: float) -> float:
    if cs > pt and ps > pt:
        return max(pt, cs - cl)
    if cs < pt and ps < pt:
        return min(pt, cs + cl)
    return (cs - cl) if cs > pt else (cs + cl)


def evaluate_sp_bot(
    df: pd.DataFrame,
    symbol: str,
    exchange: str,
    tf: str,
    atr_mult: float = DEFAULT_ATR_MULT,
    atr_period: float = DEFAULT_ATR_PERIOD,
    target_mult: float = DEFAULT_TARGET_MULT,
    linreg_len: int = 0,
) -> dict[str, Any] | None:
    """Run SP BOT (Heikin-Ashi + ATR Trailing Stop) on OHLC DataFrame."""
    if df is None or len(df) < 5:
        return None

    cols = {str(c).lower(): c for c in df.columns}
    if not {"open", "high", "low", "close"}.issubset(cols):
        return None

    work = df[[cols["open"], cols["high"], cols["low"], cols["close"]]].dropna()
    if len(work) < 5:
        return None

    ts_col = cols.get("timestamp")
    ts_vals: list[Any] | None = None
    if ts_col is not None:
        ts_vals = df.loc[work.index, ts_col].tolist()
    elif isinstance(work.index, pd.DatetimeIndex):
        ts_vals = work.index.tolist()

    opens = work.iloc[:, 0].to_numpy(dtype=np.float64)
    highs = work.iloc[:, 1].to_numpy(dtype=np.float64)
    lows = work.iloc[:, 2].to_numpy(dtype=np.float64)
    closes = work.iloc[:, 3].to_numpy(dtype=np.float64)
    n = len(closes)

    # 1. Heikin-Ashi OHLC
    ha_close = (opens + highs + lows + closes) * 0.25
    ha_open = np.empty(n, dtype=np.float64)
    ha_open[0] = (opens[0] + closes[0]) * 0.5
    for i in range(1, n):
        ha_open[i] = (ha_open[i - 1] + ha_close[i - 1]) * 0.5
    ha_high = np.maximum(highs, np.maximum(ha_open, ha_close))
    ha_low = np.minimum(lows, np.minimum(ha_open, ha_close))

    # 2. HA ohlc4 source (exact match to sp_bot.js: no LinReg on tStop src)
    src = (ha_open + ha_high + ha_low + ha_close) * 0.25

    # 3. HA True Range & RMA ATR
    prev_hac = np.empty(n, dtype=np.float64)
    prev_hac[0] = ha_close[0]
    prev_hac[1:] = ha_close[:-1]
    tr = np.maximum(
        ha_high - ha_low,
        np.maximum(np.abs(ha_high - prev_hac), np.abs(ha_low - prev_hac)),
    )
    tr[0] = ha_high[0] - ha_low[0]
    atr = _calc_rma(tr, atr_period)
    loss = atr * float(atr_mult)

    # 4. Trailing stop & crossovers (exact match to sp_screener.py)
    t_stop = np.empty(n, dtype=np.float64)
    t_stop[0] = src[0]
    last_sig = "BUY" if src[0] >= t_stop[0] else "SELL"
    entry_price = float(closes[0])
    entry_sl = float(t_stop[0])
    entry_idx = 0
    fresh_signal: str | None = None

    for i in range(1, n):
        pt, ps, cs, cl = t_stop[i - 1], src[i - 1], src[i], loss[i]
        curr_t = _step_tstop(pt, ps, cs, cl)
        t_stop[i] = curr_t

        sig = None
        if ps <= pt and cs > curr_t:
            sig = "BUY"
        elif ps >= pt and cs < curr_t:
            sig = "SELL"

        if sig:
            last_sig = sig
            entry_price = float(pt)
            entry_sl = float(curr_t)
            entry_idx = i
        if i == n - 1:
            fresh_signal = sig

    ltp = float(closes[-1])
    ha_ltp = float(ha_close[-1])
    ha_src = float(src[-1])
    curr_tstop = float(t_stop[-1])
    is_buy = last_sig == "BUY"
    trend = "BUY" if is_buy else "SELL"

    diff = abs(entry_price - entry_sl) * target_mult
    target_price = (entry_price + diff) if is_buy else (entry_price - diff)
    # Match sp_bot.js HUD: Current P/L uses HA close; Signal Gap uses HA ohlc4 (eF) vs tStop.
    pnl = (ha_ltp - entry_price) if is_buy else (entry_price - ha_ltp)
    signal_gap = abs(ha_src - curr_tstop)
    gap_pct = (signal_gap / ha_src * 100.0) if ha_src > 0 else 999.0

    # Ready for Trade when price approaches ATR trailing stop line
    ready_for_trade = (fresh_signal is None) and (gap_pct <= READY_GAP_PCT)
    if fresh_signal == "BUY":
        status = "FRESH BUY"
    elif fresh_signal == "SELL":
        status = "FRESH SELL"
    elif ready_for_trade:
        status = "READY -> SELL" if is_buy else "READY -> BUY"
    else:
        status = "BUY ACTIVE" if is_buy else "SELL ACTIVE"

    next_flip_label = "Next SELL" if is_buy else "Next BUY"

    entry_time = "-"
    if ts_vals and 0 <= entry_idx < len(ts_vals):
        raw_ts = ts_vals[entry_idx]
        try:
            if isinstance(raw_ts, (int, float)):
                dt = datetime.fromtimestamp(float(raw_ts), tz=UTC) + _IST
            else:
                dt = pd.to_datetime(raw_ts).to_pydatetime()
                if dt.tzinfo is not None:
                    dt = dt.astimezone(UTC) + _IST
            entry_time = dt.strftime("%d %b, %I:%M:%S %p")
        except Exception:
            entry_time = str(raw_ts)

    if exchange.endswith("_INDEX"):
        inst_type = "INDEX"
        sector = "Index"
    elif (symbol, exchange) in _OPT_MONEYNESS:
        inst_type = _OPT_MONEYNESS[(symbol, exchange)]
        sector = "Options"
    elif exchange in ("NFO", "BFO") and symbol.endswith("CE"):
        inst_type = "CALL"
        sector = "Options"
    elif exchange in ("NFO", "BFO") and symbol.endswith("PE"):
        inst_type = "PUT"
        sector = "Options"
    elif exchange == "MCX" or symbol.endswith("FUT"):
        inst_type = "FUT"
        sector = "Commodity"
    else:
        inst_type = "EQUITY"
        sector = _SECTOR_MAP.get(symbol.upper(), "Other")

    # Day % change from today's first bar open (or previous day's last close when available)
    ref_close = float(opens[0]) if n > 0 else ltp
    if ts_vals and len(ts_vals) == n:
        try:
            today_ist = (datetime.now(UTC) + _IST).date()
            for idx_t in range(n - 1, -1, -1):
                rt = ts_vals[idx_t]
                if isinstance(rt, (int, float)):
                    dt_t = (datetime.fromtimestamp(float(rt), tz=UTC) + _IST).date()
                else:
                    dt_p = pd.to_datetime(rt).to_pydatetime()
                    dt_t = (dt_p.astimezone(UTC) + _IST).date() if dt_p.tzinfo else dt_p.date()
                if dt_t < today_ist:
                    ref_close = float(closes[idx_t])
                    break
        except Exception:
            pass
    change_pct = ((ltp - ref_close) / ref_close * 100.0) if ref_close > 0 else 0.0

    # Setup Score (0-100): fresh crossover, near ATR flip, HA candle alignment, positive P/L
    ha_aligned = (is_buy and ha_ltp >= ha_open[-1]) or ((not is_buy) and ha_ltp <= ha_open[-1])
    score = 45
    if fresh_signal is not None:
        score += 30
    elif ready_for_trade:
        score += 22
    elif gap_pct <= 1.0:
        score += 12
    if ha_aligned:
        score += 15
    if pnl > 0:
        score += 10
    score = max(10, min(100, score))

    spark_start = max(0, n - 20)
    spark = [
        [
            round(float(ha_open[j]), 2),
            round(float(ha_high[j]), 2),
            round(float(ha_low[j]), 2),
            round(float(ha_close[j]), 2),
        ]
        for j in range(spark_start, n)
    ]

    if fresh_signal == "BUY" or (is_buy and ha_ltp >= target_price):
        breakout = "BREAK UP"
    elif fresh_signal == "SELL" or (not is_buy and ha_ltp <= target_price):
        breakout = "BREAK DOWN"
    else:
        breakout = "-"

    return {
        "symbol": symbol,
        "exchange": exchange,
        "instrument_type": inst_type,
        "sector": sector,
        "tf": tf,
        "trend": trend,
        "status": status,
        "ready": ready_for_trade or (fresh_signal is not None),
        "fresh": fresh_signal,
        "breakout": breakout,
        "entry_time": entry_time,
        "ltp": round(ltp, 2),
        "change_pct": round(change_pct, 2),
        "score": score,
        "spark": spark,
        "entry": round(entry_price, 2),
        "pnl": round(pnl, 2),
        "sl": round(curr_tstop, 2),
        "target": round(target_price, 2),
        "signal_gap": round(signal_gap, 2),
        "gap_pct": round(gap_pct, 2),
        "next_flip_label": next_flip_label,
        "next_flip_price": round(curr_tstop, 2),
        "ha_candle": "GREEN" if ha_ltp >= ha_open[-1] else "RED",
        "_bar_open": round(float(opens[-1]), 4),
        "_bar_high": round(float(highs[-1]), 4),
        "_bar_low": round(float(lows[-1]), 4),
        "_ha_open": round(float(ha_open[-1]), 4),
        "_ref_close": round(ref_close, 4),
    }


def _ma_sma(arr: np.ndarray, length: int) -> np.ndarray:
    return pd.Series(arr).rolling(max(1, length), min_periods=1).mean().to_numpy(dtype=np.float64)


def _ma_ema(arr: np.ndarray, length: int) -> np.ndarray:
    return pd.Series(arr).ewm(span=max(1, length), adjust=False).mean().to_numpy(dtype=np.float64)


def _ma_wma(arr: np.ndarray, length: int) -> np.ndarray:
    p = max(1, int(length))
    w = np.arange(1, p + 1, dtype=np.float64)
    out = np.empty(len(arr), dtype=np.float64)
    for i in range(len(arr)):
        k = min(i + 1, p)
        wk = w[-k:]
        out[i] = float(np.dot(arr[i - k + 1 : i + 1], wk) / wk.sum())
    return out


def _ma_hma(arr: np.ndarray, length: int) -> np.ndarray:
    p = max(2, int(length))
    half = max(1, p // 2)
    sq = max(1, int(round(np.sqrt(p))))
    return _ma_wma(2.0 * _ma_wma(arr, half) - _ma_wma(arr, p), sq)


def _ma_vwma(arr: np.ndarray, vol: np.ndarray, length: int) -> np.ndarray:
    v = np.where(vol > 0, vol, 1.0)
    pv = pd.Series(arr * v).rolling(max(1, length), min_periods=1).sum()
    vv = pd.Series(v).rolling(max(1, length), min_periods=1).sum().replace(0, 1.0)
    return (pv / vv).to_numpy(dtype=np.float64)


def _ma_tema(arr: np.ndarray, length: int) -> np.ndarray:
    e1 = _ma_ema(arr, length)
    e2 = _ma_ema(e1, length)
    e3 = _ma_ema(e2, length)
    return 3.0 * e1 - 3.0 * e2 + e3


def compute_sandeep_pro_v3_signals(
    opens: np.ndarray,
    highs: np.ndarray,
    lows: np.ndarray,
    closes: np.ndarray,
    volumes: np.ndarray | None = None,
    ts_vals: list[Any] | None = None,
    fast_len: int = 10,
    slow_len: int = 20,
    slope_bars: int = 2,
    frequency: str = "Balanced",
    atr_mult: float = 1.8,
    target_mult: float = 2.0,
) -> dict[str, Any]:
    """Compute Sandeep Clean BUY SELL Confirmation Pro v3 signals & indicators."""
    n = len(closes)
    vol = volumes if volumes is not None and len(volumes) == n else np.ones(n, dtype=np.float64)
    req_votes = 6 if frequency == "Strict" else (4 if frequency == "Active" else 5)
    eff_adx = 25.0 if frequency == "Strict" else (16.0 if frequency == "Active" else 20.0)

    f_mas = [
        _ma_sma(closes, fast_len),
        _ma_ema(closes, fast_len),
        _ma_wma(closes, fast_len),
        _ma_hma(closes, fast_len),
        _ma_vwma(closes, vol, fast_len),
        _calc_rma(closes, float(fast_len)),
        _ma_tema(closes, fast_len),
    ]
    s_mas = [
        _ma_sma(closes, slow_len),
        _ma_ema(closes, slow_len),
        _ma_wma(closes, slow_len),
        _ma_hma(closes, slow_len),
        _ma_vwma(closes, vol, slow_len),
        _calc_rma(closes, float(slow_len)),
        _ma_tema(closes, slow_len),
    ]
    fast_ma = np.mean(f_mas, axis=0)
    slow_ma = np.mean(s_mas, axis=0)

    # ATR(14) & ADX(14)
    prev_c = np.empty(n, dtype=np.float64)
    prev_c[0] = closes[0]
    prev_c[1:] = closes[:-1]
    tr = np.maximum(highs - lows, np.maximum(np.abs(highs - prev_c), np.abs(lows - prev_c)))
    atr14 = _calc_rma(tr, 14.0)

    up_move = np.diff(highs, prepend=highs[0])
    down_move = -np.diff(lows, prepend=lows[0])
    plus_dm = np.where((up_move > down_move) & (up_move > 0), up_move, 0.0)
    minus_dm = np.where((down_move > up_move) & (down_move > 0), down_move, 0.0)
    atr_safe = np.where(atr14 > 1e-9, atr14, 1e-9)
    plus_di = 100.0 * _calc_rma(plus_dm, 14.0) / atr_safe
    minus_di = 100.0 * _calc_rma(minus_dm, 14.0) / atr_safe
    di_sum = np.where((plus_di + minus_di) > 1e-9, plus_di + minus_di, 1e-9)
    dx = 100.0 * np.abs(plus_di - minus_di) / di_sum
    adx = _calc_rma(dx, 14.0)

    # RSI(14)
    delta = np.diff(closes, prepend=closes[0])
    gain = _calc_rma(np.where(delta > 0, delta, 0.0), 14.0)
    loss_r = _calc_rma(np.where(delta < 0, -delta, 0.0), 14.0)
    rs = gain / np.where(loss_r > 1e-9, loss_r, 1e-9)
    rsi = 100.0 - (100.0 / (1.0 + rs))

    # Session VWAP
    has_vol = float(np.sum(vol)) > 0
    tp = (highs + lows + closes) / 3.0
    vwap = np.empty(n, dtype=np.float64)
    cum_pv, cum_v = 0.0, 0.0
    last_day = None
    ist_dates: list[str | None] = [None] * n
    ist_hm: list[tuple[int, int] | None] = [None] * n
    for i in range(n):
        d_str = None
        if ts_vals and ts_vals[i] is not None:
            try:
                raw_ts = ts_vals[i]
                dt = datetime.fromtimestamp(float(raw_ts), tz=UTC) + _IST if isinstance(raw_ts, (int, float)) else pd.to_datetime(raw_ts).to_pydatetime()
                if dt.tzinfo is not None and not isinstance(raw_ts, (int, float)):
                    dt = dt.astimezone(UTC) + _IST
                d_str = dt.strftime("%Y-%m-%d")
                ist_hm[i] = (dt.hour, dt.minute)
            except Exception:
                pass
        ist_dates[i] = d_str
        if d_str != last_day:
            cum_pv, cum_v = 0.0, 0.0
            last_day = d_str
        vi = float(vol[i]) if vol[i] > 0 else 1.0
        cum_pv += float(tp[i]) * vi
        cum_v += vi
        vwap[i] = cum_pv / cum_v if cum_v > 0 else float(tp[i])

    signals: list[dict[str, Any]] = []
    last_bull_cross = -10000
    last_bear_cross = -10000
    daily_count = 0
    last_sig_bar = -100000
    last_dir = 0
    prev_buy_setup = False
    prev_sell_setup = False
    cur_day = None

    for i in range(max(slow_len, slope_bars) + 1, n):
        if ist_dates[i] is not None and ist_dates[i] != cur_day:
            daily_count = 0
            cur_day = ist_dates[i]

        bull_cross = fast_ma[i] > slow_ma[i] and fast_ma[i - 1] <= slow_ma[i - 1]
        bear_cross = fast_ma[i] < slow_ma[i] and fast_ma[i - 1] >= slow_ma[i - 1]
        if bull_cross:
            last_bull_cross = i
            last_dir = 0
        if bear_cross:
            last_bear_cross = i
            last_dir = 0

        bull_cross_valid = (i - last_bull_cross) <= 8
        bear_cross_valid = (i - last_bear_cross) <= 8

        fast_bull = sum(1 for m in f_mas if m[i] > m[i - slope_bars])
        fast_bear = sum(1 for m in f_mas if m[i] < m[i - slope_bars])
        slow_bull = sum(1 for m in s_mas if m[i] > m[i - slope_bars])
        slow_bear = sum(1 for m in s_mas if m[i] < m[i - slope_bars])
        bull_cons = fast_bull >= req_votes and slow_bull >= req_votes
        bear_cons = fast_bear >= req_votes and slow_bear >= req_votes

        price_bull = closes[i] > fast_ma[i] and closes[i] > slow_ma[i]
        price_bear = closes[i] < fast_ma[i] and closes[i] < slow_ma[i]
        vwap_bull = (not has_vol) or closes[i] > vwap[i]
        vwap_bear = (not has_vol) or closes[i] < vwap[i]
        adx_bull = adx[i] >= eff_adx and plus_di[i] > minus_di[i]
        adx_bear = adx[i] >= eff_adx and minus_di[i] > plus_di[i]
        rsi_bull = rsi[i] > 52.0
        rsi_bear = rsi[i] < 48.0

        bull_pb = lows[i] <= fast_ma[i] and closes[i] > fast_ma[i] and closes[i] > opens[i]
        bear_pb = highs[i] >= fast_ma[i] and closes[i] < fast_ma[i] and closes[i] < opens[i]

        rng = max(float(highs[i] - lows[i]), 0.05)
        body_pct = abs(float(closes[i] - opens[i])) / rng * 100.0
        candle_bull = closes[i] > opens[i] and body_pct >= 35.0 and closes[i] >= lows[i] + rng * 0.65
        candle_bear = closes[i] < opens[i] and body_pct >= 35.0 and closes[i] <= highs[i] - rng * 0.65

        sess_ok = True
        if ist_hm[i] is not None:
            hh, mm = ist_hm[i]
            mins = hh * 60 + mm
            sess_ok = 560 <= mins <= 910  # 09:20 - 15:10 IST

        buy_setup = bool(bull_cross_valid and bull_cons and price_bull and vwap_bull and adx_bull and rsi_bull and bull_pb and candle_bull and sess_ok)
        sell_setup = bool(bear_cross_valid and bear_cons and price_bear and vwap_bear and adx_bear and rsi_bear and bear_pb and candle_bear and sess_ok)

        cooldown_ok = (i - last_sig_bar) > 3
        daily_ok = daily_count < 3

        buy_sig = buy_setup and ((not prev_buy_setup) or cooldown_ok) and daily_ok and cooldown_ok and last_dir != 1
        sell_sig = sell_setup and ((not prev_sell_setup) or cooldown_ok) and daily_ok and cooldown_ok and last_dir != -1

        if buy_sig or sell_sig:
            side = 1 if buy_sig else -1
            entry = float(closes[i])
            risk = max(float(atr14[i]) * float(atr_mult), entry * 0.002)
            sl = entry - side * risk
            tgt = entry + side * risk * float(target_mult)
            signals.append({"i": i, "side": side, "entry": entry, "sl": sl, "t1": entry + side * risk, "t2": entry + side * risk * 2.0, "t3": entry + side * risk * 3.0, "target": tgt})
            daily_count += 1
            last_sig_bar = i
            last_dir = side

        prev_buy_setup = buy_setup
        prev_sell_setup = sell_setup

    return {"fast_ma": fast_ma, "slow_ma": slow_ma, "atr": atr14, "signals": signals}


def evaluate_sandeep_pro_v3(
    df: pd.DataFrame,
    symbol: str,
    exchange: str,
    tf: str,
    fast_len: int = 10,
    slow_len: int = 20,
    frequency: str = "Balanced",
    atr_mult: float = 1.8,
    target_mult: float = 2.0,
) -> dict[str, Any] | None:
    """Evaluate Sandeep Clean BUY SELL Confirmation Pro v3 for the Screener table."""
    if df is None or len(df) < 25:
        return None
    cols = {str(c).lower(): c for c in df.columns}
    if not {"open", "high", "low", "close"}.issubset(cols):
        return None
    work = df[[cols["open"], cols["high"], cols["low"], cols["close"]]].dropna()
    if len(work) < 25:
        return None
    ts_col = cols.get("timestamp")
    ts_vals = df.loc[work.index, ts_col].tolist() if ts_col is not None else (work.index.tolist() if isinstance(work.index, pd.DatetimeIndex) else None)
    vol_col = cols.get("volume")
    volumes = pd.to_numeric(df.loc[work.index, vol_col], errors="coerce").fillna(0).to_numpy(dtype=np.float64) if vol_col else None

    opens = work.iloc[:, 0].to_numpy(dtype=np.float64)
    highs = work.iloc[:, 1].to_numpy(dtype=np.float64)
    lows = work.iloc[:, 2].to_numpy(dtype=np.float64)
    closes = work.iloc[:, 3].to_numpy(dtype=np.float64)
    n = len(closes)

    out = compute_sandeep_pro_v3_signals(
        opens, highs, lows, closes, volumes, ts_vals,
        fast_len=fast_len, slow_len=slow_len, frequency=frequency, atr_mult=atr_mult, target_mult=target_mult,
    )
    sigs = out["signals"]
    fast_ma, slow_ma, atr14 = out["fast_ma"], out["slow_ma"], out["atr"]

    if sigs:
        last_s = sigs[-1]
        is_buy = last_s["side"] == 1
        entry_price = last_s["entry"]
        sl_price = last_s["sl"]
        target_price = last_s["target"]
        entry_idx = last_s["i"]
        fresh_signal = ("BUY" if is_buy else "SELL") if entry_idx == n - 1 else None
    else:
        is_buy = bool(fast_ma[-1] >= slow_ma[-1])
        entry_price = float(closes[-1])
        risk = max(float(atr14[-1]) * float(atr_mult), entry_price * 0.002)
        sl_price = entry_price - risk if is_buy else entry_price + risk
        target_price = entry_price + risk * float(target_mult) if is_buy else entry_price - risk * float(target_mult)
        entry_idx = n - 1
        fresh_signal = None

    trend = "BUY" if is_buy else "SELL"
    ltp = float(closes[-1])
    pnl = (ltp - entry_price) if is_buy else (entry_price - ltp)
    signal_gap = abs(ltp - float(fast_ma[-1]))
    gap_pct = (signal_gap / ltp * 100.0) if ltp > 0 else 999.0
    ready_for_trade = (fresh_signal is None) and (gap_pct <= READY_GAP_PCT)
    status = "FRESH BUY" if fresh_signal == "BUY" else ("FRESH SELL" if fresh_signal == "SELL" else ("READY -> SELL" if (ready_for_trade and is_buy) else ("READY -> BUY" if ready_for_trade else ("BUY ACTIVE" if is_buy else "SELL ACTIVE"))))
    breakout = "BREAK UP" if (fresh_signal == "BUY" or (is_buy and ltp >= target_price)) else ("BREAK DOWN" if (fresh_signal == "SELL" or ((not is_buy) and ltp <= target_price)) else "-")

    entry_time = "-"
    if ts_vals and 0 <= entry_idx < len(ts_vals) and ts_vals[entry_idx] is not None:
        try:
            rt = ts_vals[entry_idx]
            dt = datetime.fromtimestamp(float(rt), tz=UTC) + _IST if isinstance(rt, (int, float)) else pd.to_datetime(rt).to_pydatetime()
            if dt.tzinfo is not None and not isinstance(rt, (int, float)):
                dt = dt.astimezone(UTC) + _IST
            entry_time = dt.strftime("%d %b, %I:%M %p")
        except Exception:
            pass

    spark = [[round(float(opens[k]), 2), round(float(highs[k]), 2), round(float(lows[k]), 2), round(float(closes[k]), 2)] for k in range(max(0, n - 24), n)]
    return {
        "symbol": symbol,
        "exchange": exchange,
        "instrument_type": _OPT_MONEYNESS.get((symbol, exchange), "INDEX" if exchange.endswith("_INDEX") else ("OPT" if exchange in ("NFO", "BFO") else "EQUITY")),
        "sector": _sector_for(symbol, exchange),
        "tf": tf,
        "trend": trend,
        "status": status,
        "ready": ready_for_trade or (fresh_signal is not None),
        "fresh": fresh_signal,
        "breakout": breakout,
        "entry_time": entry_time,
        "ltp": round(ltp, 2),
        "change_pct": 0.0,
        "score": 85 if fresh_signal else (75 if ready_for_trade else 55),
        "spark": spark,
        "entry": round(entry_price, 2),
        "pnl": round(pnl, 2),
        "sl": round(sl_price, 2),
        "target": round(target_price, 2),
        "signal_gap": round(signal_gap, 2),
        "gap_pct": round(gap_pct, 2),
        "next_flip_label": "Slow MA",
        "next_flip_price": round(float(slow_ma[-1]), 2),
        "ha_candle": "GREEN" if closes[-1] >= opens[-1] else "RED",
    }


def _fetch_history_df(symbol: str, exchange: str, tf: str) -> pd.DataFrame | None:
    """Fetch OHLC history via Shoonya/OpenAlgo first, then Yahoo fallback for NSE stocks."""
    try:
        from market_lab import shoonya_bridge as SB

        auth_token, feed_token, broker = SB.get_session_credentials()
        if auth_token and broker:
            from services.history_service import get_history_with_auth

            now_utc = datetime.now(UTC)
            days = 30 if tf == "30m" else (15 if tf == "15m" else 5)
            start_d = (now_utc - timedelta(days=days)).strftime("%Y-%m-%d")
            end_d = now_utc.strftime("%Y-%m-%d")
            oa_tf = {"1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h"}.get(tf, "5m")
            with _SHOONYA_HIST_SEM:
                ok, payload, _ = get_history_with_auth(
                    auth_token=auth_token,
                    feed_token=feed_token,
                    broker=broker,
                    symbol=symbol,
                    exchange=exchange,
                    interval=oa_tf,
                    start_date=start_d,
                    end_date=end_d,
                )
            if ok and payload.get("status") == "success":
                rows = payload.get("data") or []
                if rows:
                    df = pd.DataFrame(rows)
                    if not df.empty:
                        return df
    except Exception as exc:
        logger.debug("Shoonya history failed for %s:%s (%s): %s", exchange, symbol, tf, exc)

    # Yahoo fallback for NSE stocks
    if exchange == "NSE":
        try:
            from market_lab.sm import market as M

            y_tf = tf if tf in ("5m", "15m", "30m") else ("5m" if tf in ("1m", "3m") else "15m")
            rng = "5d" if y_tf == "5m" else "1mo"
            url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}.NS?interval={y_tf}&range={rng}"
            d = M.get_json(url)["chart"]["result"][0]
            q = d["indicators"]["quote"][0]
            return pd.DataFrame(
                {k: q[k] for k in ("open", "high", "low", "close")},
                index=pd.to_datetime(d["timestamp"], unit="s", utc=True),
            ).dropna()
        except Exception as exc:
            logger.debug("Yahoo fallback failed for %s: %s", symbol, exc)

    return None


def _get_920_atm_strike(underlying: str, today_str: str) -> float | None:
    """Find today's 09:20 IST spot price and round to nearest strike step."""
    spot_map = {
        "NIFTY": ("NIFTY", "NSE_INDEX", 50.0),
        "BANKNIFTY": ("BANKNIFTY", "NSE_INDEX", 100.0),
        "SENSEX": ("SENSEX", "BSE_INDEX", 100.0),
    }
    if underlying not in spot_map:
        return None
    sym, exch, step = spot_map[underlying]
    try:
        # Fast path: check _HIST_CACHE before making a network call
        _load_hist_cache_once()
        with _HIST_LOCK:
            cached = _HIST_CACHE.get(f"{exch}:{sym}:5m")
            cached_bars = list(cached.get("bars") or []) if cached else []
        for b in cached_bars:
            if len(b) >= 5 and b[4] is not None:
                try:
                    raw_ts = b[4]
                    if isinstance(raw_ts, (int, float)):
                        dt = datetime.fromtimestamp(float(raw_ts), tz=UTC) + _IST
                    else:
                        dt = pd.to_datetime(raw_ts).to_pydatetime()
                        if dt.tzinfo is not None:
                            dt = dt.astimezone(UTC) + _IST
                    if dt.strftime("%Y-%m-%d") == today_str and (dt.hour, dt.minute) >= (9, 20):
                        px = float(b[3])
                        if px > 0:
                            return round(px / step) * step
                except Exception:
                    continue

        df = _fetch_history_df(sym, exch, "5m")
        if df is None or df.empty:
            return None
        cols = {str(c).lower(): c for c in df.columns}
        ts_col = cols.get("timestamp")
        close_col = cols.get("close")
        if not close_col:
            return None
        ts_series = df[ts_col] if ts_col else df.index
        for idx, raw_ts in enumerate(ts_series):
            try:
                if isinstance(raw_ts, (int, float)):
                    dt = datetime.fromtimestamp(float(raw_ts), tz=UTC) + _IST
                else:
                    dt = pd.to_datetime(raw_ts).to_pydatetime()
                    if dt.tzinfo is not None:
                        dt = dt.astimezone(UTC) + _IST
                if dt.strftime("%Y-%m-%d") == today_str and (dt.hour, dt.minute) >= (9, 20):
                    px = float(df.iloc[idx][close_col])
                    if px > 0:
                        return round(px / step) * step
            except Exception:
                continue
    except Exception as exc:
        logger.debug("9:20 ATM lookup failed for %s: %s", underlying, exc)
    return None


def _resolve_option_symbols(underlying: str, exchange: str) -> list[tuple[str, str]]:
    """Resolve ATM +/- 3 CE and PE option symbols, locked to today's 09:20 IST ATM."""
    now_ist = datetime.now(UTC) + _IST
    today_str = now_ist.strftime("%Y-%m-%d")
    after_920 = (now_ist.hour, now_ist.minute) >= (9, 20)
    ck = (underlying, exchange)
    if ck in _OPT_SYM_CACHE:
        cached_date, ts, syms = _OPT_SYM_CACHE[ck]
        if syms:
            if after_920 and cached_date == today_str:
                return syms
            if not after_920 and (time.time() - ts < 60):
                return syms
    try:
        from database.auth_db import get_first_available_api_key
        from market_lab.sm.feed import next_expiry
        from services.expiry_service import get_expiry_dates
        from services.option_chain_service import get_option_chain

        api_key = get_first_available_api_key()
        if not api_key:
            return []

        exp_fmt = None
        ok_exp, exp_payload, _ = get_expiry_dates(underlying, exchange, "options", api_key=api_key)
        if ok_exp and exp_payload.get("status") == "success":
            today_date = now_ist.date()
            for raw_exp in exp_payload.get("data") or []:
                try:
                    dt = datetime.strptime(raw_exp, "%d-%b-%y").date()
                    if dt >= today_date:
                        exp_fmt = dt.strftime("%d%b%y").upper()
                        break
                except ValueError:
                    continue

        if not exp_fmt:
            exp_iso = next_expiry(underlying)
            if not exp_iso:
                return []
            exp_fmt = datetime.strptime(exp_iso, "%Y-%m-%d").strftime("%d%b%y").upper()
        atm_920 = _get_920_atm_strike(underlying, today_str) if after_920 else None
        fetch_count = 15 if atm_920 is not None else 3
        ok, payload, _ = get_option_chain(
            underlying=underlying,
            exchange=exchange,
            expiry_date=exp_fmt,
            strike_count=fetch_count,
            api_key=api_key,
            with_quotes=False,
        )
        if not ok or payload.get("status") != "success":
            return []

        chain = payload.get("chain") or []
        step = 50.0 if underlying == "NIFTY" else 100.0
        atm_ref = atm_920 if atm_920 is not None else float(payload.get("atm_strike") or 0)
        if atm_920 is not None and chain:
            lo_k, hi_k = atm_920 - 3 * step, atm_920 + 3 * step
            filtered = [r for r in chain if lo_k <= float(r.get("strike") or 0) <= hi_k]
            if filtered:
                chain = filtered

        out: list[tuple[str, str]] = []
        for row in chain:
            strike = float(row.get("strike") or 0)
            steps_diff = int(round((strike - atm_ref) / step)) if atm_ref > 0 else 0
            for side in ("ce", "pe"):
                leg = row.get(side) or {}
                sym = leg.get("symbol")
                if sym:
                    out.append((sym, exchange))
                    if atm_ref > 0:
                        if steps_diff == 0:
                            tag = "ATM"
                        elif side == "ce":
                            tag = f"ITM {abs(steps_diff)}" if steps_diff < 0 else f"OTM {abs(steps_diff)}"
                        else:
                            tag = f"ITM {abs(steps_diff)}" if steps_diff > 0 else f"OTM {abs(steps_diff)}"
                        _OPT_MONEYNESS[(sym, exchange)] = f"{'CALL' if side == 'ce' else 'PUT'} {tag}"
        if out:
            _OPT_SYM_CACHE[ck] = (today_str, time.time(), out)
        return out
    except Exception as exc:
        logger.debug("Option symbol resolution failed for %s: %s", underlying, exc)
        return []


_HOLD_LOCK = threading.Lock()
_HOLD_FILE = Path(__file__).resolve().parent.parent / "market_lab" / "data" / "sp_hold_positions.json"


def _load_holds() -> dict[str, dict[str, Any]]:
    try:
        if _HOLD_FILE.exists():
            data = json.loads(_HOLD_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _save_holds(data: dict[str, dict[str, Any]]) -> None:
    try:
        _HOLD_FILE.parent.mkdir(parents=True, exist_ok=True)
        _HOLD_FILE.write_text(json.dumps(data), encoding="utf-8")
    except Exception as exc:
        logger.debug("Save holds failed: %s", exc)


def _is_index_option(sym: str, exch: str) -> bool:
    return exch in ("NFO", "BFO") and (sym.endswith("CE") or sym.endswith("PE")) and sym.startswith(("NIFTY", "BANKNIFTY", "SENSEX"))


def _parse_option_expiry_from_symbol(sym: str) -> Any:
    """Extract DDMMMYY expiry date from standard index option symbols like NIFTY29DEC2625950CE."""
    import re

    m = re.match(r"^(?:BANKNIFTY|MIDCPNIFTY|FINNIFTY|NIFTY|SENSEX)(\d{2}[A-Z]{3}\d{2})", sym.upper())
    if not m:
        return None
    try:
        return datetime.strptime(m.group(1), "%d%b%y").date()
    except ValueError:
        return None


def _prune_expired_holds(holds: dict[str, dict[str, Any]]) -> bool:
    """Remove expired option contracts from persisted holds. Returns True if modified."""
    if not holds:
        return False

    today_ist = (datetime.now(UTC) + _IST).date()
    db_expiries: dict[tuple[str, str], Any] = {}
    db_checked = False
    try:
        from database.symbol import SymToken

        syms = [str(v.get("symbol") or "") for v in holds.values() if v.get("symbol")]
        if syms:
            rows = SymToken.query.filter(
                SymToken.symbol.in_(syms),
                SymToken.exchange.in_(("NFO", "BFO")),
            ).all()
            db_checked = True
            for r in rows:
                if r.symbol and r.exchange and r.expiry:
                    try:
                        db_expiries[(r.exchange, r.symbol)] = datetime.strptime(
                            str(r.expiry).strip(), "%d-%b-%y"
                        ).date()
                    except ValueError:
                        pass
    except Exception as exc:
        logger.debug("Hold expiry DB check skipped: %s", exc)

    expired_keys: list[str] = []
    for k, entry in holds.items():
        sym = str(entry.get("symbol") or "")
        exch = str(entry.get("exchange") or "")
        if not sym or not exch:
            expired_keys.append(k)
            continue

        exp_d = db_expiries.get((exch, sym))
        if exp_d is None:
            exp_d = _parse_option_expiry_from_symbol(sym)

        if exp_d is not None and exp_d < today_ist:
            expired_keys.append(k)
        elif db_checked and (exch, sym) not in db_expiries and _is_index_option(sym, exch):
            # Contract no longer exists in active NFO/BFO master contracts
            expired_keys.append(k)

    for k in expired_keys:
        holds.pop(k, None)
    return bool(expired_keys)


def _sync_option_holds(universe: str, results: list[dict[str, Any]]) -> None:
    """Persist open NIFTY/BANKNIFTY/SENSEX option signals until their trend flips."""
    if universe not in ("nifty_options", "banknifty_options", "sensex_options", "hold_positions"):
        return
    with _HOLD_LOCK:
        holds = _load_holds()
        if _prune_expired_holds(holds):
            _save_holds(holds)
        changed = _prune_expired_holds(holds)
        now_ts = time.time()
        if universe in ("nifty_options", "banknifty_options", "sensex_options"):
            for item in results:
                sym, exch = str(item.get("symbol") or ""), str(item.get("exchange") or "")
                if not _is_index_option(sym, exch):
                    continue
                k = f"{exch}:{sym}"
                prev = holds.get(k)
                if prev is None or prev.get("trend") != item.get("trend"):
                    holds[k] = {
                        "symbol": sym,
                        "exchange": exch,
                        "trend": item.get("trend"),
                        "entry": item.get("entry"),
                        "entry_time": item.get("entry_time"),
                        "updated": now_ts,
                    }
                    changed = True
        elif universe == "hold_positions":
            for item in results:
                sym, exch = str(item.get("symbol") or ""), str(item.get("exchange") or "")
                k = f"{exch}:{sym}"
                prev = holds.get(k)
                if prev is not None and item.get("trend") != prev.get("trend"):
                    item["status"] = f"FLIPPED ({prev.get('trend')} -> {item.get('trend')})"
                    holds.pop(k, None)
                    changed = True
                elif prev is not None:
                    prev["updated"] = now_ts
                elif _is_index_option(sym, exch):
                    holds[k] = {
                        "symbol": sym,
                        "exchange": exch,
                        "trend": item.get("trend"),
                        "entry": item.get("entry"),
                        "entry_time": item.get("entry_time"),
                        "updated": now_ts,
                    }
                    changed = True
        if changed:
            _save_holds(holds)


def _hold_position_targets() -> list[tuple[str, str]]:
    """Return broker open positions plus persisted NIFTY/BANKNIFTY/SENSEX option holds."""
    seen: set[tuple[str, str]] = set()
    out: list[tuple[str, str]] = []
    try:
        from database.auth_db import get_auth_token_broker, get_first_available_api_key
        from services.positionbook_service import get_positionbook_with_auth

        api_key = get_first_available_api_key()
        if api_key:
            auth_token, feed_token, broker = get_auth_token_broker(api_key, include_feed_token=True)
            if auth_token and broker:
                ok, payload, _ = get_positionbook_with_auth(auth_token, feed_token, broker)
                if ok and payload.get("status") == "success":
                    for pos in payload.get("data") or []:
                        qty = int(float(pos.get("quantity") or pos.get("netqty") or 0))
                        sym = pos.get("symbol")
                        exch = pos.get("exchange")
                        if qty != 0 and sym and exch:
                            pair = (str(sym), str(exch))
                            if pair not in seen:
                                seen.add(pair)
                                out.append(pair)
    except Exception as exc:
        logger.debug("Hold positions lookup failed: %s", exc)

    with _HOLD_LOCK:
        holds = _load_holds()
        if _prune_expired_holds(holds):
            _save_holds(holds)
    for entry in holds.values():
        sym = entry.get("symbol")
        exch = entry.get("exchange")
        if sym and exch:
            pair = (str(sym), str(exch))
            if pair not in seen:
                seen.add(pair)
                out.append(pair)
    return out


def _commodity_targets() -> list[tuple[str, str]]:
    """Return nearest active MCX futures for Gold, Silver, Crude Oil, and Natural Gas."""
    try:
        from database.symbol import SymToken

        today_ist = (datetime.now(UTC) + _IST).date()
        bases = ("GOLD", "GOLDM", "SILVER", "SILVERM", "CRUDEOIL", "CRUDEOILM", "NATURALGAS", "NATGASMINI")
        rows = SymToken.query.filter(
            SymToken.exchange == "MCX",
            SymToken.name.in_(bases),
            SymToken.instrumenttype.in_(("FUT", "FUTCOM")),
        ).all()

        best: dict[str, tuple[Any, str]] = {}
        for r in rows:
            if not r.symbol or not r.expiry:
                continue
            try:
                exp_d = datetime.strptime(str(r.expiry).strip(), "%d-%b-%y").date()
            except ValueError:
                continue
            if exp_d < today_ist:
                continue
            prev = best.get(r.name)
            if prev is None or exp_d < prev[0]:
                best[r.name] = (exp_d, r.symbol)

        return [(best[b][1], "MCX") for b in bases if b in best]
    except Exception as exc:
        logger.debug("Commodity targets lookup failed: %s", exc)
        return []


def _universe_targets(universe: str) -> list[tuple[str, str]]:
    if universe == "index":
        return [
            ("NIFTY", "NSE_INDEX"),
            ("BANKNIFTY", "NSE_INDEX"),
            ("SENSEX", "BSE_INDEX"),
            ("INDIAVIX", "NSE_INDEX"),
            ("FINNIFTY", "NSE_INDEX"),
            ("MIDCPNIFTY", "NSE_INDEX"),
        ]
    if universe == "all":
        return [(s, "NSE") for s in NIFTY_STOCKS[:25]]
    if universe == "nifty_stocks":
        return [(s, "NSE") for s in NIFTY_STOCKS]
    if universe == "banknifty_stocks":
        return [(s, "NSE") for s in BANKNIFTY_STOCKS]
    if universe == "sensex":
        return [("SENSEX", "BSE_INDEX")]
    if universe == "midcap":
        return [(s, "NSE") for s in MIDCAP_STOCKS]
    if universe == "finnifty":
        return [(s, "NSE") for s in FINNIFTY_STOCKS]
    if universe == "commodity":
        return _commodity_targets()
    if universe == "nifty_options":
        return _resolve_option_symbols("NIFTY", "NFO")
    if universe == "banknifty_options":
        return _resolve_option_symbols("BANKNIFTY", "NFO")
    if universe == "sensex_options":
        return _resolve_option_symbols("SENSEX", "BFO")
    if universe == "hold_positions":
        return _hold_position_targets()
    return [("BANKNIFTY", "NSE_INDEX")] + [(s, "NSE") for s in BANKNIFTY_STOCKS]


def _dispatch_sp_alert(item: dict[str, Any]) -> None:
    """Send Telegram & WhatsApp alert for FRESH BUY/SELL or READY FOR TRADE."""
    now = time.time()
    key = (item["symbol"], item["status"])
    if now - _LAST_ALERT_TS.get(key, 0.0) < 900:  # 15-min cooldown
        return
    _LAST_ALERT_TS[key] = now

    msg = (
        f"*SP BOT Screener Alert*\n"
        f"Symbol: `{item['exchange']}:{item['symbol']}` ({item['tf']})\n"
        f"Status: *{item['status']}* | HA: `{item['ha_candle']}`\n"
        f"LTP: `Rs {item['ltp']}` | {item['next_flip_label']}: `Rs {item['next_flip_price']}`\n"
        f"SL: `Rs {item['sl']}` | TGT: `Rs {item['target']}` | Gap: `{item['gap_pct']}%`"
    )
    try:
        from services.telegram_alert_service import telegram_alert_service

        if getattr(telegram_alert_service, "enabled", False):
            telegram_alert_service.send_broadcast_alert(msg)
    except Exception as exc:
        logger.debug("SP Screener Telegram skip: %s", exc)

    try:
        from services.whatsapp_alert_service import whatsapp_alert_service

        if getattr(whatsapp_alert_service, "enabled", False):
            whatsapp_alert_service.send_broadcast_alert(msg)
    except Exception as exc:
        logger.debug("SP Screener WhatsApp skip: %s", exc)


def _fetch_live_ltps(targets: list[tuple[str, str]]) -> dict[tuple[str, str], float]:
    """Batch-fetch real-time LTPs via Shoonya/OpenAlgo multiquotes API."""
    if not targets:
        return {}
    try:
        from market_lab import shoonya_bridge as SB
        from services.quotes_service import get_multiquotes_with_auth

        auth_token, feed_token, broker = SB.get_session_credentials()
        if not auth_token or not broker:
            return {}

        ltps: dict[tuple[str, str], float] = {}
        req = [{"symbol": s, "exchange": e} for s, e in targets]
        for i in range(0, len(req), 40):
            ok, payload, _ = get_multiquotes_with_auth(
                auth_token, feed_token, broker, req[i : i + 40]
            )
            if not ok or payload.get("status") != "success":
                continue
            for item in payload.get("results") or []:
                if item.get("status") != "success":
                    continue
                d = item.get("data") or {}
                ltp = float(d.get("ltp") or 0)
                if ltp > 0:
                    ltps[(item.get("symbol", ""), item.get("exchange", ""))] = ltp
        return ltps
    except Exception as exc:
        logger.debug("SP Screener multiquotes skip: %s", exc)
        return {}


def _tf_seconds(tf: str) -> int:
    return {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600}.get(tf, 300)


def _load_hist_cache_once() -> None:
    global _HIST_LOADED
    if _HIST_LOADED:
        return
    with _HIST_LOCK:
        if _HIST_LOADED:
            return
        _HIST_LOADED = True
        try:
            if _HIST_CACHE_PATH.exists():
                raw = json.loads(_HIST_CACHE_PATH.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    _HIST_CACHE.update(raw)
        except Exception as exc:
            logger.debug("Could not load sp_history_cache.json: %s", exc)


def _save_hist_cache() -> None:
    try:
        _HIST_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        with _HIST_LOCK:
            items_copy = {k: dict(v) for k, v in _HIST_CACHE.items()}
        snapshot = json.dumps(items_copy)
        _HIST_CACHE_PATH.write_text(snapshot, encoding="utf-8")
    except Exception as exc:
        logger.debug("Could not save sp_history_cache.json: %s", exc)


def _schedule_hist_save() -> None:
    """Debounce 5MB cache writes so batch refreshes write to disk only once."""
    global _SAVE_TIMER
    with _SAVE_LOCK:
        if _SAVE_TIMER is not None:
            _SAVE_TIMER.cancel()
        _SAVE_TIMER = threading.Timer(3.0, _save_hist_cache)
        _SAVE_TIMER.daemon = True
        _SAVE_TIMER.start()


def _df_to_bars(df: pd.DataFrame) -> list[list[Any]]:
    cols = {str(c).lower(): c for c in df.columns}
    if not {"open", "high", "low", "close"}.issubset(cols):
        return []
    sub = df[[cols["open"], cols["high"], cols["low"], cols["close"]]].dropna().tail(500)
    ts_col = cols.get("timestamp")
    if ts_col is not None:
        ts_list = df.loc[sub.index, ts_col].tolist()
    elif isinstance(sub.index, pd.DatetimeIndex):
        ts_list = [int(t.timestamp()) for t in sub.index]
    else:
        ts_list = [None] * len(sub)
    return [
        [float(r[0]), float(r[1]), float(r[2]), float(r[3]), ts_list[idx]]
        for idx, r in enumerate(sub.to_numpy())
    ]


def _bg_refresh_key(sym: str, exch: str, tf: str, cur_bucket: int, key: str) -> None:
    """Refresh stale candle-bucket history in background without blocking UI."""
    try:
        df = _fetch_history_df(sym, exch, tf)
        if df is not None:
            bars = _df_to_bars(df)
            if len(bars) >= 5:
                with _HIST_LOCK:
                    _HIST_CACHE[key] = {"v": 2, "bucket": cur_bucket, "bars": bars}
                _CACHE.clear()
                _schedule_hist_save()
    except Exception:
        pass
    finally:
        with _HIST_LOCK:
            _REFRESHING_KEYS.discard(key)


def _get_cached_bars(sym: str, exch: str, tf: str, force: bool = False) -> tuple[list[list[float]] | None, bool]:
    """Return (bars, from_cache) instantly from cache, refreshing stale buckets in background."""
    _load_hist_cache_once()
    now_ts = time.time()
    cur_bucket = int(now_ts) // _tf_seconds(tf)
    key = f"{exch}:{sym}:{tf}"

    if not force:
        stale_needs_refresh = False
        cached_bars: list[list[float]] | None = None
        with _HIST_LOCK:
            entry = _HIST_CACHE.get(key)
            if entry and entry.get("v") == 2 and len(entry.get("bars") or []) >= 5:
                cached_bars = [list(b) for b in entry["bars"]]
                if entry.get("bucket") != cur_bucket and key not in _REFRESHING_KEYS:
                    _REFRESHING_KEYS.add(key)
                    stale_needs_refresh = True
        if stale_needs_refresh:
            _BG_REFRESH_POOL.submit(_bg_refresh_key, sym, exch, tf, cur_bucket, key)
        if cached_bars is not None:
            return cached_bars, True

    df = _fetch_history_df(sym, exch, tf)
    if df is None:
        return None, False
    bars = _df_to_bars(df)
    if len(bars) < 5:
        return None, False

    with _HIST_LOCK:
        _HIST_CACHE[key] = {
            "v": 2,
            "bucket": cur_bucket,
            "bars": bars,
        }
    return bars, False


def _apply_live_tick_to_bars(sym: str, exch: str, tf: str, bars: list[list[float]], live_ltp: float | None) -> pd.DataFrame:
    """Update cached bars with live Shoonya LTP (appending a new candle on TF boundary)."""
    if live_ltp and live_ltp > 0 and bars:
        key = f"{exch}:{sym}:{tf}"
        cur_bucket = int(time.time()) // _tf_seconds(tf)
        ltp_f = float(live_ltp)
        with _HIST_LOCK:
            entry = _HIST_CACHE.get(key)
            last_bucket = int(entry.get("bucket", cur_bucket)) if entry else cur_bucket
            if cur_bucket > last_bucket:
                bars.append([ltp_f, ltp_f, ltp_f, ltp_f, int(time.time())])
                if len(bars) > 500:
                    bars = bars[-500:]
                if entry is not None:
                    entry["bucket"] = cur_bucket
                    entry["bars"] = [list(b) for b in bars]
            else:
                last = bars[-1]
                last[1] = max(float(last[1]), ltp_f)
                last[2] = min(float(last[2]), ltp_f)
                last[3] = ltp_f
                if entry is not None and entry.get("bars"):
                    entry["bars"][-1] = list(last)

    if bars and len(bars[0]) >= 5:
        return pd.DataFrame(bars, columns=["open", "high", "low", "close", "timestamp"])
    return pd.DataFrame([b[:4] for b in bars], columns=["open", "high", "low", "close"])


def scan_universe(
    universe: str = "banknifty_stocks",
    tf: str = "5m",
    force: bool = False,
    with_quotes: bool = True,
    atr_mult: float | None = None,
    atr_period: float | None = None,
    target_mult: float | None = None,
    strategy: str = "sp_bot",
    fast_len: int = 10,
    slow_len: int = 20,
    frequency: str = "Balanced",
    ai_confluence: bool = False,
) -> dict[str, Any]:
    """Scan only the active universe using cached history + optional live multiquotes."""
    global _ACTIVE_TARGET
    _ACTIVE_TARGET = (universe, tf)

    cache_key = (universe, tf, atr_mult, atr_period, target_mult, strategy, fast_len, slow_len, frequency, ai_confluence)
    if not force and cache_key in _CACHE:
        ts, cached = _CACHE[cache_key]
        if time.time() - ts < 2:
            return cached

    raw_targets = _universe_targets(universe)
    seen_targets: set[tuple[str, str]] = set()
    targets: list[tuple[str, str]] = []
    for sym, exch in raw_targets:
        key_pair = (str(sym).strip().upper(), str(exch).strip().upper())
        if key_pair[0] and key_pair not in seen_targets:
            seen_targets.add(key_pair)
            targets.append((str(sym).strip(), str(exch).strip()))

    results: list[dict[str, Any]] = []
    seen_results: set[tuple[str, str]] = set()
    fetched_new = False
    cached_hits = 0
    live_ltps: dict[tuple[str, str], float] = {}

    if targets:
        ltp_fut = _LTP_POOL.submit(_fetch_live_ltps, targets) if with_quotes else None
        bar_futs = {
            _SCAN_POOL.submit(_get_cached_bars, sym, exch, tf, force): (sym, exch)
            for sym, exch in targets
        }
        if ltp_fut is not None:
            try:
                live_ltps = ltp_fut.result(timeout=4)
            except Exception:
                live_ltps = {}

        for fut in as_completed(bar_futs):
            sym, exch = bar_futs[fut]
            try:
                bars, from_cache = fut.result()
                if not bars:
                    continue
                df = _apply_live_tick_to_bars(sym, exch, tf, bars, live_ltps.get((sym, exch)))
                is_opt = exch in ("NFO", "BFO")
                is_idx = exch.endswith("_INDEX")
                if strategy == "sandeep_v3":
                    res = evaluate_sandeep_pro_v3(
                        df,
                        sym,
                        exch,
                        tf,
                        fast_len=fast_len,
                        slow_len=slow_len,
                        frequency=frequency,
                        atr_mult=atr_mult if atr_mult is not None else 1.8,
                        target_mult=target_mult if target_mult is not None else 2.0,
                    )
                else:
                    res = evaluate_sp_bot(
                        df,
                        sym,
                        exch,
                        tf,
                        atr_mult=atr_mult if atr_mult is not None else (OPT_ATR_MULT if is_opt else (IDX_ATR_MULT if is_idx else DEFAULT_ATR_MULT)),
                        atr_period=atr_period if atr_period is not None else (OPT_ATR_PERIOD if is_opt else (IDX_ATR_PERIOD if is_idx else DEFAULT_ATR_PERIOD)),
                        target_mult=target_mult if target_mult is not None else (OPT_TARGET_MULT if is_opt else (IDX_TARGET_MULT if is_idx else DEFAULT_TARGET_MULT)),
                        linreg_len=OPT_LINREG_LEN if is_opt else 0,
                    )
                if res:
                    rk = (res["symbol"].upper(), res["exchange"].upper())
                    if rk not in seen_results:
                        seen_results.add(rk)
                        results.append(res)
                    if from_cache:
                        cached_hits += 1
                    else:
                        fetched_new = True
            except Exception:
                pass

    if fetched_new:
        _schedule_hist_save()

    # Sort: FRESH signals first, then READY FOR TRADE, then smallest gap_pct
    def _rank(r: dict[str, Any]) -> tuple[int, float]:
        if r["fresh"]:
            return (0, r["gap_pct"])
        if r["ready"]:
            return (1, r["gap_pct"])
        return (2, r["gap_pct"])

    results.sort(key=_rank)
    _sync_option_holds(universe, results)

    if _ALERTS_ENABLED:
        for item in results:
            if item["fresh"] or item["ready"]:
                _dispatch_sp_alert(item)

    with _HIST_LOCK:
        is_refreshing = any(f"{e}:{s}:{tf}" in _REFRESHING_KEYS for s, e in targets)

    ist_now = (datetime.now(UTC) + _IST).strftime("%H:%M:%S")
    payload = {
        "universe": universe,
        "tf": tf,
        "updated_ist": ist_now,
        "alerts_enabled": _ALERTS_ENABLED,
        "cached_count": cached_hits,
        "live_quotes": len(live_ltps),
        "refreshing": is_refreshing,
        "total": len(results),
        "ready_count": sum(1 for r in results if r["ready"]),
        "buy_count": sum(1 for r in results if r["trend"] == "BUY"),
        "sell_count": sum(1 for r in results if r["trend"] == "SELL"),
        "items": results,
    }
    _CACHE[cache_key] = (time.time(), payload)
    return payload


def alerts_enabled() -> bool:
    return _ALERTS_ENABLED


def set_alerts_enabled(enabled: bool) -> bool:
    global _ALERTS_ENABLED
    _ALERTS_ENABLED = bool(enabled)
    if _ALERTS_ENABLED:
        ensure_background_scanner()
    return _ALERTS_ENABLED


def send_test_alert() -> dict[str, Any]:
    """Dispatch a test SP Screener alert to verify Telegram/WhatsApp delivery."""
    sample = {
        "symbol": "NIFTY",
        "exchange": "NSE_INDEX",
        "tf": "5m",
        "status": "READY -> BUY",
        "ha_candle": "GREEN",
        "ltp": 25871.0,
        "next_flip_label": "Next BUY",
        "next_flip_price": 25904.23,
        "sl": 25904.23,
        "target": 25770.0,
        "gap_pct": 0.13,
    }
    _LAST_ALERT_TS.pop((sample["symbol"], sample["status"]), None)
    _dispatch_sp_alert(sample)
    return {"sent": True, "sample": sample}


def ensure_background_scanner() -> None:
    """Start background SP Screener loop once when alerts are turned ON."""
    global _BG_STARTED
    if _BG_STARTED:
        return
    with _LOCK:
        if _BG_STARTED:
            return
        _BG_STARTED = True

        def _loop() -> None:
            while True:
                if _ALERTS_ENABLED:
                    univ, active_tf = _ACTIVE_TARGET
                    try:
                        scan_universe(univ, tf=active_tf, force=False)
                    except Exception as exc:
                        logger.debug("SP Screener bg scan error (%s): %s", univ, exc)
                time.sleep(10)

        threading.Thread(target=_loop, daemon=True).start()
