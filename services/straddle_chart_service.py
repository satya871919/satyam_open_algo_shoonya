"""
Straddle Chart Service
Computes Dynamic ATM Straddle time series from historical candle data.

For each candle timestamp, determines the ATM strike from the underlying close,
then looks up the corresponding CE and PE option prices to compute:
- Straddle value = CE + PE
- Synthetic Future = Strike + CE - PE
"""

from concurrent.futures import ThreadPoolExecutor
import copy
from datetime import datetime
import hashlib
import threading
import time
from typing import Any

import pandas as pd
import pytz

from database.token_db_enhanced import fno_search_symbols
from services.history_service import get_history
from services.option_symbol_service import (
    NO_SPOT_EXCHANGES,
    construct_crypto_option_symbol,
    construct_option_symbol,
    find_atm_strike_from_actual,
    get_available_strikes,
    get_option_exchange,
    resolve_underlying_quote,
)
from services.strategy_chart_service import (
    _cap_last_n_trading_dates,
    _resolve_trading_window,
)
from utils.constants import CRYPTO_EXCHANGES, INSTRUMENT_PERPFUT
from utils.logging import get_logger

logger = get_logger(__name__)

_CACHE_LOCK = threading.Lock()
_STRADDLE_CACHE: dict[tuple, tuple[float, float, dict[str, Any], int]] = {}
_STRADDLE_INFLIGHT: dict[tuple, threading.Event] = {}
_LEG_CACHE: dict[tuple, tuple[float, float, dict[Any, float]]] = {}


def _cache_ttl_sec(now_ist: datetime) -> float:
    """Use a short TTL during IST market hours and longer TTL when closed."""
    if now_ist.weekday() < 5 and (9, 0) <= (now_ist.hour, now_ist.minute) <= (23, 30):
        return 30.0
    return 300.0

# Index symbols that need NSE_INDEX/BSE_INDEX for quotes
NSE_INDEX_SYMBOLS = {
    "NIFTY",
    "BANKNIFTY",
    "FINNIFTY",
    "MIDCPNIFTY",
    "NIFTYNXT50",
    "NIFTYIT",
    "NIFTYPHARMA",
    "NIFTYBANK",
}

BSE_INDEX_SYMBOLS = {"SENSEX", "BANKEX", "SENSEX50"}


def _get_quote_exchange(base_symbol, underlying_exchange):
    """Determine the exchange to use for fetching underlying quotes."""
    if base_symbol in NSE_INDEX_SYMBOLS:
        return "NSE_INDEX"
    if base_symbol in BSE_INDEX_SYMBOLS:
        return "BSE_INDEX"
    if underlying_exchange.upper() in ("NFO", "BFO"):
        return "NSE" if underlying_exchange.upper() == "NFO" else "BSE"
    # Crypto options — underlying is on the same exchange
    if underlying_exchange.upper() in CRYPTO_EXCHANGES:
        return underlying_exchange.upper()
    return underlying_exchange.upper()


def _convert_timestamp_to_ist(df):
    """
    Convert timestamp column in a history DataFrame to IST datetime index.
    Returns the dataframe with 'datetime' index in IST, or None on failure.
    """
    ist = pytz.timezone("Asia/Kolkata")

    try:
        if "timestamp" not in df.columns:
            logger.warning("No timestamp field found in history data")
            return None

        # Try as Unix timestamp (seconds)
        try:
            df["datetime"] = pd.to_datetime(df["timestamp"], unit="s", utc=True)
            df["datetime"] = df["datetime"].dt.tz_convert(ist)
        except Exception:
            # Try as milliseconds
            try:
                df["datetime"] = pd.to_datetime(df["timestamp"], unit="ms", utc=True)
                df["datetime"] = df["datetime"].dt.tz_convert(ist)
            except Exception:
                # Try as string datetime
                df["datetime"] = pd.to_datetime(df["timestamp"])
                if df["datetime"].dt.tz is None:
                    df["datetime"] = df["datetime"].dt.tz_localize("UTC").dt.tz_convert(ist)
                else:
                    df["datetime"] = df["datetime"].dt.tz_convert(ist)

        df.set_index("datetime", inplace=True)
        df = df.sort_index()
        return df
    except Exception as e:
        logger.warning(f"Error converting timestamps: {e}")
        return None


