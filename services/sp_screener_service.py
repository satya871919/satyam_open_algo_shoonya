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

_LOCK = threading.Lock()
_HIST_LOCK = threading.Lock()
_SHOONYA_HIST_SEM = threading.Semaphore(2)
_ALERTS_ENABLED = False
_BG_STARTED = False
_ACTIVE_TARGET: tuple[str, str] = ("banknifty_stocks", "5m")
_LAST_ALERT_TS: dict[tuple[str, str], float] = {}
_CACHE: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
_OPT_SYM_CACHE: dict[tuple[str, str], tuple[float, list[tuple[str, str]]]] = {}
_HIST_CACHE: dict[str, dict[str, Any]] = {}
_HIST_LOADED = False
_HIST_CACHE_PATH = Path(__file__).resolve().parent.parent / "market_lab" / "data" / "sp_history_cache.json"

# SP BOT defaults matching sp_bot_strategy
DEFAULT_ATR_MULT = 1.75
DEFAULT_ATR_PERIOD = 10.0
DEFAULT_TARGET_MULT = 2.0
READY_GAP_PCT = 0.35  # <= 0.35% distance to ATR tstop line => READY FOR TRADE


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

    # 2. HA ohlc4 source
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

    # 4. Trailing stop & crossovers
    t_stop = np.empty(n, dtype=np.float64)
    t_stop[0] = src[0]
    last_sig = "BUY" if src[0] >= t_stop[0] else "SELL"
    entry_price = float(closes[0])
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
            entry_price = float(closes[i])
            entry_idx = i
        if i == n - 1:
            fresh_signal = sig

    ltp = float(closes[-1])
    curr_tstop = float(t_stop[-1])
    curr_src = float(src[-1])
    is_buy = curr_src > curr_tstop
    trend = "BUY" if is_buy else "SELL"

    # If no crossover occurred in window, anchor entry to trend
    if last_sig != trend:
        last_sig = trend

    diff = abs(entry_price - curr_tstop) * target_mult
    target_price = (entry_price + diff) if is_buy else (entry_price - diff)
    pnl = (ltp - entry_price) if is_buy else (entry_price - ltp)
    signal_gap = abs(ltp - curr_tstop)
    gap_pct = (signal_gap / ltp * 100.0) if ltp > 0 else 999.0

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
    elif exchange in ("NFO", "BFO") and symbol.endswith("CE"):
        inst_type = "CALL"
    elif exchange in ("NFO", "BFO") and symbol.endswith("PE"):
        inst_type = "PUT"
    else:
        inst_type = "EQUITY"

    if fresh_signal == "BUY" or (is_buy and ltp >= target_price):
        breakout = "BREAK UP"
    elif fresh_signal == "SELL" or (not is_buy and ltp <= target_price):
        breakout = "BREAK DOWN"
    else:
        breakout = "-"

    return {
        "symbol": symbol,
        "exchange": exchange,
        "instrument_type": inst_type,
        "tf": tf,
        "trend": trend,
        "status": status,
        "ready": ready_for_trade or (fresh_signal is not None),
        "fresh": fresh_signal,
        "breakout": breakout,
        "entry_time": entry_time,
        "ltp": round(ltp, 2),
        "entry": round(entry_price, 2),
        "pnl": round(pnl, 2),
        "sl": round(curr_tstop, 2),
        "target": round(target_price, 2),
        "signal_gap": round(signal_gap, 2),
        "gap_pct": round(gap_pct, 2),
        "next_flip_label": next_flip_label,
        "next_flip_price": round(curr_tstop, 2),
        "ha_candle": "GREEN" if ha_close[-1] >= ha_open[-1] else "RED",
    }


