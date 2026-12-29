"""
OI Profile Service
Combines futures candlestick data with options Open Interest profile.

Three panels:
  1. Futures OHLC candles (intraday, user-selected interval)
  2. Current OI butterfly (CE right, PE left per strike)
  3. Daily OI change butterfly (CE change right, PE change left)

Current OI is fetched efficiently via option chain (multiquotes).
Daily OI change is computed from daily history (parallel execution).
"""

import copy
import hashlib
import threading
import time
from datetime import datetime, timedelta
from typing import Any

import pytz

from database.token_db_enhanced import fno_search_symbols
from services.history_service import get_history
from services.option_chain_service import get_option_chain
from services.strategy_chart_service import (
    _cap_last_n_trading_dates,
    _resolve_trading_window,
)
from utils import runtime
from utils.constants import CRYPTO_EXCHANGES, INSTRUMENT_PERPFUT
from utils.logging import get_logger

logger = get_logger(__name__)

#: Longest one OI Profile request spends fetching previous-day OI under the
#: gthread worker, in seconds. A 20-strike chain is up to 82 contracts, and
#: broker history requests are paced at about three a second, so a complete
#: fetch normally takes 30 to 40 seconds and fits. What the budget cuts short
#: is the case that ran for minutes: repeated broker refusals, each followed by
#: a backoff, while the request holds one of the gthread worker's fixed pool of
#: threads. Under eventlet and the development server there is no budget.
GTHREAD_OI_CHANGE_BUDGET_SECONDS = 60.0


def _oi_change_deadline() -> float | None:
    """Return the time.monotonic() deadline for the daily OI fetch, or None."""
    if not runtime.gthread_active():
        return None
    return time.monotonic() + GTHREAD_OI_CHANGE_BUDGET_SECONDS


def _oi_change_note(loaded: int, requested: int) -> str:
    """The sentence shown when the daily OI change covers only some contracts."""
    return (
        f"Loading the previous day's OI took too long, so the daily OI change is "
        f"shown for {loaded} of {requested} option contracts. Refresh in a minute "
        f"to load the rest."
    )


# Index symbols that need special exchange for quotes
NSE_INDEX_SYMBOLS = {
    "NIFTY",
    "BANKNIFTY",
    "FINNIFTY",
    "MIDCPNIFTY",
    "NIFTYNXT50",
}

BSE_INDEX_SYMBOLS = {"SENSEX", "BANKEX", "SENSEX50"}

_OI_PROFILE_LOCK = threading.Lock()
_OI_PROFILE_CACHE: dict[tuple, tuple[float, float, dict[str, Any], int]] = {}
_OI_PROFILE_INFLIGHT: dict[tuple, threading.Event] = {}
_FYERS_OC_BACKOFF_UNTIL = 0.0
_FYERS_EXPIRY_LOCK = threading.Lock()
_FYERS_EXPIRY_CACHE: dict[tuple[str, str], tuple[str, float]] = {}
_FYERS_EXPIRY_TTL_SEC = 1800.0


def _oi_profile_ttl_sec(now_ist: datetime) -> float:
    """Short TTL during IST market hours; longer TTL when market is closed."""
    if now_ist.weekday() < 5 and (9, 0) <= (now_ist.hour, now_ist.minute) <= (23, 30):
        return 30.0
    return 300.0


