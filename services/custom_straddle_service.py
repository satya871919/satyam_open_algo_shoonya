"""
Custom Straddle Simulation Service
Simulates an intraday short ATM straddle with automated adjustments.

For each trading day:
1. ENTRY at first candle — sell ATM CE + PE
2. ADJUSTMENT when spot moves >= N points from entry strike — exit old, enter new ATM
3. EXIT at last candle — close position

Tracks cumulative PnL across days and returns a time series + trade log.
"""

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import copy
import hashlib
import threading
import time
from typing import Any

import pandas as pd
import pytz

from database.token_db_enhanced import fno_search_symbols
from services.history_service import get_history
from services.option_symbol_service import (
    construct_crypto_option_symbol,
    construct_option_symbol,
    find_atm_strike_from_actual,
    get_available_strikes,
    get_option_exchange,
)
from services.straddle_chart_service import (
    NO_SPOT_EXCHANGES,
    _CACHE_LOCK as _SHARED_LEG_LOCK,
    _LEG_CACHE as _SHARED_LEG_CACHE,
    _cache_ttl_sec,
    _calculate_days_to_expiry,
    _convert_timestamp_to_ist,
    _get_quote_exchange,
    resolve_underlying_quote,
)
from services.strategy_chart_service import _resolve_trading_window
from utils.constants import CRYPTO_EXCHANGES, INSTRUMENT_PERPFUT
from utils.logging import get_logger

logger = get_logger(__name__)

_SIM_CACHE_LOCK = threading.Lock()
_SIM_CACHE: dict[tuple, tuple[float, float, dict[str, Any], int]] = {}
_SIM_INFLIGHT: dict[tuple, threading.Event] = {}


def get_custom_straddle_simulation(
    underlying,
    exchange,
    expiry_date,
    interval,
    api_key,
    days=1,
    adjustment_points=50,
    lot_size=65,
    lots=1,
):
    """
    Simulate an intraday short ATM straddle with N-point adjustments.

    Returns:
        Tuple of (success, response_dict, status_code)
    """
    ist = pytz.timezone("Asia/Kolkata")
    from datetime import datetime as _dt

    now_ist = _dt.now(ist)
    key_hash = hashlib.sha256((api_key or "").encode()).hexdigest()
    days_int = max(1, int(days))
    cache_key = (
        key_hash,
        (underlying or "").strip().upper(),
        (exchange or "").strip().upper(),
        (expiry_date or "").strip().upper(),
        (interval or "").strip(),
        days_int,
        adjustment_points,
        lot_size,
        lots,
    )

    is_leader = False
    inflight_event: threading.Event | None = None
    now_mono = time.monotonic()
    with _SIM_CACHE_LOCK:
        cached = _SIM_CACHE.get(cache_key)
        if cached and (now_mono - cached[0]) < cached[1]:
            return True, copy.deepcopy(cached[2]), cached[3]
        inflight_event = _SIM_INFLIGHT.get(cache_key)
        if inflight_event is None:
            inflight_event = threading.Event()
            _SIM_INFLIGHT[cache_key] = inflight_event
            is_leader = True

    if not is_leader and inflight_event is not None:
        inflight_event.wait(timeout=45.0)
        with _SIM_CACHE_LOCK:
            cached = _SIM_CACHE.get(cache_key)
            if cached:
                return True, copy.deepcopy(cached[2]), cached[3]

    try:
        success, response_dict, status_code = _compute_custom_straddle_simulation(
            underlying=underlying,
            exchange=exchange,
            expiry_date=expiry_date,
            interval=interval,
            api_key=api_key,
            key_hash=key_hash,
            days=days_int,
            adjustment_points=adjustment_points,
            lot_size=lot_size,
            lots=lots,
            ist=ist,
            now_ist=now_ist,
        )
        if success and status_code == 200:
            ttl = _cache_ttl_sec(now_ist)
            done_mono = time.monotonic()
            with _SIM_CACHE_LOCK:
                if len(_SIM_CACHE) > 64:
                    expired = [k for k, v in _SIM_CACHE.items() if (done_mono - v[0]) >= v[1]]
                    for k in expired:
                        _SIM_CACHE.pop(k, None)
                _SIM_CACHE[cache_key] = (done_mono, ttl, copy.deepcopy(response_dict), status_code)
        return success, response_dict, status_code
    finally:
        if is_leader and inflight_event is not None:
            with _SIM_CACHE_LOCK:
                _SIM_INFLIGHT.pop(cache_key, None)
                inflight_event.set()