def _fetch_history_df(symbol: str, exchange: str, tf: str) -> pd.DataFrame | None:
    """Fetch OHLC history via Shoonya/OpenAlgo first, then Yahoo fallback for NSE stocks."""
    try:
        from market_lab import shoonya_bridge as SB

        auth_token, feed_token, broker = SB.get_session_credentials()
        if auth_token and broker:
            from services.history_service import get_history_with_auth

            now_utc = datetime.now(UTC)
            days = 5 if tf in ("1m", "3m", "5m") else 15
            start_d = (now_utc - timedelta(days=days)).strftime("%Y-%m-%d")
            end_d = now_utc.strftime("%Y-%m-%d")
            oa_tf = {"1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "1h": "1h"}.get(tf, "5m")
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

            y_tf = "5m" if tf in ("1m", "3m", "5m") else "15m"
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


def _resolve_option_symbols(underlying: str, exchange: str) -> list[tuple[str, str]]:
    """Resolve ATM +/- 2 CE and PE option symbols using OpenAlgo's option_chain_service (cached 60s)."""
    ck = (underlying, exchange)
    if ck in _OPT_SYM_CACHE:
        ts, syms = _OPT_SYM_CACHE[ck]
        if time.time() - ts < 60 and syms:
            return syms
    try:
        from database.auth_db import get_first_available_api_key
        from market_lab.sm.feed import next_expiry
        from services.option_chain_service import get_option_chain

        api_key = get_first_available_api_key()
        if not api_key:
            return []

        exp_iso = next_expiry(underlying)
        if not exp_iso:
            return []
        exp_fmt = datetime.strptime(exp_iso, "%Y-%m-%d").strftime("%d%b%y").upper()
        ok, payload, _ = get_option_chain(
            underlying=underlying,
            exchange=exchange,
            expiry_date=exp_fmt,
            strike_count=5,
            api_key=api_key,
            with_quotes=False,
        )
        if not ok or payload.get("status") != "success":
            return []

        out: list[tuple[str, str]] = []
        for row in payload.get("chain") or []:
            for side in ("ce", "pe"):
                leg = row.get(side) or {}
                sym = leg.get("symbol")
                if sym:
                    out.append((sym, exchange))
        if out:
            _OPT_SYM_CACHE[ck] = (time.time(), out)
        return out
    except Exception as exc:
        logger.debug("Option symbol resolution failed for %s: %s", underlying, exc)
        return []


def _hold_position_targets() -> list[tuple[str, str]]:
    """Return currently open positions from OpenAlgo positionbook."""
    try:
        from database.auth_db import get_auth_token_broker, get_first_available_api_key
        from services.positionbook_service import get_positionbook_with_auth

        api_key = get_first_available_api_key()
        if not api_key:
            return []
        auth_token, feed_token, broker = get_auth_token_broker(api_key, include_feed_token=True)
        if not auth_token or not broker:
            return []
        ok, payload, _ = get_positionbook_with_auth(auth_token, feed_token, broker)
        if not ok or payload.get("status") != "success":
            return []
        out: list[tuple[str, str]] = []
        for pos in payload.get("data") or []:
            qty = int(float(pos.get("quantity") or pos.get("netqty") or 0))
            sym = pos.get("symbol")
            exch = pos.get("exchange")
            if qty != 0 and sym and exch:
                out.append((str(sym), str(exch)))
        return out
    except Exception as exc:
        logger.debug("Hold positions lookup failed: %s", exc)
        return []


def _commodity_targets() -> list[tuple[str, str]]:
    """Return nearest active MCX futures for GOLDM, SILVERM, CRUDEOILM, NATURALGAS."""
    try:
        from database.symbol import SymToken

        out: list[tuple[str, str]] = []
        for base in ("GOLDM", "SILVERM", "CRUDEOILM", "NATURALGAS"):
            row = (
                SymToken.query.filter(
                    SymToken.exchange == "MCX",
                    SymToken.name == base,
                    SymToken.instrumenttype == "FUTCOM",
                )
                .order_by(SymToken.expiry.asc())
                .first()
            )
            if row and row.symbol:
                out.append((row.symbol, "MCX"))
        return out
    except Exception as exc:
        logger.debug("Commodity targets lookup failed: %s", exc)
        return []


def _universe_targets(universe: str) -> list[tuple[str, str]]:
    if universe == "all":
        return [("NIFTY", "NSE_INDEX"), ("BANKNIFTY", "NSE_INDEX")] + [(s, "NSE") for s in NIFTY_STOCKS[:25]]
    if universe == "nifty_stocks":
        return [("NIFTY", "NSE_INDEX")] + [(s, "NSE") for s in NIFTY_STOCKS[:30]]
    if universe == "banknifty_stocks":
        return [("BANKNIFTY", "NSE_INDEX")] + [(s, "NSE") for s in BANKNIFTY_STOCKS]
    if universe == "sensex":
        return [("SENSEX", "BSE_INDEX")]
    if universe == "midcap":
        return [("MIDCPNIFTY", "NSE_INDEX")]
    if universe == "finnifty":
        return [("FINNIFTY", "NSE_INDEX")]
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
    return {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "1h": 3600}.get(tf, 300)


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
            snapshot = json.dumps(_HIST_CACHE)
        _HIST_CACHE_PATH.write_text(snapshot, encoding="utf-8")
    except Exception as exc:
        logger.debug("Could not save sp_history_cache.json: %s", exc)


def _df_to_bars(df: pd.DataFrame) -> list[list[Any]]:
    cols = {str(c).lower(): c for c in df.columns}
    if not {"open", "high", "low", "close"}.issubset(cols):
        return []
    sub = df[[cols["open"], cols["high"], cols["low"], cols["close"]]].dropna().tail(200)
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


def _get_cached_bars(sym: str, exch: str, tf: str, force: bool = False) -> tuple[list[list[float]] | None, bool]:
    """Return (bars, from_cache) using persistent daily history cache unless force=True."""
    _load_hist_cache_once()
    today_ist = (datetime.now(UTC) + _IST).strftime("%Y-%m-%d")
    key = f"{exch}:{sym}:{tf}"

    if not force:
        with _HIST_LOCK:
            entry = _HIST_CACHE.get(key)
            if entry and entry.get("date") == today_ist and len(entry.get("bars") or []) >= 5:
                return [list(b) for b in entry["bars"]], True

    df = _fetch_history_df(sym, exch, tf)
    if df is None:
        return None, False
    bars = _df_to_bars(df)
    if len(bars) < 5:
        return None, False

    cur_bucket = int(time.time()) // _tf_seconds(tf)
    with _HIST_LOCK:
        _HIST_CACHE[key] = {
            "date": today_ist,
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
                if len(bars) > 200:
                    bars = bars[-200:]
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


def scan_universe(universe: str = "banknifty_stocks", tf: str = "5m", force: bool = False) -> dict[str, Any]:
    """Scan only the active universe using cached history + live Shoonya multiquotes."""
    global _ACTIVE_TARGET
    _ACTIVE_TARGET = (universe, tf)

    cache_key = (universe, tf)
    if not force and cache_key in _CACHE:
        ts, cached = _CACHE[cache_key]
        if time.time() - ts < 1:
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
        with ThreadPoolExecutor(max_workers=7) as pool:
            ltp_fut = pool.submit(_fetch_live_ltps, targets)
            bar_futs = {
                pool.submit(_get_cached_bars, sym, exch, tf, force): (sym, exch)
                for sym, exch in targets
            }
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
                    res = evaluate_sp_bot(df, sym, exch, tf)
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
        threading.Thread(target=_save_hist_cache, daemon=True).start()

    # Sort: FRESH signals first, then READY FOR TRADE, then smallest gap_pct
    def _rank(r: dict[str, Any]) -> tuple[int, float]:
        if r["fresh"]:
            return (0, r["gap_pct"])
        if r["ready"]:
            return (1, r["gap_pct"])
        return (2, r["gap_pct"])

    results.sort(key=_rank)

    if _ALERTS_ENABLED:
        for item in results:
            if item["fresh"] or item["ready"]:
                _dispatch_sp_alert(item)

    ist_now = (datetime.now(UTC) + _IST).strftime("%H:%M:%S")
    payload = {
        "universe": universe,
        "tf": tf,
        "updated_ist": ist_now,
        "alerts_enabled": _ALERTS_ENABLED,
        "cached_count": cached_hits,
        "live_quotes": len(live_ltps),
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