def _find_futures_symbol(
    underlying: str, exchange: str, expiry_date: str, api_key: str
) -> dict | None:
    """
    Find the futures contract matching the underlying and expiry.

    Returns dict with 'symbol' and 'exchange' keys, or None.
    """
    try:
        # Convert DDMMMYY to DD-MMM-YY for database lookup
        expiry_formatted = f"{expiry_date[:2]}-{expiry_date[2:5]}-{expiry_date[5:]}".upper()

        # Search for futures contract matching this expiry
        # For crypto exchanges, perpetuals (PERPFUT) serve as the underlying
        if exchange.upper() in CRYPTO_EXCHANGES:
            _perp = fno_search_symbols(
                query=f"{underlying}USDFUT",
                exchange=exchange,
                instrumenttype=INSTRUMENT_PERPFUT,
                limit=1,
            )
            if not _perp:
                return None
            futures = [{"symbol": _perp[0]["symbol"], "exchange": _perp[0]["exchange"]}]
        else:
            futures = fno_search_symbols(
                underlying=underlying,
                exchange=exchange,
                instrumenttype="FUT",
                expiry=expiry_formatted,
                limit=1,
            )

        if not futures:
            # Try without expiry filter to get nearest futures
            if exchange.upper() in CRYPTO_EXCHANGES:
                logger.warning(f"No perpetual contracts found for {underlying} on {exchange}")
                return None
            futures = fno_search_symbols(
                underlying=underlying,
                exchange=exchange,
                instrumenttype="FUT",
                limit=10,
            )
            if not futures:
                logger.warning(f"No futures contracts found for {underlying} on {exchange}")
                return None

            # Sort by expiry to get nearest
            def parse_expiry(exp_str: str) -> datetime:
                try:
                    return datetime.strptime(exp_str, "%d-%b-%y")
                except (ValueError, TypeError):
                    return datetime.max

            futures.sort(key=lambda f: parse_expiry(f.get("expiry", "")))

        return {"symbol": futures[0]["symbol"], "exchange": futures[0]["exchange"]}
    except Exception as e:
        logger.warning(f"Error finding futures symbol: {e}")
        return None


def _fetch_daily_oi_changes(
    option_symbols: list[dict],
    options_exchange: str,
    api_key: str,
    deadline: float | None = None,
) -> dict[str, float]:
    """
    Fetch daily history for options and return previous day's OI.

    Uses sequential batch processing with rate-limit handling to avoid
    broker 429 errors. Processes symbols in batches with delays between
    batches and retries individual failures with exponential backoff.

    Args:
        option_symbols: List of dicts with 'symbol' key
        options_exchange: Exchange for options (NFO, BFO)
        api_key: OpenAlgo API key
        deadline: A time.monotonic() value after which no further symbol is
            fetched and no retry is waited for, or None for no limit. A symbol
            not fetched in time is left out of the result rather than given
            a previous OI of zero.

    Returns:
        Dict mapping symbol -> previous_day_oi
    """
    end = datetime.now().strftime("%Y-%m-%d")
    start = (datetime.now() - timedelta(days=14)).strftime("%Y-%m-%d")

    results = {}

    # Only fetch for symbols with non-zero current OI
    symbols_to_fetch = [s["symbol"] for s in option_symbols if s.get("oi", 0) > 0]

    if not symbols_to_fetch:
        return results

    BATCH_SIZE = 5
    BATCH_DELAY = 0.5  # seconds between batches
    MAX_RETRIES = 2
    RETRY_BASE_DELAY = 1.0  # seconds, doubles each retry

    def out_of_time(wait: float = 0.0) -> bool:
        return deadline is not None and time.monotonic() + wait >= deadline

    def fetch_one_with_retry(symbol: str) -> tuple[str, float | None]:
        for attempt in range(MAX_RETRIES + 1):
            try:
                success, resp, status_code = get_history(
                    symbol=symbol,
                    exchange=options_exchange,
                    interval="D",
                    start_date=start,
                    end_date=end,
                    api_key=api_key,
                )
                if success and resp.get("data"):
                    data = resp["data"]
                    if len(data) >= 2:
                        prev_oi = float(data[-2].get("oi", 0) or 0)
                        if prev_oi > 0:
                            return symbol, prev_oi
                    return symbol, None

                # Rate limited - retry with backoff
                if status_code == 429 and attempt < MAX_RETRIES:
                    delay = RETRY_BASE_DELAY * (2**attempt)
                    if out_of_time(delay):
                        return symbol, None
                    logger.warning(
                        f"Rate limited fetching {symbol}, retry {attempt + 1} after {delay}s"
                    )
                    time.sleep(delay)
                    continue

                return symbol, 0.0
            except Exception as e:
                if attempt < MAX_RETRIES and "429" in str(e):
                    delay = RETRY_BASE_DELAY * (2**attempt)
                    if out_of_time(delay):
                        return symbol, None
                    logger.warning(
                        f"Rate limited fetching {symbol}, retry {attempt + 1} after {delay}s"
                    )
                    time.sleep(delay)
                    continue
                return symbol, 0.0
        return symbol, 0.0

    # Process in batches to respect rate limits
    for i in range(0, len(symbols_to_fetch), BATCH_SIZE):
        batch = symbols_to_fetch[i : i + BATCH_SIZE]
        for symbol in batch:
            if out_of_time():
                break
            sym, prev_oi = fetch_one_with_retry(symbol)
            if prev_oi is not None:
                results[sym] = prev_oi

        # Delay between batches (skip after last batch)
        if i + BATCH_SIZE < len(symbols_to_fetch):
            if out_of_time(BATCH_DELAY):
                break
            time.sleep(BATCH_DELAY)

    wanted = len(set(symbols_to_fetch))
    if deadline is not None and len(results) < wanted:
        logger.warning(
            f"OI Profile daily OI fetch stopped at its time budget: "
            f"{len(results)} of {wanted} contracts loaded"
        )

    return results


