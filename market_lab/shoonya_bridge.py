"""Bridge between Market Lab and OpenAlgo's Shoonya broker API.

When a Shoonya (or any OpenAlgo) broker session is active, Market Lab can use
OpenAlgo's authenticated quotes, multiquotes, and historical data services.
If no broker session is active or a symbol/index is unavailable via the broker,
callers fall back seamlessly to Market Lab's public NSE/Yahoo feeds.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from typing import Any

import pandas as pd

logger = logging.getLogger(__name__)

_INDEX_MAP: dict[str, tuple[str, str]] = {
    "NIFTY": ("NIFTY", "NSE_INDEX"),
    "NIFTY 50": ("NIFTY", "NSE_INDEX"),
    "^NSEI": ("NIFTY", "NSE_INDEX"),
    "BANKNIFTY": ("BANKNIFTY", "NSE_INDEX"),
    "NIFTY BANK": ("BANKNIFTY", "NSE_INDEX"),
    "^NSEBANK": ("BANKNIFTY", "NSE_INDEX"),
    "FINNIFTY": ("FINNIFTY", "NSE_INDEX"),
    "NIFTY FIN SERVICE": ("FINNIFTY", "NSE_INDEX"),
    "MIDCPNIFTY": ("MIDCPNIFTY", "NSE_INDEX"),
    "NIFTY MID SELECT": ("MIDCPNIFTY", "NSE_INDEX"),
    "SENSEX": ("SENSEX", "BSE_INDEX"),
    "^BSESN": ("SENSEX", "BSE_INDEX"),
    "INDIAVIX": ("INDIAVIX", "NSE_INDEX"),
    "^INDIAVIX": ("INDIAVIX", "NSE_INDEX"),
}

_TF_MAP: dict[str, tuple[str, int]] = {
    "1m": ("1m", 5),
    "5m": ("5m", 30),
    "15m": ("15m", 60),
    "60m": ("1h", 180),
    "1h": ("1h", 180),
    "1d": ("D", 365 * 5),
    "D": ("D", 365 * 5),
}


def symbol_to_openalgo(sym: str) -> tuple[str, str]:
    """Map a Market Lab symbol to an OpenAlgo (symbol, exchange) pair."""
    s = (sym or "").strip().upper()
    if s in _INDEX_MAP:
        return _INDEX_MAP[s]
    if s.endswith(".NS"):
        s = s[:-3]
    return s, "NSE"


def get_session_credentials() -> tuple[str | None, str | None, str | None]:
    """Return (auth_token, feed_token, broker) for the active OpenAlgo session."""
    try:
        from database.auth_db import get_auth_token_broker, get_first_available_api_key

        api_key = get_first_available_api_key()
        if not api_key:
            return None, None, None
        auth_token, feed_token, broker = get_auth_token_broker(
            api_key, include_feed_token=True
        )
        if not auth_token or not broker:
            return None, None, None
        return auth_token, feed_token, broker
    except Exception as exc:
        logger.debug("Shoonya session lookup failed: %s", exc)
        return None, None, None


def status() -> dict[str, Any]:
    """Return current dual-broker connection status for Market Lab."""
    from services.hybrid_data_router import get_dual_broker_status

    dual = get_dual_broker_status()
    shoonya_ok = dual["shoonya"]["logged_in"]
    fyers_ok = dual["fyers"]["connected"]
    if shoonya_ok and fyers_ok:
        src = "FYERS DATA + SHOONYA LIVE"
    elif shoonya_ok:
        src = "SHOONYA API"
    elif fyers_ok:
        src = "FYERS DATA (BACKUP)"
    else:
        src = "Public Feed (NSE/Yahoo)"
    return {
        "connected": bool(shoonya_ok or fyers_ok),
        "broker": "shoonya" if shoonya_ok else ("fyers" if fyers_ok else None),
        "source": src,
        "fyers_data": dual["fyers_data"],
        "fyers_quota": dual.get("fyers_quota"),
        "shoonya_live": dual["shoonya_live"],
    }


def fetch_quote(sym: str) -> dict[str, Any] | None:
    """Fetch a single live quote via Shoonya primary or Fyers backup."""
    oa_sym, oa_exch = symbol_to_openalgo(sym)
    try:
        from services.hybrid_data_router import get_hybrid_quote

        q = get_hybrid_quote(oa_sym, oa_exch)
        if q:
            q["sym"] = sym.upper()
            return q
        return None
    except Exception as exc:
        logger.debug("Hybrid quote error for %s: %s", sym, exc)
        return None


def fetch_depth(sym: str) -> dict[str, Any] | None:
    """Fetch live Level-2 order-book depth (bids vs offers) from active broker."""
    oa_sym, oa_exch = symbol_to_openalgo(sym)
    if oa_exch in ("NSE_INDEX", "BSE_INDEX"):
        return None
    auth_token, feed_token, broker = get_session_credentials()
    if not auth_token or not broker:
        return None
    try:
        from services.depth_service import get_depth_with_auth

        ok, resp, _ = get_depth_with_auth(auth_token, feed_token, broker, oa_sym, oa_exch)
        if not ok:
            return None
        data = resp.get("data") or {}
        tbq = float(data.get("totalbuyqty") or 0)
        tsq = float(data.get("totalsellqty") or 0)
        tot = tbq + tsq
        if tot <= 0:
            return None
        imb_pct = round(((tbq - tsq) / tot) * 100.0, 2)
        return {
            "totalbuyqty": int(tbq),
            "totalsellqty": int(tsq),
            "imbalance_pct": imb_pct,
        }
    except Exception as exc:
        logger.debug("Depth fetch error for %s: %s", sym, exc)
        return None


def fetch_multiquotes(syms: list[str]) -> dict[str, dict[str, Any]]:
    """Fetch batch live quotes via Shoonya primary + Fyers v3 backup (50/call)."""
    if not syms:
        return {}

    items: list[tuple[str, str]] = []
    reverse_map: dict[tuple[str, str], str] = {}
    for s in syms[:100]:
        oa_sym, oa_exch = symbol_to_openalgo(s)
        key = (oa_sym.upper(), oa_exch.upper())
        items.append(key)
        reverse_map[key] = s.upper()

    out: dict[str, dict[str, Any]] = {}
    try:
        from services.hybrid_data_router import get_hybrid_multiquotes

        quotes = get_hybrid_multiquotes(items)
        for key, q in quotes.items():
            orig_sym = reverse_map.get(key, key[0])
            if orig_sym:
                out[orig_sym] = q
    except Exception as exc:
        logger.debug("Hybrid multiquotes error: %s", exc)
    return out


def fetch_history_with_source(
    sym: str,
    tf: str = "5m",
    lookback_days: int | None = None,
    *,
    allow_fyers: bool = True,
) -> tuple[pd.DataFrame | None, str | None]:
    """Fetch ``(df, source)`` (UTC DatetimeIndex) via Fyers primary + Shoonya fallback."""
    oa_sym, oa_exch = symbol_to_openalgo(sym)
    interval, default_days = _TF_MAP.get(tf, ("5m", 30))
    days = lookback_days if lookback_days is not None else default_days
    try:
        from services.hybrid_data_router import get_hybrid_history_df_with_source

        return get_hybrid_history_df_with_source(
            symbol=oa_sym,
            exchange=oa_exch,
            interval=interval,
            lookback_days=days,
            allow_fyers=allow_fyers,
        )
    except Exception as exc:
        logger.debug("Hybrid history error for %s (%s): %s", sym, tf, exc)
        return None, None


def fetch_history(
    sym: str,
    tf: str = "5m",
    lookback_days: int | None = None,
    *,
    allow_fyers: bool = True,
) -> pd.DataFrame | None:
    """Fetch OHLCV DataFrame (UTC DatetimeIndex) via Fyers primary + Shoonya fallback."""
    df, _ = fetch_history_with_source(
        sym, tf=tf, lookback_days=lookback_days, allow_fyers=allow_fyers
    )
    return df
