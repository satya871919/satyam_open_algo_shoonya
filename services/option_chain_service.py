"""
Option Chain Service

This service fetches option chain data for a given underlying and expiry.
It returns strikes around ATM with real-time quotes for both CE and PE options.
Each CE and PE option includes its own label (ATM, ITM1, ITM2, OTM1, OTM2, etc.).

Example Usage:
    Input:
        underlying: "NIFTY"
        exchange: "NSE_INDEX"
        expiry_date: "30DEC25"
        strike_count: 10

    Output:
        {
            "status": "success",
            "underlying": "NIFTY",
            "underlying_ltp": 24250.50,
            "expiry_date": "30DEC25",
            "atm_strike": 24250.0,
            "chain": [
                {
                    "strike": 24000.0,
                    "ce": { "symbol": "...", "label": "ITM5", "ltp": ..., ... },
                    "pe": { "symbol": "...", "label": "OTM5", "ltp": ..., ... }
                },
                {
                    "strike": 24250.0,
                    "ce": { "symbol": "...", "label": "ATM", ... },
                    "pe": { "symbol": "...", "label": "ATM", ... }
                },
                {
                    "strike": 24500.0,
                    "ce": { "symbol": "...", "label": "OTM5", ... },
                    "pe": { "symbol": "...", "label": "ITM5", ... }
                },
                ...
            ]
        }

Strike Labels (different for CE and PE):
    - ATM: At-The-Money strike (same for both CE and PE)
    - Strike BELOW ATM: CE is ITM, PE is OTM
    - Strike ABOVE ATM: CE is OTM, PE is ITM
"""

import copy
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
import threading
import time
from typing import Any

from database.auth_db import get_auth_token_broker
from database.symbol import SymToken, db_session
from database.token_db import get_br_symbol
from database.token_db_enhanced import fno_search_symbols
from services.broker_busy import BrokerBusyError, broker_busy_result, is_broker_busy
from services.option_greeks_service import (
    calculate_chain_greeks,
    calculate_time_to_expiry,
    get_expiry_datetime,
)
from services.option_symbol_service import (
    NO_SPOT_EXCHANGES,
    construct_option_symbol,
    find_atm_strike_from_actual,
    get_available_strikes,
    get_option_exchange,
    parse_underlying_symbol,
    resolve_underlying_quote,
)
from services.quotes_service import get_multiquotes, get_quotes, import_broker_module
from utils.constants import CRYPTO_EXCHANGES, INSTRUMENT_PERPFUT
from utils.logging import get_logger

logger = get_logger(__name__)

_PREV_OI_LOCK = threading.Lock()
_PREV_OI_CACHE: dict[tuple[str, str], tuple[float, bool, float]] = {}
_PREV_OI_INFLIGHT: set[tuple[str, str]] = set()
_PREV_OI_FALLBACK_TTL_SEC = 120.0
_FYERS_BACKOFF_UNTIL = 0.0
_FYERS_EXPIRY_LOCK = threading.Lock()
_FYERS_EXPIRY_CACHE: dict[tuple[str, str], tuple[str, float]] = {}
_FYERS_EXPIRY_TTL_SEC = 1800.0
_FYERS_PREV_OI_LOCK = threading.Lock()
_FYERS_PREV_OI_CACHE: dict[tuple[str, str], tuple[float, bool, float]] = {}
_FYERS_PREV_OI_INFLIGHT: set[tuple[str, str]] = set()
_FYERS_PREV_OI_FALLBACK_TTL_SEC = 120.0
_FYERS_PREV_OI_DISK_FILE = Path(__file__).resolve().parent.parent / "keys" / "fyers_prev_oi_cache.json"
_FYERS_PREV_OI_DISK_LOADED = False
_FYERS_HIST_BACKOFF_UNTIL = 0.0