def get_straddle_chart_data(
    underlying,
    exchange,
    expiry_date,
    interval,
    api_key,
    days=5,
):
    """
    Compute Dynamic ATM Straddle time series.

    For each candle, the ATM strike is recomputed from the underlying close price.
    Option CE/PE prices are fetched for all unique ATM strikes that appear, then
    merged per-timestamp.

    Args:
        underlying: Underlying symbol (e.g., "NIFTY", "BANKNIFTY")
        exchange: Underlying exchange (e.g., "NSE_INDEX", "BSE_INDEX")
        expiry_date: Expiry in DDMMMYY format (e.g., "06FEB26")
        interval: Candle interval (e.g., "1m", "5m")
        api_key: OpenAlgo API key
        days: Number of days of history (default 5)

    Returns:
        Tuple of (success, response_dict, status_code)
    """
    ist = pytz.timezone("Asia/Kolkata")
    now_ist = datetime.now(ist)
    key_hash = hashlib.sha256((api_key or "").encode()).hexdigest()
    days_int = max(1, int(days))
    cache_key = (
        key_hash,
        (underlying or "").strip().upper(),
        (exchange or "").strip().upper(),
        (expiry_date or "").strip().upper(),
        (interval or "").strip(),
        days_int,
    )

    is_leader = False
    inflight_event: threading.Event | None = None
    now_mono = time.monotonic()
    with _CACHE_LOCK:
        cached = _STRADDLE_CACHE.get(cache_key)
        if cached and (now_mono - cached[0]) < cached[1]:
            return True, copy.deepcopy(cached[2]), cached[3]
        inflight_event = _STRADDLE_INFLIGHT.get(cache_key)
        if inflight_event is None:
            inflight_event = threading.Event()
            _STRADDLE_INFLIGHT[cache_key] = inflight_event
            is_leader = True

    if not is_leader and inflight_event is not None:
        inflight_event.wait(timeout=45.0)
        with _CACHE_LOCK:
            cached = _STRADDLE_CACHE.get(cache_key)
            if cached:
                return True, copy.deepcopy(cached[2]), cached[3]

    try:
        success, response_dict, status_code = _compute_straddle_chart_data(
            underlying=underlying,
            exchange=exchange,
            expiry_date=expiry_date,
            interval=interval,
            api_key=api_key,
            key_hash=key_hash,
            days=days_int,
            ist=ist,
            now_ist=now_ist,
        )
        if success and status_code == 200:
            ttl = _cache_ttl_sec(now_ist)
            done_mono = time.monotonic()
            with _CACHE_LOCK:
                if len(_STRADDLE_CACHE) > 64:
                    expired = [k for k, v in _STRADDLE_CACHE.items() if (done_mono - v[0]) >= v[1]]
                    for k in expired:
                        _STRADDLE_CACHE.pop(k, None)
                _STRADDLE_CACHE[cache_key] = (done_mono, ttl, copy.deepcopy(response_dict), status_code)
        return success, response_dict, status_code
    finally:
        if is_leader and inflight_event is not None:
            with _CACHE_LOCK:
                _STRADDLE_INFLIGHT.pop(cache_key, None)
                inflight_event.set()


