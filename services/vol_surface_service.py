"""
Volatility Surface Service
Computes a 3D implied volatility surface across strikes and expiries
at the current instant using live option chain quotes + Black-76 IV calculation.

Uses OTM convention: CE IV for strikes >= ATM, PE IV for strikes < ATM.
"""

from concurrent.futures import ThreadPoolExecutor
import copy
from datetime import datetime
import hashlib
import threading
import time
from typing import Any

import pytz

from database.token_db_enhanced import fno_search_symbols
from services.option_greeks_service import calculate_greeks, parse_option_symbol
from services.option_symbol_service import (
    NO_SPOT_EXCHANGES,
    construct_crypto_option_symbol,
    construct_option_symbol,
    find_atm_strike_from_actual,
    get_available_strikes,
    get_option_exchange,
    resolve_underlying_quote,
)
from services.quotes_service import get_multiquotes, get_quotes
from utils.constants import CRYPTO_EXCHANGES, INSTRUMENT_PERPFUT
from utils.logging import get_logger

logger = get_logger(__name__)

_SURFACE_LOCK = threading.Lock()
_SURFACE_CACHE: dict[tuple, tuple[float, float, dict[str, Any], int]] = {}
_SURFACE_INFLIGHT: dict[tuple, threading.Event] = {}


def _surface_ttl_sec(now_ist: datetime) -> float:
    """Short TTL during IST market hours; longer TTL when market is closed."""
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


def _get_quote_exchange(base_symbol: str, exchange: str) -> str:
    """Determine the exchange to use for fetching underlying quotes."""
    if base_symbol in NSE_INDEX_SYMBOLS:
        return "NSE_INDEX"
    if base_symbol in BSE_INDEX_SYMBOLS:
        return "BSE_INDEX"
    if exchange.upper() in ("NFO", "BFO"):
        return "NSE" if exchange.upper() == "NFO" else "BSE"
    # Crypto options — underlying is on the same exchange
    if exchange.upper() in CRYPTO_EXCHANGES:
        return exchange.upper()
    return exchange.upper()


def get_vol_surface_data(
    underlying: str,
    exchange: str,
    expiry_dates: list[str],
    strike_count: int,
    api_key: str,
) -> tuple[bool, dict[str, Any], int]:
    """
    Compute a volatility surface across multiple expiries at the current instant.

    Args:
        underlying: Base symbol (e.g., "NIFTY")
        exchange: Exchange for quotes (e.g., "NSE_INDEX")
        expiry_dates: List of expiry dates in DDMMMYY format
        strike_count: Number of strikes above and below ATM
        api_key: OpenAlgo API key

    Returns:
        Tuple of (success, response_data, status_code)
    """
    if not expiry_dates:
        return False, {"status": "error", "message": "At least one expiry is required"}, 400

    ist = pytz.timezone("Asia/Kolkata")
    now_ist = datetime.now(ist)
    norm_expiries = tuple(e.strip().upper() for e in expiry_dates if e and e.strip())
    if not norm_expiries:
        return False, {"status": "error", "message": "At least one expiry is required"}, 400

    key_hash = hashlib.sha256((api_key or "").encode()).hexdigest()
    cache_key = (
        key_hash,
        (underlying or "").strip().upper(),
        (exchange or "").strip().upper(),
        norm_expiries,
        int(strike_count),
    )

    is_leader = False
    inflight_event: threading.Event | None = None
    now_mono = time.monotonic()
    with _SURFACE_LOCK:
        cached = _SURFACE_CACHE.get(cache_key)
        if cached and (now_mono - cached[0]) < cached[1]:
            return True, copy.deepcopy(cached[2]), cached[3]
        inflight_event = _SURFACE_INFLIGHT.get(cache_key)
        if inflight_event is None:
            inflight_event = threading.Event()
            _SURFACE_INFLIGHT[cache_key] = inflight_event
            is_leader = True

    if not is_leader and inflight_event is not None:
        inflight_event.wait(timeout=45.0)
        with _SURFACE_LOCK:
            cached = _SURFACE_CACHE.get(cache_key)
            if cached:
                return True, copy.deepcopy(cached[2]), cached[3]

    try:
        success, response_data, status_code = _compute_vol_surface_data(
            underlying=underlying,
            exchange=exchange,
            expiry_dates=list(norm_expiries),
            strike_count=int(strike_count),
            api_key=api_key,
        )
        if success and status_code == 200:
            ttl = _surface_ttl_sec(now_ist)
            done_mono = time.monotonic()
            with _SURFACE_LOCK:
                if len(_SURFACE_CACHE) > 64:
                    expired = [k for k, v in _SURFACE_CACHE.items() if (done_mono - v[0]) >= v[1]]
                    for k in expired:
                        _SURFACE_CACHE.pop(k, None)
                _SURFACE_CACHE[cache_key] = (done_mono, ttl, copy.deepcopy(response_data), status_code)
        return success, response_data, status_code
    finally:
        if is_leader and inflight_event is not None:
            with _SURFACE_LOCK:
                _SURFACE_INFLIGHT.pop(cache_key, None)
                inflight_event.set()