def _load_fyers_prev_oi_disk_cache(day_key: str) -> None:
    """Load today's persisted previous-session OI cache once (<1ms) for instant startup."""
    global _FYERS_PREV_OI_DISK_LOADED
    if _FYERS_PREV_OI_DISK_LOADED:
        return
    _FYERS_PREV_OI_DISK_LOADED = True
    try:
        if not _FYERS_PREV_OI_DISK_FILE.exists():
            return
        raw = json.loads(_FYERS_PREV_OI_DISK_FILE.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or raw.get("day_key") != day_key:
            return
        entries = raw.get("entries")
        if not isinstance(entries, dict):
            return
        now_mono = time.monotonic()
        for f_sym, val in entries.items():
            try:
                num = float(val)
            except (TypeError, ValueError):
                continue
            if num > 0:
                _FYERS_PREV_OI_CACHE[(str(f_sym), day_key)] = (num, True, now_mono)
    except Exception as exc:
        logger.debug(f"Could not read Fyers prev_oi disk cache: {exc}")


def _save_fyers_prev_oi_disk_cache(day_key: str) -> None:
    """Atomically persist today's real previous-session OI values for instant restarts."""
    try:
        with _FYERS_PREV_OI_LOCK:
            entries = {
                f_sym: val
                for (f_sym, dk), (val, is_real, _) in _FYERS_PREV_OI_CACHE.items()
                if dk == day_key and is_real and val > 0
            }
        if not entries:
            return
        _FYERS_PREV_OI_DISK_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = _FYERS_PREV_OI_DISK_FILE.with_suffix(".tmp")
        tmp_path.write_text(
            json.dumps({"day_key": day_key, "entries": entries}),
            encoding="utf-8",
        )
        tmp_path.replace(_FYERS_PREV_OI_DISK_FILE)
    except Exception as exc:
        logger.debug(f"Could not write Fyers prev_oi disk cache: {exc}")

_CHAIN_CACHE_LOCK = threading.Lock()
_CHAIN_CACHE_TTL_SEC = 4.5
_CHAIN_CACHE: dict[tuple, tuple[float, dict[str, Any], int]] = {}
_CHAIN_INFLIGHT: dict[tuple, threading.Event] = {}


def _slice_cached_chain_response(
    cached_resp: dict[str, Any],
    requested_strike_count: int,
) -> dict[str, Any]:
    """Return a copy of a cached option-chain response sliced to requested_strike_count around ATM."""
    resp = copy.deepcopy(cached_resp)
    chain = resp.get("chain")
    if not isinstance(chain, list) or not chain:
        return resp
    max_len = 2 * requested_strike_count + 1
    if len(chain) <= max_len:
        return resp
    atm_strike = resp.get("atm_strike")
    atm_idx = len(chain) // 2
    if atm_strike is not None:
        best_diff = float("inf")
        for idx, row in enumerate(chain):
            strike = row.get("strike")
            if strike is not None:
                diff = abs(float(strike) - float(atm_strike))
                if diff < best_diff:
                    best_diff = diff
                    atm_idx = idx
    start = max(0, atm_idx - requested_strike_count)
    end = start + max_len
    if end > len(chain):
        end = len(chain)
        start = max(0, end - max_len)
    resp["chain"] = chain[start:end]
    return resp


def _warm_prev_oi_async(
    symbols: list[dict[str, Any]],
    options_exchange: str,
    api_key: str,
    day_key: str,
) -> None:
    """Populate previous-day OI fast in parallel once per day for Shoonya ΔOI."""
    if not symbols or not api_key:
        return

    def _worker() -> None:
        try:
            from services.history_service import get_history

            now_ist = datetime.now(UTC) + timedelta(hours=5, minutes=30)
            end_str = now_ist.strftime("%Y-%m-%d")
            start_str = (now_ist - timedelta(days=7)).strftime("%Y-%m-%d")

            def _fetch_one(sym: str) -> tuple[str, float | None]:
                try:
                    # Shoonya EODChartData (interval='D') carries no OI; TPSeries (1h) does.
                    ok, resp, _ = get_history(
                        symbol=sym,
                        exchange=options_exchange,
                        interval="1h",
                        start_date=start_str,
                        end_date=end_str,
                        api_key=api_key,
                    )
                    rows = (resp.get("data") or []) if ok else []
                    if not rows:
                        return sym, None
                    last_ts = rows[-1].get("timestamp")
                    latest_day = (
                        (datetime.fromtimestamp(int(last_ts), tz=UTC) + timedelta(hours=5, minutes=30)).strftime(
                            "%Y-%m-%d"
                        )
                        if last_ts is not None
                        else day_key
                    )
                    for row in reversed(rows):
                        ts = row.get("timestamp")
                        val = float(row.get("oi") or 0)
                        if ts is not None and val > 0:
                            r_day = (
                                datetime.fromtimestamp(int(ts), tz=UTC) + timedelta(hours=5, minutes=30)
                            ).strftime("%Y-%m-%d")
                            if r_day < latest_day:
                                return sym, val
                    return sym, None
                except Exception:
                    return sym, None

            oi_by_sym = {s["symbol"]: float(s.get("oi") or 0) for s in symbols if s.get("oi", 0) > 0}
            sym_names = list(oi_by_sym.keys())
            with ThreadPoolExecutor(max_workers=4) as pool:
                for sym, prev_oi in pool.map(_fetch_one, sym_names):
                    now_mono = time.monotonic()
                    with _PREV_OI_LOCK:
                        if prev_oi is not None and prev_oi > 0:
                            _PREV_OI_CACHE[(sym, day_key)] = (prev_oi, True, now_mono)
                        else:
                            # Transient error or missing historical OI: keep a short-lived
                            # baseline so ΔOI stays 0 briefly and retries instead of locking
                            # to 0 for the whole day.
                            _PREV_OI_CACHE[(sym, day_key)] = (oi_by_sym[sym], False, now_mono)
                        _PREV_OI_INFLIGHT.discard((sym, day_key))
        except Exception as exc:
            logger.debug(f"Background prev_oi warm skipped: {exc}")
        finally:
            with _PREV_OI_LOCK:
                for item in symbols:
                    _PREV_OI_INFLIGHT.discard((item["symbol"], day_key))

    threading.Thread(target=_worker, daemon=True, name="oi-prev-warm").start()


def _compute_shoonya_oi_changes(
    chain_symbols: list[dict[str, Any]],
    quotes_map: dict[str, dict[str, Any]],
    options_exchange: str,
    api_key: str,
) -> None:
    """Fill missing `oi_change` in quotes_map using cached previous-day OI."""
    day_key = (datetime.now(UTC) + timedelta(hours=5, minutes=30)).strftime("%Y-%m-%d")
    to_warm: list[dict[str, Any]] = []

    with _PREV_OI_LOCK:
        for item in chain_symbols:
            for side in ("ce", "pe"):
                leg = item.get(side)
                if not leg or not leg.get("exists"):
                    continue
                sym = leg["symbol"]
                q = quotes_map.get(sym)
                if not q or "oi_change" in q:
                    continue
                cur_oi = float(q.get("oi") or 0)
                if cur_oi <= 0:
                    continue
                cache_key = (sym, day_key)
                cached_entry = _PREV_OI_CACHE.get(cache_key)
                if cached_entry is not None:
                    prev_val, is_real, cached_ts = cached_entry
                    q["oi_change"] = int(cur_oi - prev_val)
                    if (
                        not is_real
                        and (time.monotonic() - cached_ts) >= _PREV_OI_FALLBACK_TTL_SEC
                        and cache_key not in _PREV_OI_INFLIGHT
                    ):
                        _PREV_OI_INFLIGHT.add(cache_key)
                        to_warm.append({"symbol": sym, "oi": cur_oi})
                elif cache_key not in _PREV_OI_INFLIGHT:
                    _PREV_OI_INFLIGHT.add(cache_key)
                    to_warm.append({"symbol": sym, "oi": cur_oi})

    if to_warm:
        _warm_prev_oi_async(to_warm, options_exchange, api_key, day_key)


def _reference_metadata(symbol: str, exchange: str) -> dict[str, str]:
    """Expose the exact quote identity selected while resolving the chain."""
    return {
        "underlying_symbol": symbol,
        "underlying_exchange": exchange,
    }


def get_strikes_with_labels(
    available_strikes: list[float], atm_strike: float, strike_count: int | None = None
) -> list[dict[str, Any]]:
    """
    Get strikes with labels for CE and PE.

    Args:
        available_strikes: Sorted list of all available strikes
        atm_strike: ATM strike price
        strike_count: Number of strikes above and below ATM. If None, returns all strikes.

    Returns:
        List of dicts with strike, ce_label, and pe_label

    Label Logic:
        - Strike BELOW ATM: CE is ITM, PE is OTM
        - Strike ABOVE ATM: CE is OTM, PE is ITM
        - ATM strike: Both are ATM
    """
    if atm_strike not in available_strikes:
        logger.warning(f"ATM strike {atm_strike} not in available strikes")
        # Return all strikes without proper labels if ATM not found
        return [{"strike": s, "ce_label": "", "pe_label": ""} for s in available_strikes]

    atm_index = available_strikes.index(atm_strike)

    # If strike_count is None, use all strikes; otherwise limit around ATM
    if strike_count is None:
        selected_strikes = available_strikes
    else:
        start_index = max(0, atm_index - strike_count)
        end_index = min(len(available_strikes), atm_index + strike_count + 1)
        selected_strikes = available_strikes[start_index:end_index]

    # Build strikes with labels for both CE and PE
    result = []
    for strike in selected_strikes:
        if strike == atm_strike:
            ce_label = "ATM"
            pe_label = "ATM"
        elif strike < atm_strike:
            # Strikes below ATM: CE is ITM, PE is OTM
            position = atm_index - available_strikes.index(strike)
            ce_label = f"ITM{position}"
            pe_label = f"OTM{position}"
        else:
            # Strikes above ATM: CE is OTM, PE is ITM
            position = available_strikes.index(strike) - atm_index
            ce_label = f"OTM{position}"
            pe_label = f"ITM{position}"

        result.append({"strike": strike, "ce_label": ce_label, "pe_label": pe_label})

    return result


def get_option_symbols_for_chain(
    base_symbol: str, expiry_date: str, strikes_with_labels: list[dict[str, Any]], exchange: str
) -> list[dict[str, Any]]:
    """
    Get CE and PE symbols for each strike from database.

    Args:
        base_symbol: Base symbol (e.g., NIFTY)
        expiry_date: Expiry in DDMMMYY format
        strikes_with_labels: List of dicts with 'strike', 'ce_label', 'pe_label' keys
        exchange: Options exchange (NFO, BFO, etc.)

    Returns:
        List of dicts with strike, ce (with label), pe (with label), and metadata
    """
    chain_symbols = []

    # Convert expiry format for database lookup (DDMMMYY -> DD-MMM-YY)
    # e.g., "28FEB25" -> "28-FEB-25"
    expiry_db_fmt = f"{expiry_date[:2]}-{expiry_date[2:5]}-{expiry_date[5:]}".upper()

    for strike_info in strikes_with_labels:
        strike = strike_info["strike"]
        ce_label = strike_info["ce_label"]
        pe_label = strike_info["pe_label"]

        if exchange.upper() in CRYPTO_EXCHANGES:
            # CRYPTO canonical format: BTC28FEB2580000CE / BTC28FEB2580000PE
            # (Indian F&O-style, no dashes — prefix-match on base symbol)
            underlying_pattern = f"{base_symbol.upper()}%"
            ce_record = (
                db_session.query(SymToken)
                .filter(
                    SymToken.symbol.like(underlying_pattern),
                    SymToken.expiry == expiry_db_fmt,
                    SymToken.strike == strike,
                    SymToken.instrumenttype == "CE",
                    SymToken.exchange.in_(CRYPTO_EXCHANGES),
                )
                .first()
            )
            pe_record = (
                db_session.query(SymToken)
                .filter(
                    SymToken.symbol.like(underlying_pattern),
                    SymToken.expiry == expiry_db_fmt,
                    SymToken.strike == strike,
                    SymToken.instrumenttype == "PE",
                    SymToken.exchange.in_(CRYPTO_EXCHANGES),
                )
                .first()
            )
            strike_int = int(strike) if strike == int(strike) else strike
            ce_symbol = ce_record.symbol if ce_record else f"{base_symbol}-UNKNOWN-{strike_int}-CE"
            pe_symbol = pe_record.symbol if pe_record else f"{base_symbol}-UNKNOWN-{strike_int}-PE"
        else:
            # Construct symbol names (Indian FNO format)
            ce_symbol = construct_option_symbol(base_symbol, expiry_date, strike, "CE")
            pe_symbol = construct_option_symbol(base_symbol, expiry_date, strike, "PE")

            # Query database for both CE and PE
            ce_record = (
                db_session.query(SymToken)
                .filter(SymToken.symbol == ce_symbol, SymToken.exchange == exchange)
                .first()
            )

            pe_record = (
                db_session.query(SymToken)
                .filter(SymToken.symbol == pe_symbol, SymToken.exchange == exchange)
                .first()
            )

        chain_symbols.append(
            {
                "strike": strike,
                "ce": {
                    "symbol": ce_symbol,
                    "label": ce_label,
                    "exists": ce_record is not None,
                    "lotsize": ce_record.lotsize if ce_record else None,
                    "tick_size": ce_record.tick_size if ce_record else None,
                },
                "pe": {
                    "symbol": pe_symbol,
                    "label": pe_label,
                    "exists": pe_record is not None,
                    "lotsize": pe_record.lotsize if pe_record else None,
                    "tick_size": pe_record.tick_size if pe_record else None,
                },
            }
        )

    return chain_symbols


def _forward_from_chain(
    chain: list[dict[str, Any]], atm_strike: float, underlying_ltp: float
) -> float:
    """
    Derive the forward price from the chain's own ATM legs via put-call parity.

    Black-76 prices off the forward, not spot. Indian index futures carry a
    premium over spot, so pricing an index chain off the spot LTP biases every
    delta. The ATM call and put are already in hand, so F = K + (C - P) costs
    nothing extra.

    Falls back to the underlying LTP when the ATM legs have no usable quotes.

    Args:
        chain: Assembled chain rows
        atm_strike: ATM strike
        underlying_ltp: Underlying spot or near-month future price

    Returns:
        Forward price to use for the whole chain
    """
    for row in chain:
        if row.get("strike") != atm_strike:
            continue
        ce = row.get("ce") or {}
        pe = row.get("pe") or {}
        ce_ltp = ce.get("ltp") or 0
        pe_ltp = pe.get("ltp") or 0
        if ce_ltp > 0 and pe_ltp > 0:
            return round(atm_strike + ce_ltp - pe_ltp, 4)
        break

    logger.info("ATM legs unpriced; falling back to underlying LTP as the forward")
    return underlying_ltp


def _attach_chain_greeks(
    chain: list[dict[str, Any]],
    expiry_dt: datetime | None,
    forward_price: float,
    interest_rate: float | None,
) -> None:
    """
    Attach implied_volatility and Greeks to every leg of an assembled chain, in place.

    One vectorized Black-76 pass over the whole ladder. Legs whose Greeks are not
    computable are left without the fields rather than filled with zeros, so a
    caller can tell "no data" from "genuinely zero".

    Args:
        chain: Assembled chain rows, mutated in place
        expiry_dt: Expiry instant, or None if it could not be derived
        forward_price: Forward price for the chain
        interest_rate: Annualized rate percentage, or None for the default
    """
    if expiry_dt is None:
        logger.warning("Skipping chain Greeks: expiry timestamp unavailable")
        return

    time_to_expiry_years, _ = calculate_time_to_expiry(expiry_dt)
    if time_to_expiry_years <= 0:
        logger.info("Skipping chain Greeks: option chain has expired")
        return

    strikes = [row["strike"] for row in chain]
    ce_prices = [(row.get("ce") or {}).get("ltp", 0) for row in chain]
    pe_prices = [(row.get("pe") or {}).get("ltp", 0) for row in chain]

    ce_greeks, pe_greeks = calculate_chain_greeks(
        strikes, ce_prices, pe_prices, forward_price, time_to_expiry_years, interest_rate
    )

    for row, ce_g, pe_g in zip(chain, ce_greeks, pe_greeks, strict=True):
        for leg_key, greeks in (("ce", ce_g), ("pe", pe_g)):
            leg = row.get(leg_key)
            if leg is None or greeks is None:
                continue
            leg["implied_volatility"] = greeks["iv"]
            leg["delta"] = greeks["delta"]
            leg["gamma"] = greeks["gamma"]
            leg["theta"] = greeks["theta"]
            leg["vega"] = greeks["vega"]


def _warm_fyers_prev_oi_async(
    client: Any,
    sym_pairs: list[tuple[str, float]],
    day_key: str,
) -> None:
    """Populate previous-session closing OI via Fyers daily history (oi_flag=1).

    Used when market is closed / rolled over and Fyers optionchain returns
    ``oich == 0`` (``oi == prev_oi``), so ΔOI still displays the last trading
    session's change beside the bars and in the tooltip.
    """
    global _FYERS_HIST_BACKOFF_UNTIL
    if not sym_pairs or client is None or time.monotonic() < _FYERS_HIST_BACKOFF_UNTIL:
        with _FYERS_PREV_OI_LOCK:
            for f_sym, _ in sym_pairs:
                _FYERS_PREV_OI_INFLIGHT.discard((f_sym, day_key))
        return

    def _worker() -> None:
        global _FYERS_HIST_BACKOFF_UNTIL
        try:
            now_ist = datetime.now(UTC) + timedelta(hours=5, minutes=30)
            end_str = now_ist.strftime("%Y-%m-%d")
            start_str = (now_ist - timedelta(days=10)).strftime("%Y-%m-%d")

            # Highest-OI strikes first so key levels populate within the first 1-2s.
            ordered_pairs = sorted(sym_pairs, key=lambda item: item[1], reverse=True)
            # Fyers Standard plan caps API calls at 5 req/s; pace at ~3.8 req/s so
            # background warming stays under the limit and never stalls optionchain.
            min_interval_sec = 0.26
            last_call_ts = 0.0
            added_real = False

            for f_sym, fallback_oi in ordered_pairs:
                if time.monotonic() < _FYERS_HIST_BACKOFF_UNTIL:
                    with _FYERS_PREV_OI_LOCK:
                        _FYERS_PREV_OI_CACHE[(f_sym, day_key)] = (
                            fallback_oi,
                            False,
                            time.monotonic(),
                        )
                        _FYERS_PREV_OI_INFLIGHT.discard((f_sym, day_key))
                    continue

                prev_val: float | None = None
                for attempt in range(2):
                    wait = min_interval_sec - (time.monotonic() - last_call_ts)
                    if wait > 0:
                        time.sleep(wait)
                    last_call_ts = time.monotonic()
                    try:
                        resp = client.history(
                            {
                                "symbol": f_sym,
                                "resolution": "D",
                                "date_format": "1",
                                "range_from": start_str,
                                "range_to": end_str,
                                "cont_flag": "0",
                                "oi_flag": "1",
                            }
                        )
                        if not isinstance(resp, dict) or resp.get("s") != "ok":
                            code = resp.get("code") if isinstance(resp, dict) else None
                            msg = str(
                                resp.get("message", "") if isinstance(resp, dict) else ""
                            ).lower()
                            if code in (-360, 429) or "limit" in msg:
                                if attempt == 0:
                                    time.sleep(1.2)
                                    last_call_ts = time.monotonic()
                                    continue
                                _FYERS_HIST_BACKOFF_UNTIL = time.monotonic() + 30.0
                            break
                        candles = resp.get("candles") or []
                        if len(candles) >= 2 and len(candles[-2]) >= 7:
                            val = float(candles[-2][6] or 0)
                            if val > 0:
                                prev_val = val
                        break
                    except Exception:
                        break

                now_mono = time.monotonic()
                with _FYERS_PREV_OI_LOCK:
                    if prev_val is not None and prev_val > 0:
                        _FYERS_PREV_OI_CACHE[(f_sym, day_key)] = (prev_val, True, now_mono)
                        added_real = True
                    else:
                        _FYERS_PREV_OI_CACHE[(f_sym, day_key)] = (
                            fallback_oi,
                            False,
                            now_mono,
                        )
                    _FYERS_PREV_OI_INFLIGHT.discard((f_sym, day_key))
            if added_real:
                _save_fyers_prev_oi_disk_cache(day_key)
        except Exception as exc:
            logger.debug(f"Fyers prev_oi warm skipped: {exc}")
        finally:
            with _FYERS_PREV_OI_LOCK:
                for f_sym, _ in sym_pairs:
                    _FYERS_PREV_OI_INFLIGHT.discard((f_sym, day_key))

    threading.Thread(target=_worker, daemon=True, name="fyers-prev-oi-warm").start()


def _try_fyers_option_quotes_map(
    base_symbol: str,
    options_exchange: str,
    final_expiry: str,
    chain_symbols: list[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Fast-path: populate quotes_map for all strikes in 1 Fyers optionchain call (~0.1s)."""
    global _FYERS_BACKOFF_UNTIL
    if time.monotonic() < _FYERS_BACKOFF_UNTIL:
        return {}
    try:
        from broker.fyers_auto_login import get_fyers_client
        from services.hybrid_data_router import to_fyers_symbol

        client = get_fyers_client()
        if client is None:
            return {}

        spot_exch = (
            "NSE_INDEX"
            if base_symbol.upper() in ("NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50")
            else ("BSE_INDEX" if base_symbol.upper() in ("SENSEX", "BANKEX", "SENSEX50") else ("BSE" if options_exchange == "BFO" else "NSE"))
        )
        fyers_sym = to_fyers_symbol(base_symbol, spot_exch)
        strike_count = max(10, min(50, len(chain_symbols)))

        target_dt = ""
        cached_expiry_ts = ""
        if final_expiry:
            try:
                target_dt = datetime.strptime(final_expiry.upper(), "%d%b%y").strftime("%d-%m-%Y")
                with _FYERS_EXPIRY_LOCK:
                    exp_cached = _FYERS_EXPIRY_CACHE.get((fyers_sym, target_dt))
                    if exp_cached and (time.monotonic() - exp_cached[1]) < _FYERS_EXPIRY_TTL_SEC:
                        cached_expiry_ts = exp_cached[0]
            except Exception:
                target_dt = ""

        # Use cached expiry timestamp so we make 1 Fyers HTTP call instead of 2 per refresh.
        resp = client.optionchain(
            {"symbol": fyers_sym, "strikecount": strike_count, "timestamp": cached_expiry_ts}
        )
        if not isinstance(resp, dict) or resp.get("s") != "ok":
            code = resp.get("code") if isinstance(resp, dict) else None
            msg = str(resp.get("message", "") if isinstance(resp, dict) else "").lower()
            if code in (-360, 429) or "limit" in msg:
                is_daily = "requests/day" in msg or "daily" in msg
                _FYERS_BACKOFF_UNTIL = time.monotonic() + (3600.0 if is_daily else 120.0)
                logger.warning(
                    "Fyers optionchain %s limit reached; using Shoonya fallback (%s)",
                    "daily" if is_daily else "rate",
                    "1h backoff" if is_daily else "2m backoff",
                )
            return {}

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
            # Skip second call when resp already returned the requested (nearest) expiry.
            first_date = str(expiry_list[0].get("date") or "") if expiry_list else ""
            if expiry_ts and target_dt != first_date:
                resp2 = client.optionchain(
                    {"symbol": fyers_sym, "strikecount": strike_count, "timestamp": expiry_ts}
                )
                if isinstance(resp2, dict) and resp2.get("s") == "ok":
                    data = resp2.get("data") or {}

        # Map (strike_float, "CE"|"PE") -> (Fyers quote dict, fyers_option_symbol)
        fyers_by_key: dict[tuple[float, str], tuple[dict[str, Any], str]] = {}
        any_nonzero_oich = False
        for row in data.get("optionsChain") or []:
            s = row.get("strike_price")
            otype = str(row.get("option_type") or "").upper()
            if s is None or float(s) <= 0 or otype not in ("CE", "PE"):
                continue
            ltp = float(row.get("ltp") or 0)
            ltpch = float(row.get("ltpch") or 0)
            oi_val = int(row.get("oi") or 0)
            oich_val = int(row.get("oich") or 0)
            if oich_val != 0:
                any_nonzero_oich = True
            fyers_opt_sym = str(row.get("symbol") or "")
            fyers_by_key[(float(s), otype)] = (
                {
                    "ltp": ltp,
                    "bid": float(row.get("bid") or 0),
                    "ask": float(row.get("ask") or 0),
                    "bid_qty": 0,
                    "ask_qty": 0,
                    "open": 0,
                    "high": 0,
                    "low": 0,
                    "prev_close": round(ltp - ltpch, 2) if ltp > 0 else 0,
                    "volume": int(row.get("volume") or 0),
                    "oi": oi_val,
                    "oi_change": oich_val,
                },
                fyers_opt_sym,
            )

        out: dict[str, dict[str, Any]] = {}
        missing_for_warm: list[tuple[str, float]] = []
        day_key = (datetime.now(UTC) + timedelta(hours=5, minutes=30)).strftime("%Y-%m-%d")
        if not any_nonzero_oich:
            with _FYERS_PREV_OI_LOCK:
                _load_fyers_prev_oi_disk_cache(day_key)

        for item in chain_symbols:
            strike_f = float(item["strike"])
            for side, otype in (("ce", "CE"), ("pe", "PE")):
                if not (item[side]["exists"] and (strike_f, otype) in fyers_by_key):
                    continue
                q_dict, f_sym = fyers_by_key[(strike_f, otype)]
                if not any_nonzero_oich and f_sym and q_dict["oi"] > 0:
                    cache_key = (f_sym, day_key)
                    with _FYERS_PREV_OI_LOCK:
                        entry = _FYERS_PREV_OI_CACHE.get(cache_key)
                        if entry is not None:
                            prev_val, is_real, cached_ts = entry
                            if prev_val > 0:
                                q_dict["oi_change"] = int(q_dict["oi"] - prev_val)
                            if (
                                not is_real
                                and (time.monotonic() - cached_ts) >= _FYERS_PREV_OI_FALLBACK_TTL_SEC
                                and cache_key not in _FYERS_PREV_OI_INFLIGHT
                            ):
                                _FYERS_PREV_OI_INFLIGHT.add(cache_key)
                                missing_for_warm.append((f_sym, float(q_dict["oi"])))
                        elif cache_key not in _FYERS_PREV_OI_INFLIGHT:
                            _FYERS_PREV_OI_INFLIGHT.add(cache_key)
                            missing_for_warm.append((f_sym, float(q_dict["oi"])))
                out[item[side]["symbol"]] = q_dict

        if missing_for_warm:
            _warm_fyers_prev_oi_async(client, missing_for_warm, day_key)
        return out
    except Exception as exc:
        logger.debug(f"Fyers option chain fast-path skipped: {exc}")
        return {}


def get_option_chain(
    underlying: str,
    exchange: str,
    expiry_date: str,
    strike_count: int,
    api_key: str,
    with_quotes: bool = True,
    with_greeks: bool = False,
    interest_rate: float | None = None,
) -> tuple[bool, dict[str, Any], int]:
    """
    Main function to get option chain data.

    Args:
        underlying: Underlying symbol (e.g., NIFTY, BANKNIFTY, RELIANCE)
        exchange: Exchange (NSE_INDEX, NSE, NFO, BSE_INDEX, BSE, BFO, MCX, CDS)
        expiry_date: Expiry date in DDMMMYY format (e.g., 28NOV25)
        strike_count: Number of strikes above and below ATM
        api_key: OpenAlgo API key
        with_quotes: When True (default) fetch live per-strike quotes via the broker.
            When False, build the strike ladder + ATM + symbols/lotsize/tick purely from
            cache/DB (one underlying LTP only) and leave price fields at 0 — used by the
            scalping ladder, which streams live prices over the WebSocket feed instead of
            paying for a slow per-strike broker multiquote.
        with_greeks: When True, attach implied_volatility plus delta/gamma/theta/vega to
            every leg. Computed from the quotes already fetched via one vectorized
            Black-76 pass, so it costs no extra broker calls. Ignored when
            with_quotes is False, since there are no prices to invert.
        interest_rate: Risk-free rate as an annualized percentage, used only for Greeks.
            Defaults to the exchange default (0).

    Returns:
        Tuple of (success, response_data, status_code)
    """
    broker_key = ""
    if api_key:
        _auth, _feed, _broker = get_auth_token_broker(api_key, include_feed_token=True)
        if _auth is None:
            return False, {"status": "error", "message": "Invalid openalgo apikey"}, 403
        broker_key = (_broker or "").strip().lower()
    else:
        broker_key = hashlib.sha256((api_key or "").encode()).hexdigest()

    norm_underlying = (underlying or "").strip().upper()
    norm_exchange = (exchange or "").strip().upper()
    norm_expiry = (expiry_date or "").strip().upper()
    req_quotes = bool(with_quotes)
    req_greeks = bool(with_greeks)
    cache_key = (
        broker_key,
        norm_underlying,
        norm_exchange,
        norm_expiry,
        strike_count,
        req_quotes,
        req_greeks,
        interest_rate,
    )
    is_leader = False
    inflight_event: threading.Event | None = None
    now_mono = time.monotonic()
    with _CHAIN_CACHE_LOCK:
        cached = _CHAIN_CACHE.get(cache_key)
        if cached and (now_mono - cached[0]) < _CHAIN_CACHE_TTL_SEC:
            return True, copy.deepcopy(cached[1]), cached[2]
        # Reuse any fresh superset cache entry (larger strike_count or with_greeks=True)
        for k, v in _CHAIN_CACHE.items():
            if (now_mono - v[0]) >= _CHAIN_CACHE_TTL_SEC:
                continue
            if (
                k[0] == broker_key
                and k[1] == norm_underlying
                and k[2] == norm_exchange
                and k[3] == norm_expiry
                and k[4] >= strike_count
                and k[5] == req_quotes
                and (k[6] or not req_greeks)
                and k[7] == interest_rate
            ):
                return True, _slice_cached_chain_response(v[1], strike_count), v[2]
        inflight_event = _CHAIN_INFLIGHT.get(cache_key)
        if inflight_event is None:
            inflight_event = threading.Event()
            _CHAIN_INFLIGHT[cache_key] = inflight_event
            is_leader = True

    if not is_leader and inflight_event is not None:
        inflight_event.wait(timeout=15.0)
        with _CHAIN_CACHE_LOCK:
            cached = _CHAIN_CACHE.get(cache_key)
            if cached:
                return True, copy.deepcopy(cached[1]), cached[2]

    try:
        success, response_data, status_code = _fetch_option_chain_uncached(
            underlying=underlying,
            exchange=exchange,
            expiry_date=expiry_date,
            strike_count=strike_count,
            api_key=api_key,
            with_quotes=with_quotes,
            with_greeks=with_greeks,
            interest_rate=interest_rate,
        )
        if success and status_code == 200:
            now_done = time.monotonic()
            with _CHAIN_CACHE_LOCK:
                if len(_CHAIN_CACHE) > 64:
                    expired = [
                        k for k, v in _CHAIN_CACHE.items() if (now_done - v[0]) >= _CHAIN_CACHE_TTL_SEC
                    ]
                    for k in expired:
                        _CHAIN_CACHE.pop(k, None)
                _CHAIN_CACHE[cache_key] = (now_done, copy.deepcopy(response_data), status_code)
        return success, response_data, status_code
    finally:
        if is_leader and inflight_event is not None:
            with _CHAIN_CACHE_LOCK:
                _CHAIN_INFLIGHT.pop(cache_key, None)
                inflight_event.set()


def _fetch_option_chain_uncached(
    underlying: str,
    exchange: str,
    expiry_date: str,
    strike_count: int,
    api_key: str,
    with_quotes: bool = True,
    with_greeks: bool = False,
    interest_rate: float | None = None,
) -> tuple[bool, dict[str, Any], int]:
    """Uncached option chain fetch executed by the singleflight leader."""
    try:
        # Step 1: Parse underlying symbol
        base_symbol, embedded_expiry = parse_underlying_symbol(underlying)
        final_expiry = embedded_expiry or expiry_date

        if not final_expiry:
            return False, {"status": "error", "message": "Expiry date is required."}, 400

        # Step 2: Determine quote exchange for underlying LTP
        quote_exchange = exchange
        if exchange.upper() in ["NFO", "BFO"]:
            if base_symbol in [
                "NIFTY",
                "BANKNIFTY",
                "FINNIFTY",
                "MIDCPNIFTY",
                "NIFTYNXT50",
                "INDIAVIX",
            ]:
                quote_exchange = "NSE_INDEX"
            elif base_symbol in ["SENSEX", "BANKEX", "SENSEX50"]:
                quote_exchange = "BSE_INDEX"
            else:
                quote_exchange = "NSE" if exchange.upper() == "NFO" else "BSE"
        elif exchange.upper() in CRYPTO_EXCHANGES:
            # CRYPTO: look up the canonical perpetual symbol from cache (e.g. BTC -> BTCUSDFUT)
            quote_exchange = exchange.upper()
            _perp = fno_search_symbols(
                query=f"{base_symbol}USDFUT",
                exchange=exchange,
                instrumenttype=INSTRUMENT_PERPFUT,
                limit=1,
            )
            if not _perp:
                return (
                    False,
                    {
                        "status": "error",
                        "message": f"No perpetual futures found for {base_symbol} on {exchange}",
                    },
                    404,
                )
            quote_symbol = _perp[0]["symbol"]

        elif exchange.upper() in NO_SPOT_EXCHANGES:
            # MCX and the currency segments list no spot instrument: there is a
            # CRUDEOIL19AUG26FUT but no plain CRUDEOIL, so a spot quote returns
            # nothing and the chain comes back with no underlying price at all.
            # The near-month future is the pricing reference instead.
            quote_exchange = exchange.upper()
            resolved = resolve_underlying_quote(base_symbol, quote_exchange)
            if resolved is None:
                return (
                    False,
                    {
                        "status": "error",
                        "message": (
                            f"No unexpired futures found for {base_symbol} on "
                            f"{quote_exchange}. {quote_exchange} options are priced "
                            "against the near-month future, which this product does "
                            "not currently have."
                        ),
                    },
                    404,
                )
            quote_symbol, quote_exchange = resolved
            logger.info(
                f"{exchange.upper()} has no spot; pricing {base_symbol} against {quote_symbol}"
            )

        if exchange.upper() not in CRYPTO_EXCHANGES and exchange.upper() not in NO_SPOT_EXCHANGES:
            # Use base symbol for index quotes (non-Delta)
            quote_symbol = base_symbol if embedded_expiry else underlying

        # Step 3: Fetch underlying LTP
        logger.info(f"Fetching LTP for {quote_symbol} on {quote_exchange}")
        if exchange.upper() in CRYPTO_EXCHANGES:
            # Initialise broker auth/module once here and reuse in Step 8 for the
            # option multiquote fetch.  Doing it once avoids a duplicate DB query
            # and module import inside the same request.
            _auth, _feed, _broker = get_auth_token_broker(api_key, include_feed_token=True)
            if _auth is None:
                return False, {"status": "error", "message": "Invalid openalgo apikey"}, 403
            _bmod = import_broker_module(_broker)
            if _bmod is None:
                return False, {"status": "error", "message": "Broker module not found"}, 404
            _dh = _bmod.BrokerData(_auth)
            try:
                _q = _dh.get_quotes(quote_symbol, quote_exchange)
                quote_response = {"data": _q}
                success = True
                status_code = 200
            except BrokerBusyError:
                raise
            except Exception as _e:
                return (
                    False,
                    {"status": "error", "message": f"Failed to fetch LTP for {quote_symbol}: {_e}"},
                    500,
                )
        else:
            success, quote_response, status_code = get_quotes(
                symbol=quote_symbol, exchange=quote_exchange, api_key=api_key
            )

        if not success:
            return (
                False,
                {
                    "status": "error",
                    "message": f"Failed to fetch LTP for {quote_symbol}: {quote_response.get('message', 'Unknown error')}",
                },
                status_code,
            )

        underlying_data = quote_response.get("data", {})
        underlying_ltp = underlying_data.get("ltp")
        underlying_prev_close = underlying_data.get("prev_close", 0)
        if underlying_ltp is None:
            return (
                False,
                {"status": "error", "message": f"Could not determine LTP for {quote_symbol}"},
                500,
            )

        logger.info(f"Underlying LTP: {underlying_ltp}, Prev Close: {underlying_prev_close}")

        # Step 4: Get options exchange and available strikes
        options_exchange = get_option_exchange(quote_exchange)

        # Get strikes for CE (same strikes will work for PE)
        available_strikes = get_available_strikes(base_symbol, final_expiry, "CE", options_exchange)

        if not available_strikes:
            return (
                False,
                {
                    "status": "error",
                    "message": f"No strikes found for {base_symbol} expiring {final_expiry}. Please check expiry date or update master contract.",
                },
                404,
            )

        # Step 5: Find ATM and get strikes around it
        atm_strike = find_atm_strike_from_actual(underlying_ltp, available_strikes)
        if atm_strike is None:
            return False, {"status": "error", "message": "Failed to determine ATM strike"}, 500

        strikes_with_labels = get_strikes_with_labels(available_strikes, atm_strike, strike_count)
        logger.info(
            f"Selected {len(strikes_with_labels)} strikes (strike_count={'all' if strike_count is None else strike_count})"
        )

        # Step 6: Get symbol details for all strikes
        chain_symbols = get_option_symbols_for_chain(
            base_symbol, final_expiry, strikes_with_labels, options_exchange
        )

        # Step 7: Build list of symbols for multiquotes
        symbols_to_fetch = []
        for item in chain_symbols:
            if item["ce"]["exists"]:
                symbols_to_fetch.append(
                    {"symbol": item["ce"]["symbol"], "exchange": options_exchange}
                )
            if item["pe"]["exists"]:
                symbols_to_fetch.append(
                    {"symbol": item["pe"]["symbol"], "exchange": options_exchange}
                )

        if not symbols_to_fetch:
            return (
                False,
                {
                    "status": "error",
                    "message": "No valid option symbols found for the given parameters",
                },
                404,
            )

        # Step 8: Fetch live quotes for all options via multiquotes. Skipped when
        # with_quotes=False (e.g. the scalping ladder) — the structure is built from
        # cache/DB and live prices stream over the WebSocket feed, avoiding a slow
        # per-strike broker multiquote (e.g. Flattrade throttles to 10 quotes/sec).
        quotes_map = {}
        quotes_response: dict = {}
        success = False
        if with_quotes:
            logger.info(f"Fetching quotes for {len(symbols_to_fetch)} option symbols")
            if exchange.upper() in CRYPTO_EXCHANGES:
                # Reuse _auth, _bmod, _dh already initialised in Step 3 — no second
                # DB query or module import needed.
                try:
                    _results = []
                    for _item in symbols_to_fetch:
                        try:
                            _oq = _dh.get_quotes(_item["symbol"], _item["exchange"])
                            _results.append(
                                {
                                    "symbol": _item["symbol"],
                                    "exchange": _item["exchange"],
                                    "data": _oq,
                                }
                            )
                        except BrokerBusyError:
                            # Every symbol after this one would be refused too.
                            raise
                        except Exception as _qe:
                            logger.warning(f"[CRYPTO] Quote error for {_item['symbol']}: {_qe}")
                            _results.append(
                                {
                                    "symbol": _item["symbol"],
                                    "exchange": _item["exchange"],
                                    "error": str(_qe),
                                }
                            )
                    quotes_response = {"status": "success", "results": _results}
                    success = True
                    status_code = 200
                except BrokerBusyError:
                    raise
                except Exception as _e:
                    return (
                        False,
                        {"status": "error", "message": f"Failed to fetch option quotes: {_e}"},
                        500,
                    )
            else:
                fyers_map = _try_fyers_option_quotes_map(
                    base_symbol, options_exchange, final_expiry, chain_symbols
                )
                if fyers_map:
                    quotes_map = fyers_map
                    success = True
                    status_code = 200
                else:
                    success, quotes_response, status_code = get_multiquotes(
                        symbols=symbols_to_fetch, api_key=api_key
                    )
                    if not success and is_broker_busy(status_code):
                        # Refused before reaching the broker (gthread only).
                        # A chain of zero prices would look like a dead
                        # market, so say what happened instead.
                        return False, quotes_response, status_code

            # Build the quote lookup map from whichever branch produced results.
            if not quotes_map and success and "results" in quotes_response:
                for result in quotes_response["results"]:
                    symbol = result.get("symbol")
                    if symbol:
                        # Handle both formats: direct data or nested data
                        if "data" in result:
                            quotes_map[symbol] = result["data"]
                        elif "error" not in result:
                            quotes_map[symbol] = result
            if quotes_map:
                _compute_shoonya_oi_changes(chain_symbols, quotes_map, options_exchange, api_key)
        else:
            logger.info(
                f"Structure-only option chain ({len(symbols_to_fetch)} symbols); skipping live quotes"
            )

        # Step 9: Build final chain response
        chain = []
        for item in chain_symbols:
            strike_data = {"strike": item["strike"]}

            # CE data (label inside CE object)
            ce_symbol = item["ce"]["symbol"]
            if item["ce"]["exists"]:
                ce_quote = quotes_map.get(ce_symbol, {})
                strike_data["ce"] = {
                    "symbol": ce_symbol,
                    "label": item["ce"]["label"],
                    "ltp": ce_quote.get("ltp", 0),
                    "bid": ce_quote.get("bid", 0),
                    "ask": ce_quote.get("ask", 0),
                    "bid_qty": ce_quote.get("bid_qty", 0),
                    "ask_qty": ce_quote.get("ask_qty", 0),
                    "open": ce_quote.get("open", 0),
                    "high": ce_quote.get("high", 0),
                    "low": ce_quote.get("low", 0),
                    "prev_close": ce_quote.get("prev_close", 0),
                    "volume": ce_quote.get("volume", 0),
                    "oi": ce_quote.get("oi", 0),
                    "oi_change": ce_quote.get("oi_change", 0),
                    "lotsize": item["ce"]["lotsize"],
                    "tick_size": item["ce"]["tick_size"],
                }
            else:
                strike_data["ce"] = None

            # PE data (label inside PE object)
            pe_symbol = item["pe"]["symbol"]
            if item["pe"]["exists"]:
                pe_quote = quotes_map.get(pe_symbol, {})
                strike_data["pe"] = {
                    "symbol": pe_symbol,
                    "label": item["pe"]["label"],
                    "ltp": pe_quote.get("ltp", 0),
                    "bid": pe_quote.get("bid", 0),
                    "ask": pe_quote.get("ask", 0),
                    "bid_qty": pe_quote.get("bid_qty", 0),
                    "ask_qty": pe_quote.get("ask_qty", 0),
                    "open": pe_quote.get("open", 0),
                    "high": pe_quote.get("high", 0),
                    "low": pe_quote.get("low", 0),
                    "prev_close": pe_quote.get("prev_close", 0),
                    "volume": pe_quote.get("volume", 0),
                    "oi": pe_quote.get("oi", 0),
                    "oi_change": pe_quote.get("oi_change", 0),
                    "lotsize": item["pe"]["lotsize"],
                    "tick_size": item["pe"]["tick_size"],
                }
            else:
                strike_data["pe"] = None

            chain.append(strike_data)

        # The exact expiry instant, so callers computing time to expiry themselves
        # (the browser, for one) do not have to re-derive each exchange's cut-off.
        expiry_dt = None
        expiry_ts = None
        forward_price = None
        try:
            expiry_dt = get_expiry_datetime(final_expiry, options_exchange)
            expiry_ts = int(expiry_dt.timestamp())
        except ValueError:
            logger.warning(f"Could not derive expiry timestamp from {final_expiry}")

        if with_quotes and with_greeks:
            forward_price = _forward_from_chain(chain, atm_strike, underlying_ltp)
            _attach_chain_greeks(chain, expiry_dt, forward_price, interest_rate)

        return (
            True,
            {
                "status": "success",
                "underlying": base_symbol,
                **_reference_metadata(quote_symbol, quote_exchange),
                "underlying_ltp": underlying_ltp,
                "underlying_prev_close": underlying_prev_close,
                "expiry_date": final_expiry,
                "expiry_ts": expiry_ts,
                # Lets a client correct for its own clock skew before computing
                # time to expiry, which otherwise silently biases every Greek.
                "server_ts": int(datetime.now(UTC).timestamp()),
                "atm_strike": atm_strike,
                "quotes_included": with_quotes,
                "greeks_included": bool(with_quotes and with_greeks),
                "forward_price": forward_price,
                "chain": chain,
            },
            200,
        )

    except BrokerBusyError as e:
        return broker_busy_result(e, "Option chain request")
    except Exception as e:
        logger.exception(f"Error in get_option_chain: {e}")
        return (
            False,
            {
                "status": "error",
                "message": f"An error occurred while fetching option chain: {str(e)}",
            },
            500,
        )