def _try_fyers_oi_chain(
    underlying: str, options_exchange: str, expiry_date: str, strike_count: int = 20
) -> dict[str, Any] | None:
    """Fast-path: fetch current OI + daily OI change (`oich`) in 1 Fyers optionchain call (~0.1s)."""
    global _FYERS_OC_BACKOFF_UNTIL
    if time.monotonic() < _FYERS_OC_BACKOFF_UNTIL:
        return None
    try:
        from broker.fyers_auto_login import get_fyers_client
        from services.hybrid_data_router import to_fyers_symbol

        client = get_fyers_client()
        if client is None:
            return None

        spot_exch = (
            "NSE_INDEX"
            if underlying.upper() in NSE_INDEX_SYMBOLS
            else ("BSE_INDEX" if underlying.upper() in BSE_INDEX_SYMBOLS else ("BSE" if options_exchange == "BFO" else "NSE"))
        )
        fyers_sym = to_fyers_symbol(underlying, spot_exch)

        target_dt = ""
        cached_expiry_ts = ""
        if expiry_date:
            try:
                target_dt = datetime.strptime(expiry_date.upper(), "%d%b%y").strftime("%d-%m-%Y")
                with _FYERS_EXPIRY_LOCK:
                    exp_cached = _FYERS_EXPIRY_CACHE.get((fyers_sym, target_dt))
                    if exp_cached and (time.monotonic() - exp_cached[1]) < _FYERS_EXPIRY_TTL_SEC:
                        cached_expiry_ts = exp_cached[0]
            except Exception:
                target_dt = ""

        # Resolve expiry timestamp using cache so we make 1 Fyers call instead of 2
        resp = client.optionchain(
            {"symbol": fyers_sym, "strikecount": strike_count, "timestamp": cached_expiry_ts}
        )
        if not isinstance(resp, dict) or resp.get("s") != "ok":
            code = resp.get("code") if isinstance(resp, dict) else None
            msg = str(resp.get("message", "") if isinstance(resp, dict) else "").lower()
            if code in (-360, 429) or "limit" in msg:
                is_daily = "requests/day" in msg or "5,000" in msg
                wait_sec = 3600.0 if is_daily else 120.0
                _FYERS_OC_BACKOFF_UNTIL = time.monotonic() + wait_sec
                logger.warning(
                    "Fyers OI Profile optionchain rate-limited (backing off %.0fs): %s",
                    wait_sec,
                    msg,
                )
            return None

        data = resp.get("data") or {}
        if target_dt and not cached_expiry_ts:
            expiry_list = data.get("expiryData") or []
            now_mono = time.monotonic()
            expiry_ts = ""
            with _FYERS_EXPIRY_LOCK:
                for exp_item in expiry_list:
                    d_str = str(exp_item.get("date") or "")
                    e_ts = str(exp_item.get("expiry") or "")
                    if d_str and e_ts:
                        _FYERS_EXPIRY_CACHE[(fyers_sym, d_str)] = (e_ts, now_mono)
                        if d_str == target_dt:
                            expiry_ts = e_ts
            first_date = str(expiry_list[0].get("date") or "") if expiry_list else ""
            if expiry_ts and target_dt != first_date:
                resp2 = client.optionchain(
                    {"symbol": fyers_sym, "strikecount": strike_count, "timestamp": expiry_ts}
                )
                if isinstance(resp2, dict) and resp2.get("s") == "ok":
                    data = resp2.get("data") or {}

        chain_rows = data.get("optionsChain") or []
        if not chain_rows:
            return None

        spot_price = 0.0
        by_strike: dict[float, dict[str, Any]] = {}
        for row in chain_rows:
            strike = row.get("strike_price")
            if strike is None or float(strike) <= 0:
                if row.get("ltp"):
                    spot_price = float(row["ltp"])
                continue
            s_val = float(strike)
            entry = by_strike.setdefault(
                s_val,
                {
                    "strike": int(s_val) if s_val.is_integer() else s_val,
                    "ce_oi": 0,
                    "pe_oi": 0,
                    "ce_oi_change": 0,
                    "pe_oi_change": 0,
                },
            )
            otype = str(row.get("option_type") or "").upper()
            oi_val = int(row.get("oi") or 0)
            oich_val = int(row.get("oich") or 0)
            if otype == "CE":
                entry["ce_oi"] = oi_val
                entry["ce_oi_change"] = oich_val
            elif otype == "PE":
                entry["pe_oi"] = oi_val
                entry["pe_oi_change"] = oich_val

        if not by_strike:
            return None

        oi_chain = [by_strike[k] for k in sorted(by_strike)]
        atm_strike = (
            min(by_strike.keys(), key=lambda s: abs(s - spot_price))
            if spot_price > 0
            else oi_chain[len(oi_chain) // 2]["strike"]
        )
        return {
            "spot_price": spot_price,
            "atm_strike": int(atm_strike) if float(atm_strike).is_integer() else atm_strike,
            "oi_chain": oi_chain,
            "spot_exch": spot_exch,
        }
    except Exception as exc:
        logger.debug(f"Fyers OI Profile fast-path skipped for {underlying}: {exc}")
        return None


def get_oi_profile_data(
    underlying: str,
    exchange: str,
    expiry_date: str,
    interval: str,
    days: int,
    api_key: str,
) -> tuple[bool, dict[str, Any], int]:
    """
    Get OI Profile data: futures candles + OI butterfly + OI change.

    Args:
        underlying: Underlying symbol (e.g., NIFTY, BANKNIFTY)
        exchange: Exchange (NFO, BFO)
        expiry_date: Expiry in DDMMMYY format
        interval: Candle interval (1m, 5m, 15m)
        days: Number of days for futures candles
        api_key: OpenAlgo API key

    Returns:
        Tuple of (success, response_data, status_code)
    """
    ist = pytz.timezone("Asia/Kolkata")
    now_ist = datetime.now(ist)
    key_hash = hashlib.sha256((api_key or "").encode()).hexdigest()
    cache_key = (
        key_hash,
        (underlying or "").strip().upper(),
        (exchange or "").strip().upper(),
        (expiry_date or "").strip().upper(),
        (interval or "").strip(),
        max(1, int(days)),
    )

    is_leader = False
    inflight_event: threading.Event | None = None
    now_mono = time.monotonic()
    with _OI_PROFILE_LOCK:
        cached = _OI_PROFILE_CACHE.get(cache_key)
        if cached and (now_mono - cached[0]) < cached[1]:
            return True, copy.deepcopy(cached[2]), cached[3]
        inflight_event = _OI_PROFILE_INFLIGHT.get(cache_key)
        if inflight_event is None:
            inflight_event = threading.Event()
            _OI_PROFILE_INFLIGHT[cache_key] = inflight_event
            is_leader = True

    if not is_leader and inflight_event is not None:
        inflight_event.wait(timeout=45.0)
        with _OI_PROFILE_LOCK:
            cached = _OI_PROFILE_CACHE.get(cache_key)
            if cached:
                return True, copy.deepcopy(cached[2]), cached[3]

    try:
        success, response_data, status_code = _compute_oi_profile_data(
            underlying=underlying,
            exchange=exchange,
            expiry_date=expiry_date,
            interval=interval,
            days=max(1, int(days)),
            api_key=api_key,
            ist=ist,
        )
        if success and status_code == 200:
            ttl = _oi_profile_ttl_sec(now_ist)
            done_mono = time.monotonic()
            with _OI_PROFILE_LOCK:
                if len(_OI_PROFILE_CACHE) > 64:
                    expired = [k for k, v in _OI_PROFILE_CACHE.items() if (done_mono - v[0]) >= v[1]]
                    for k in expired:
                        _OI_PROFILE_CACHE.pop(k, None)
                _OI_PROFILE_CACHE[cache_key] = (
                    done_mono,
                    ttl,
                    copy.deepcopy(response_data),
                    status_code,
                )
        return success, response_data, status_code
    finally:
        if is_leader and inflight_event is not None:
            with _OI_PROFILE_LOCK:
                _OI_PROFILE_INFLIGHT.pop(cache_key, None)
                inflight_event.set()


def _compute_oi_profile_data(
    underlying: str,
    exchange: str,
    expiry_date: str,
    interval: str,
    days: int,
    api_key: str,
    ist: Any,
) -> tuple[bool, dict[str, Any], int]:
    """Uncached OI Profile builder reusing option_chain's cached oi_change."""
    try:
        # Determine options exchange
        options_exchange = exchange.upper()
        if options_exchange in ("NSE_INDEX", "NSE"):
            options_exchange = "NFO"
        elif options_exchange in ("BSE_INDEX", "BSE"):
            options_exchange = "BFO"

        # Fast-path: Fyers v3 optionchain returns OI + daily OI change in ~0.1s
        fyers_oi = _try_fyers_oi_chain(underlying, options_exchange, expiry_date, strike_count=20)
        if fyers_oi is not None:
            futures_info = _find_futures_symbol(underlying, options_exchange, expiry_date, api_key)
            futures_symbol = futures_info["symbol"] if futures_info else underlying
            fut_exchange = futures_info["exchange"] if futures_info else fyers_oi["spot_exch"]

            ist = pytz.timezone("Asia/Kolkata")
            start_date, end_date = _resolve_trading_window(days, ist)

            from services.hybrid_data_router import get_hybrid_history

            candles = []
            ok_h, hist_resp, _ = get_hybrid_history(
                symbol=underlying if fyers_oi["spot_exch"].endswith("_INDEX") else futures_symbol,
                exchange=fyers_oi["spot_exch"] if fyers_oi["spot_exch"].endswith("_INDEX") else fut_exchange,
                interval=interval,
                start_date=start_date,
                end_date=end_date,
            )
            if ok_h and hist_resp.get("data"):
                candles = hist_resp["data"]
                for c in candles:
                    if "time" not in c and "timestamp" in c:
                        try:
                            ts_val = c["timestamp"]
                            c["time"] = int(ts_val // 1000) if ts_val > 1e12 else int(ts_val)
                        except (TypeError, ValueError):
                            pass
                candles = _cap_last_n_trading_dates(candles, days, ist)

            return (
                True,
                {
                    "status": "success",
                    "underlying": underlying,
                    "spot_price": fyers_oi["spot_price"],
                    "atm_strike": fyers_oi["atm_strike"],
                    "lot_size": 1,
                    "expiry_date": expiry_date,
                    "futures_symbol": futures_symbol,
                    "interval": interval,
                    "candles": candles,
                    "oi_chain": fyers_oi["oi_chain"],
                },
                200,
            )

        # Step 1: Fallback to Shoonya option chain (current OI via multiquotes)
        success, chain_response, status_code = get_option_chain(
            underlying=underlying,
            exchange=exchange,
            expiry_date=expiry_date,
            strike_count=20,
            api_key=api_key,
        )

        if not success:
            return False, chain_response, status_code

        full_chain = chain_response.get("chain", [])
        atm_strike = chain_response.get("atm_strike")
        spot_price = chain_response.get("underlying_ltp")
        lot_size = None

        # Extract current OI data and build symbol list for daily history
        oi_chain = []
        option_symbols_for_history = []

        for item in full_chain:
            strike = item["strike"]
            ce = item.get("ce")
            pe = item.get("pe")

            ce_oi = 0
            pe_oi = 0
            ce_symbol = None
            pe_symbol = None

            if ce:
                ce_oi = ce.get("oi", 0) or 0
                ce_oi_change = ce.get("oi_change", 0) or 0
                ce_symbol = ce.get("symbol")
                if lot_size is None and ce.get("lotsize"):
                    lot_size = ce["lotsize"]
            else:
                ce_oi_change = 0

            if pe:
                pe_oi = pe.get("oi", 0) or 0
                pe_oi_change = pe.get("oi_change", 0) or 0
                pe_symbol = pe.get("symbol")
                if lot_size is None and pe.get("lotsize"):
                    lot_size = pe["lotsize"]
            else:
                pe_oi_change = 0

            oi_chain.append(
                {
                    "strike": strike,
                    "ce_oi": ce_oi,
                    "pe_oi": pe_oi,
                    "ce_oi_change": ce_oi_change,
                    "pe_oi_change": pe_oi_change,
                }
            )

        # Step 2: Find futures symbol and fetch candles
        futures_info = _find_futures_symbol(underlying, options_exchange, expiry_date, api_key)
        candles = []
        futures_symbol = None

        if futures_info:
            futures_symbol = futures_info["symbol"]
            fut_exchange = futures_info["exchange"]

            ist = pytz.timezone("Asia/Kolkata")
            # Generous calendar window; post-filter the returned candles to
            # the last N distinct trading dates with data so "3 days" stays
            # 3 days even when queried before market open / on holidays.
            start_date, end_date = _resolve_trading_window(days, ist)

            success_h, hist_response, _ = get_history(
                symbol=futures_symbol,
                exchange=fut_exchange,
                interval=interval,
                start_date=start_date,
                end_date=end_date,
                api_key=api_key,
            )

            if success_h and hist_response.get("data"):
                candles = hist_response["data"]
                # Normalize each candle's timestamp key so the helper can
                # read it — get_history returns `timestamp` in seconds/ms.
                # The helper expects a `time` key (Unix seconds) so tag that
                # from the existing `timestamp` column if needed.
                for c in candles:
                    if "time" not in c and "timestamp" in c:
                        try:
                            ts_val = c["timestamp"]
                            # Heuristic: ms if > 10^12, else seconds.
                            c["time"] = int(ts_val // 1000) if ts_val > 1e12 else int(ts_val)
                        except (TypeError, ValueError):
                            pass
                candles = _cap_last_n_trading_dates(candles, days, ist)

        # Reuse option_chain's already-computed/cached oi_change (Fyers disk cache
        # + async Shoonya prev_oi warm) instead of blocking this HTTP request with
        # up to 82 sequential daily history calls.
        response = {
            "status": "success",
            "underlying": chain_response.get("underlying", underlying),
            "spot_price": spot_price,
            "atm_strike": atm_strike,
            "lot_size": lot_size or 1,
            "expiry_date": expiry_date,
            "futures_symbol": futures_symbol,
            "interval": interval,
            "candles": candles,
            "oi_chain": oi_chain,
        }

        return True, response, 200

    except Exception as e:
        logger.exception(f"Error in get_oi_profile_data: {e}")
        return (
            False,
            {"status": "error", "message": "Error fetching OI Profile data"},
            500,
        )