def _compute_custom_straddle_simulation(
    underlying,
    exchange,
    expiry_date,
    interval,
    api_key,
    key_hash,
    days,
    adjustment_points,
    lot_size,
    lots,
    ist,
    now_ist,
):
    """Uncached simulation using pre-trimmed window, shared leg cache, and parallel fetch."""
    try:
        # Generous calendar window for underlying discovery; we immediately trim
        # to the last `days` distinct trading dates BEFORE fetching option legs.
        start_date_str, end_date_str = _resolve_trading_window(days, ist)

        quantity = lot_size * lots
        base_symbol = underlying.upper()
        quote_exchange = _get_quote_exchange(base_symbol, exchange)
        options_exchange = get_option_exchange(quote_exchange)

        # One chain, so a later branch cannot overwrite an earlier resolution.
        if exchange.upper() in CRYPTO_EXCHANGES:
            # Crypto perpetual symbol lookup (e.g. BTC -> BTCUSDFUT)
            _perp = fno_search_symbols(
                query=f"{base_symbol}USDFUT", exchange=exchange, instrumenttype=INSTRUMENT_PERPFUT, limit=1
            )
            if not _perp:
                return False, {"status": "error", "message": f"No perpetual futures found for {base_symbol}"}, 404
            underlying_quote_symbol = _perp[0]["symbol"]
        elif exchange.upper() in NO_SPOT_EXCHANGES:
            # MCX and the currency segments have no tradable spot, so the
            # near-month future is both the quote and the history reference.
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

        # Get available strikes
        available_strikes = get_available_strikes(
            base_symbol, expiry_date.upper(), "CE", options_exchange
        )
        if not available_strikes:
            return False, {
                "status": "error",
                "message": f"No strikes found for {base_symbol} {expiry_date} on {options_exchange}",
            }, 404

        # Fetch underlying history
        success_u, resp_u, _ = get_history(
            symbol=underlying_quote_symbol, exchange=quote_exchange,
            interval=interval, start_date=start_date_str,
            end_date=end_date_str, api_key=api_key,
        )
        if not success_u:
            return False, {
                "status": "error",
                "message": f"Failed to fetch underlying history: {resp_u.get('message', 'Unknown')}",
            }, 400

        df_underlying = pd.DataFrame(resp_u.get("data", []))
        if df_underlying.empty:
            return False, {"status": "error", "message": "No underlying history data"}, 404

        df_underlying = _convert_timestamp_to_ist(df_underlying)
        if df_underlying is None:
            return False, {"status": "error", "message": "Failed to parse timestamps"}, 500

        # Trim underlying to the last N distinct IST trading dates BEFORE
        # picking ATM strikes or fetching option histories — avoids wasting
        # broker calls on discarded older days/strikes.
        if days > 0 and not df_underlying.empty:
            date_series = df_underlying.index.date
            unique_dates = sorted(set(date_series))
            if len(unique_dates) > days:
                keep_dates = set(unique_dates[-days:])
                df_underlying = df_underlying[[d in keep_dates for d in date_series]]

        opt_start_date = df_underlying.index[0].strftime("%Y-%m-%d")
        opt_end_date = df_underlying.index[-1].strftime("%Y-%m-%d")

        # Compute ATM per candle (fast list iteration)
        u_times = df_underlying.index.tolist()
        u_closes = df_underlying["close"].astype(float).tolist()
        atm_per_row = [
            find_atm_strike_from_actual(close_price, available_strikes)
            for close_price in u_closes
        ]

        unique_strikes = sorted(set(s for s in atm_per_row if s is not None))
        if not unique_strikes:
            return False, {"status": "error", "message": "Could not determine ATM strikes"}, 400

        # Fetch option history using shared leg cache (shared with Straddle Chart!)
        # and bounded concurrency so Adj Points / Lot tweaks are instant.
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
        with _SHARED_LEG_LOCK:
            for strike in unique_strikes:
                for side_key, opt_type in (("ce", "CE"), ("pe", "PE")):
                    opt_sym = _build_sym(base_symbol, expiry_date.upper(), strike, opt_type)
                    leg_key = (key_hash, opt_sym, options_exchange, interval, opt_start_date, opt_end_date)
                    cached_leg = _SHARED_LEG_CACHE.get(leg_key)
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
            workers = min(3, len(leg_tasks))
            with ThreadPoolExecutor(max_workers=workers) as pool:
                results = list(pool.map(_fetch_leg, leg_tasks))
            done_mono = time.monotonic()
            with _SHARED_LEG_LOCK:
                if len(_SHARED_LEG_CACHE) > 256:
                    expired = [k for k, v in _SHARED_LEG_CACHE.items() if (done_mono - v[0]) >= v[1]]
                    for k in expired:
                        _SHARED_LEG_CACHE.pop(k, None)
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
                        _SHARED_LEG_CACHE[leg_key] = (done_mono, ttl, lookup)

        # ── Simulation ──────────────────────────────────────────────
        # Group candles by trading day (fast zip iteration)
        daily_candles = defaultdict(list)
        for ts, spot, atm in zip(u_times, u_closes, atm_per_row):
            daily_candles[ts.date()].append((ts, spot, atm))

        cumulative_realized = 0.0
        total_adjustments = 0
        pnl_series = []
        trades = []

        # Simulate only the last N distinct trading days that actually have
        # data. At 02:16 IST with today empty, "days=3" correctly yields the
        # three most recent real trading days instead of 2 days + an empty
        # today. Keeps cumulative P&L, trade log, and summary consistent
        # with the chart range.
        all_trading_days = sorted(daily_candles.keys())
        trading_days = all_trading_days[-max(1, days):]
        for day in trading_days:
            candles = daily_candles[day]

            entry_strike = None
            entry_ce = None
            entry_pe = None
            day_realized = 0.0
            day_adjustments = 0
            last_unrealized = 0.0

            for i, (ts, spot, atm) in enumerate(candles):
                if atm is None or atm not in strike_data:
                    continue

                is_last = i == len(candles) - 1

                # ── ENTRY (first valid candle of day) ──
                if entry_strike is None:
                    ce_at_atm = strike_data[atm]["ce"].get(ts)
                    pe_at_atm = strike_data[atm]["pe"].get(ts)
                    if ce_at_atm is None or pe_at_atm is None:
                        continue

                    entry_strike = atm
                    entry_ce = ce_at_atm
                    entry_pe = pe_at_atm

                    trades.append({
                        "time": int(ts.timestamp()),
                        "type": "ENTRY",
                        "strike": atm,
                        "ce_price": round(ce_at_atm, 2),
                        "pe_price": round(pe_at_atm, 2),
                        "straddle": round(ce_at_atm + pe_at_atm, 2),
                        "spot": round(spot, 2),
                        "leg_pnl": 0.0,
                        "cumulative_pnl": round(cumulative_realized, 2),
                    })
                else:
                    # ── ADJUSTMENT check ──
                    if abs(atm - entry_strike) >= adjustment_points:
                        old_ce = strike_data.get(entry_strike, {}).get("ce", {}).get(ts)
                        old_pe = strike_data.get(entry_strike, {}).get("pe", {}).get(ts)
                        new_ce = strike_data[atm]["ce"].get(ts)
                        new_pe = strike_data[atm]["pe"].get(ts)

                        if (
                            old_ce is not None
                            and old_pe is not None
                            and new_ce is not None
                            and new_pe is not None
                        ):
                            leg_pnl = (
                                (entry_ce - old_ce) + (entry_pe - old_pe)
                            ) * quantity
                            day_realized += leg_pnl
                            day_adjustments += 1

                            trades.append({
                                "time": int(ts.timestamp()),
                                "type": "ADJUSTMENT",
                                "old_strike": entry_strike,
                                "strike": atm,
                                "exit_ce": round(old_ce, 2),
                                "exit_pe": round(old_pe, 2),
                                "exit_straddle": round(old_ce + old_pe, 2),
                                "ce_price": round(new_ce, 2),
                                "pe_price": round(new_pe, 2),
                                "straddle": round(new_ce + new_pe, 2),
                                "spot": round(spot, 2),
                                "leg_pnl": round(leg_pnl, 2),
                                "cumulative_pnl": round(
                                    cumulative_realized + day_realized, 2
                                ),
                            })

                            entry_strike = atm
                            entry_ce = new_ce
                            entry_pe = new_pe

                # ── Compute current PnL ──
                cur_ce = strike_data.get(entry_strike, {}).get("ce", {}).get(ts)
                cur_pe = strike_data.get(entry_strike, {}).get("pe", {}).get(ts)

                if cur_ce is not None and cur_pe is not None:
                    unrealized = (
                        (entry_ce - cur_ce) + (entry_pe - cur_pe)
                    ) * quantity
                    last_unrealized = unrealized
                else:
                    unrealized = last_unrealized

                total_pnl = cumulative_realized + day_realized + unrealized

                # Current ATM straddle for display
                atm_ce = strike_data[atm]["ce"].get(ts, 0) or 0
                atm_pe = strike_data[atm]["pe"].get(ts, 0) or 0

                synthetic_future = round(atm + atm_ce - atm_pe, 2) if atm_ce and atm_pe else round(spot, 2)

                pnl_series.append({
                    "time": int(ts.timestamp()),
                    "pnl": round(total_pnl, 2),
                    "spot": round(spot, 2),
                    "atm_strike": atm,
                    "entry_strike": entry_strike,
                    "ce_price": round(atm_ce, 2),
                    "pe_price": round(atm_pe, 2),
                    "straddle": round(atm_ce + atm_pe, 2),
                    "synthetic_future": synthetic_future,
                    "adjustments": total_adjustments + day_adjustments,
                })

                # ── EXIT at last candle ──
                if is_last and entry_strike is not None:
                    exit_ce = strike_data.get(entry_strike, {}).get("ce", {}).get(ts)
                    exit_pe = strike_data.get(entry_strike, {}).get("pe", {}).get(ts)

                    if exit_ce is not None and exit_pe is not None:
                        leg_pnl = (
                            (entry_ce - exit_ce) + (entry_pe - exit_pe)
                        ) * quantity
                    else:
                        leg_pnl = last_unrealized

                    trades.append({
                        "time": int(ts.timestamp()),
                        "type": "EXIT",
                        "strike": entry_strike,
                        "ce_price": round(exit_ce or 0, 2),
                        "pe_price": round(exit_pe or 0, 2),
                        "straddle": round((exit_ce or 0) + (exit_pe or 0), 2),
                        "spot": round(spot, 2),
                        "leg_pnl": round(leg_pnl, 2),
                        "cumulative_pnl": round(
                            cumulative_realized + day_realized + leg_pnl, 2
                        ),
                    })

            # End of day — settle
            if entry_strike is not None:
                last_ts = candles[-1][0]
                final_ce = strike_data.get(entry_strike, {}).get("ce", {}).get(last_ts)
                final_pe = strike_data.get(entry_strike, {}).get("pe", {}).get(last_ts)

                if final_ce is not None and final_pe is not None:
                    final_leg = (
                        (entry_ce - final_ce) + (entry_pe - final_pe)
                    ) * quantity
                else:
                    final_leg = last_unrealized

                cumulative_realized += day_realized + final_leg

            total_adjustments += day_adjustments

        if not pnl_series:
            return False, {
                "status": "error",
                "message": "No simulation data (option history may be missing)",
            }, 404

        # Reuse latest underlying candle close to save an extra broker quotes call.
        underlying_ltp = round(u_closes[-1], 2) if u_closes else 0

        pnl_values = [p["pnl"] for p in pnl_series]

        return True, {
            "status": "success",
            "data": {
                "underlying": base_symbol,
                "underlying_ltp": underlying_ltp,
                "expiry_date": expiry_date.upper(),
                "interval": interval,
                "days_to_expiry": _calculate_days_to_expiry(expiry_date),
                "adjustment_points": adjustment_points,
                "lot_size": lot_size,
                "lots": lots,
                "quantity": quantity,
                "pnl_series": pnl_series,
                "trades": trades,
                "summary": {
                    "total_pnl": round(cumulative_realized, 2),
                    "total_adjustments": total_adjustments,
                    "max_pnl": round(max(pnl_values), 2),
                    "min_pnl": round(min(pnl_values), 2),
                },
            },
        }, 200

    except Exception as e:
        logger.exception(f"Error in custom straddle simulation: {e}")
        return False, {"status": "error", "message": str(e)}, 500