def _compute_straddle_chart_data(
    underlying,
    exchange,
    expiry_date,
    interval,
    api_key,
    key_hash,
    days,
    ist,
    now_ist,
):
    """Uncached Dynamic ATM Straddle calculation with trimmed window and parallel leg fetches."""
    try:
        # Generous calendar window for underlying discovery; we immediately trim
        # to the last `days` distinct trading dates BEFORE fetching any option
        # legs so we never waste broker calls on discarded older days/strikes.
        start_date_str, end_date_str = _resolve_trading_window(days, ist)

        # Step 1: Determine exchanges
        base_symbol = underlying.upper()
        quote_exchange = _get_quote_exchange(base_symbol, exchange)
        options_exchange = get_option_exchange(quote_exchange)
        # CRYPTO: look up the canonical perpetual symbol from cache (e.g. BTC → BTCUSDFUT)
        if exchange.upper() in CRYPTO_EXCHANGES:
            _perp = fno_search_symbols(
                query=f"{base_symbol}USDFUT", exchange=exchange, instrumenttype=INSTRUMENT_PERPFUT, limit=1
            )
            if not _perp:
                return (
                    False,
                    {"status": "error", "message": f"No perpetual futures found for {base_symbol} on {exchange}"},
                    404,
                )
            underlying_quote_symbol = _perp[0]["symbol"]
        elif exchange.upper() in NO_SPOT_EXCHANGES:
            # MCX and the currency segments have no tradable spot: the near-month
            # future is the pricing reference. Without this the quote is fetched
            # for a symbol that does not exist and the tool renders empty.
            _resolved = resolve_underlying_quote(base_symbol, exchange.upper())
            if _resolved is None:
                return (
                    False,
                    {
                        "status": "error",
                        "message": (
                            f"No unexpired futures found for {base_symbol} on "
                            f"{exchange.upper()}"
                        ),
                    },
                    404,
                )
            underlying_quote_symbol, quote_exchange = _resolved
        else:
            underlying_quote_symbol = base_symbol

        # Step 2: Get available strikes for the expiry
        available_strikes = get_available_strikes(
            base_symbol, expiry_date.upper(), "CE", options_exchange
        )
        if not available_strikes:
            return (
                False,
                {
                    "status": "error",
                    "message": f"No strikes found for {base_symbol} {expiry_date} on {options_exchange}",
                },
                404,
            )

        # Step 3: Fetch underlying history
        success_u, resp_u, _ = get_history(
            symbol=underlying_quote_symbol,
            exchange=quote_exchange,
            interval=interval,
            start_date=start_date_str,
            end_date=end_date_str,
            api_key=api_key,
        )
        if not success_u:
            return (
                False,
                {
                    "status": "error",
                    "message": f"Failed to fetch underlying history: {resp_u.get('message', 'Unknown error')}",
                },
                400,
            )

        df_underlying = pd.DataFrame(resp_u.get("data", []))
        if df_underlying.empty:
            return False, {"status": "error", "message": "No underlying history data available"}, 404

        df_underlying = _convert_timestamp_to_ist(df_underlying)
        if df_underlying is None:
            return False, {"status": "error", "message": "Failed to parse underlying timestamps"}, 500

        # Trim underlying to the last N distinct IST trading dates BEFORE
        # picking ATM strikes or calling option history — dramatically cuts
        # both the number of option contracts fetched and per-contract payload.
        if days > 0 and not df_underlying.empty:
            date_series = df_underlying.index.date
            unique_dates = sorted(set(date_series))
            if len(unique_dates) > days:
                keep_dates = set(unique_dates[-days:])
                df_underlying = df_underlying[[d in keep_dates for d in date_series]]

        opt_start_date = df_underlying.index[0].strftime("%Y-%m-%d")
        opt_end_date = df_underlying.index[-1].strftime("%Y-%m-%d")

        # Step 4: For each candle, compute ATM strike (fast list iteration)
        u_times = df_underlying.index.tolist()
        u_closes = df_underlying["close"].astype(float).tolist()
        atm_per_row = [
            find_atm_strike_from_actual(close_price, available_strikes)
            for close_price in u_closes
        ]

        # Step 5: Collect unique ATM strikes
        unique_strikes = sorted(set(s for s in atm_per_row if s is not None))
        if not unique_strikes:
            return False, {"status": "error", "message": "Could not determine any ATM strikes"}, 400

        logger.debug(
            f"Straddle chart: {len(unique_strikes)} unique ATM strikes for {base_symbol} "
            f"({opt_start_date}..{opt_end_date}): {unique_strikes}"
        )

        # Step 6: Fetch CE and PE option histories with caching and bounded concurrency.
        ttl = _cache_ttl_sec(now_ist)
        _build_sym = (
            construct_crypto_option_symbol
            if exchange.upper() in CRYPTO_EXCHANGES
            else construct_option_symbol
        )
        strike_data: dict[Any, dict[str, dict[Any, float]]] = {
            s: {"ce": {}, "pe": {}} for s in unique_strikes
        }
        leg_tasks: list[tuple[Any, str, str]] = []
        now_mono = time.monotonic()
        with _CACHE_LOCK:
            for strike in unique_strikes:
                for side_key, opt_type in (("ce", "CE"), ("pe", "PE")):
                    opt_sym = _build_sym(base_symbol, expiry_date.upper(), strike, opt_type)
                    leg_key = (key_hash, opt_sym, options_exchange, interval, opt_start_date, opt_end_date)
                    cached_leg = _LEG_CACHE.get(leg_key)
                    if cached_leg and (now_mono - cached_leg[0]) < cached_leg[1]:
                        strike_data[strike][side_key] = cached_leg[2]
                    else:
                        leg_tasks.append((strike, side_key, opt_sym))

        def _fetch_leg(task: tuple[Any, str, str]) -> tuple[Any, str, str, dict[Any, float]]:
            strike, side_key, opt_sym = task
            lookup: dict[Any, float] = {}
            ok, resp, _ = get_history(
                symbol=opt_sym,
                exchange=options_exchange,
                interval=interval,
                start_date=opt_start_date,
                end_date=opt_end_date,
                api_key=api_key,
            )
            if ok:
                df_leg = pd.DataFrame(resp.get("data", []))
                if not df_leg.empty:
                    df_leg = _convert_timestamp_to_ist(df_leg)
                    if df_leg is not None:
                        lookup = dict(zip(df_leg.index.tolist(), df_leg["close"].astype(float).tolist()))
            return strike, side_key, opt_sym, lookup

        if leg_tasks:
            # Option legs route to Shoonya; 4 concurrent workers balance speed
            # against Shoonya connection limits without triggering disconnects.
            workers = min(4, len(leg_tasks))
            with ThreadPoolExecutor(max_workers=workers) as pool:
                results = list(pool.map(_fetch_leg, leg_tasks))
            done_mono = time.monotonic()
            with _CACHE_LOCK:
                if len(_LEG_CACHE) > 256:
                    expired = [k for k, v in _LEG_CACHE.items() if (done_mono - v[0]) >= v[1]]
                    for k in expired:
                        _LEG_CACHE.pop(k, None)
                for strike, side_key, opt_sym, lookup in results:
                    strike_data[strike][side_key] = lookup
                    if lookup:
                        leg_key = (
                            key_hash,
                            opt_sym,
                            options_exchange,
                            interval,
                            opt_start_date,
                            opt_end_date,
                        )
                        _LEG_CACHE[leg_key] = (done_mono, ttl, lookup)

        # Step 7: Merge — walk underlying candles, pick CE/PE from the correct strike
        series = []
        for ts, spot, atm_strike in zip(u_times, u_closes, atm_per_row):
            if atm_strike is None or atm_strike not in strike_data:
                continue

            sd = strike_data[atm_strike]
            ce_price = sd["ce"].get(ts)
            pe_price = sd["pe"].get(ts)

            if ce_price is None or pe_price is None:
                continue

            straddle = round(ce_price + pe_price, 2)
            synthetic_future = round(atm_strike + ce_price - pe_price, 2)

            # Convert timestamp to Unix seconds (UTC) for the chart
            unix_seconds = int(ts.timestamp())

            series.append(
                {
                    "time": unix_seconds,
                    "spot": round(spot, 2),
                    "atm_strike": atm_strike,
                    "ce_price": round(ce_price, 2),
                    "pe_price": round(pe_price, 2),
                    "straddle": straddle,
                    "synthetic_future": synthetic_future,
                }
            )

        if not series:
            return (
                False,
                {"status": "error", "message": "No straddle data available (option history may be missing)"},
                404,
            )

        # Safety cap to ensure strictly N distinct trading dates
        series = _cap_last_n_trading_dates(series, days, ist)

        # Reuse latest underlying candle close to save an extra broker quotes call.
        underlying_ltp = round(u_closes[-1], 2) if u_closes else 0

        # Calculate days to expiry from the expiry date
        days_to_expiry = _calculate_days_to_expiry(expiry_date)

        return (
            True,
            {
                "status": "success",
                "data": {
                    "underlying": base_symbol,
                    "underlying_ltp": underlying_ltp,
                    "expiry_date": expiry_date.upper(),
                    "interval": interval,
                    "days_to_expiry": days_to_expiry,
                    "series": series,
                },
            },
            200,
        )

    except Exception as e:
        logger.exception(f"Error calculating straddle chart data: {e}")
        return False, {"status": "error", "message": str(e)}, 500


def _calculate_days_to_expiry(expiry_date_str):
    """
    Calculate days to expiry from DDMMMYY format string.

    Args:
        expiry_date_str: Expiry in DDMMMYY format (e.g., "06FEB26")

    Returns:
        Number of calendar days to expiry, or 0 if expired/parse error
    """
    try:
        ist = pytz.timezone("Asia/Kolkata")
        now = datetime.now(ist)
        expiry_dt = datetime.strptime(expiry_date_str.upper(), "%d%b%y")
        # Set expiry to 15:30 IST (market close)
        expiry_dt = expiry_dt.replace(hour=15, minute=30)
        expiry_dt = ist.localize(expiry_dt)
        delta = expiry_dt - now
        return max(0, delta.days)
    except Exception:
        return 0