def _compute_vol_surface_data(
    underlying: str,
    exchange: str,
    expiry_dates: list[str],
    strike_count: int,
    api_key: str,
) -> tuple[bool, dict[str, Any], int]:
    """Uncached vol surface calculation with parallel per-expiry multiquotes."""
    try:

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
        # Symbol builder: CRYPTO canonical format vs Indian FNO suffix format
        _build_sym = construct_crypto_option_symbol if exchange.upper() in CRYPTO_EXCHANGES else construct_option_symbol

        # Step 1: Fetch underlying LTP once
        success, quote_response, status_code = get_quotes(
            symbol=underlying_quote_symbol, exchange=quote_exchange, api_key=api_key
        )
        if not success:
            return False, {
                "status": "error",
                "message": f"Failed to fetch LTP for {base_symbol}: {quote_response.get('message', '')}",
            }, status_code

        underlying_ltp = quote_response.get("data", {}).get("ltp")
        if not underlying_ltp:
            return False, {"status": "error", "message": f"No LTP for {base_symbol}"}, 500

        # Step 2: For each expiry, get strikes and find ATM
        expiry_strike_data = []
        for expiry in expiry_dates:
            strikes = get_available_strikes(base_symbol, expiry, "CE", options_exchange)
            if not strikes:
                logger.warning(f"No strikes found for {base_symbol} expiry {expiry}, skipping")
                continue

            atm = find_atm_strike_from_actual(underlying_ltp, strikes)
            if atm is None:
                continue

            atm_idx = strikes.index(atm)
            start = max(0, atm_idx - strike_count)
            end = min(len(strikes), atm_idx + strike_count + 1)
            selected = strikes[start:end]

            expiry_strike_data.append({
                "expiry": expiry,
                "strikes": selected,
                "atm": atm,
            })

        if not expiry_strike_data:
            return False, {"status": "error", "message": "No valid expiry data found"}, 404

        # Step 3: Use intersection of strikes for a rectangular grid
        strike_sets = [set(e["strikes"]) for e in expiry_strike_data]
        common_strikes = sorted(strike_sets[0].intersection(*strike_sets[1:]))

        if len(common_strikes) < 3:
            # Fallback: use first expiry's strikes (surface may have gaps)
            common_strikes = sorted(expiry_strike_data[0]["strikes"])

        atm_strike = expiry_strike_data[0]["atm"]

        # Step 4: Fetch option LTPs for all expiries in parallel and compute IV
        def _fetch_expiry_row(ed: dict[str, Any]) -> tuple[list[float | None], dict[str, Any]]:
            expiry = ed["expiry"]
            symbols_to_fetch = []
            for strike in common_strikes:
                opt_type = "CE" if strike >= atm_strike else "PE"
                sym = _build_sym(base_symbol, expiry, strike, opt_type)
                symbols_to_fetch.append({"symbol": sym, "exchange": options_exchange})

            quotes_map: dict[str, float] = {}
            try:
                success_q, quotes_resp, _ = get_multiquotes(
                    symbols=symbols_to_fetch, api_key=api_key
                )
                if success_q and "results" in quotes_resp:
                    for result in quotes_resp["results"]:
                        sym = result.get("symbol")
                        if sym:
                            data = result.get("data", result)
                            quotes_map[sym] = data.get("ltp", 0)
            except Exception as exc:
                logger.warning(f"Vol surface quote fetch failed for {base_symbol} {expiry}: {exc}")

            iv_row: list[float | None] = []
            for strike in common_strikes:
                opt_type = "CE" if strike >= atm_strike else "PE"
                sym = _build_sym(base_symbol, expiry, strike, opt_type)
                option_ltp = quotes_map.get(sym, 0)
                if not option_ltp or option_ltp <= 0:
                    iv_row.append(None)
                    continue
                try:
                    ok, greeks_resp, _ = calculate_greeks(
                        option_symbol=sym,
                        exchange=options_exchange,
                        spot_price=underlying_ltp,
                        option_price=option_ltp,
                    )
                    if ok and greeks_resp.get("status") == "success":
                        iv_val = greeks_resp.get("implied_volatility")
                        iv_row.append(round(iv_val, 2) if iv_val and iv_val > 0 else None)
                    else:
                        iv_row.append(None)
                except Exception:
                    iv_row.append(None)

            try:
                test_sym = _build_sym(base_symbol, expiry, common_strikes[0], "CE")
                _, expiry_dt, _, _ = parse_option_symbol(test_sym, options_exchange)
                dte = max(0, (expiry_dt - datetime.now()).total_seconds() / 86400)
                info = {"date": expiry, "dte": round(dte, 1)}
            except Exception:
                info = {"date": expiry, "dte": 0}
            return iv_row, info

        workers = min(4, len(expiry_strike_data))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            row_results = list(pool.map(_fetch_expiry_row, expiry_strike_data))

        surface = [r[0] for r in row_results]
        expiry_info = [r[1] for r in row_results]

        return True, {
            "status": "success",
            "data": {
                "underlying": base_symbol,
                "underlying_ltp": underlying_ltp,
                "atm_strike": atm_strike,
                "strikes": common_strikes,
                "expiries": expiry_info,
                "surface": surface,
            },
        }, 200

    except Exception as e:
        logger.exception(f"Error computing vol surface: {e}")
        return False, {"status": "error", "message": str(e)}, 500
