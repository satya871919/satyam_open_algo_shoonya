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
    """Return current broker connection status for Market Lab."""
    auth_token, _, broker = get_session_credentials()
    return {
        "connected": bool(auth_token and broker),
        "broker": broker or None,
        "source": f"{broker.upper()} API" if (auth_token and broker) else "Public Feed (NSE/Yahoo)",
    }


def fetch_quote(sym: str) -> dict[str, Any] | None:
    """Fetch a single live quote via OpenAlgo/Shoonya API, or None if unavailable."""
    auth_token, feed_token, broker = get_session_credentials()
    if not auth_token or not broker:
        return None

    oa_sym, oa_exch = symbol_to_openalgo(sym)
    try:
        from services.quotes_service import get_quotes_with_auth

        ok, payload, _ = get_quotes_with_auth(
            auth_token, feed_token, broker, oa_sym, oa_exch
        )
        if not ok or payload.get("status") != "success":
            return None
        d = payload.get("data") or {}
        ltp = float(d.get("ltp") or 0)
        prev = float(d.get("prev_close") or 0)
        if ltp <= 0:
            return None
        pct = round((ltp / prev - 1) * 100, 2) if prev > 0 else None
        return {
            "sym": sym.upper(),
            "exchange": oa_exch,
            "ltp": round(ltp, 2),
            "prev": round(prev, 2) if prev else None,
            "open": d.get("open"),
            "high": d.get("high"),
            "low": d.get("low"),
            "volume": d.get("volume") or 0,
            "pct": pct,
            "live": True,
            "source": broker,
        }
    except Exception as exc:
        logger.debug("Shoonya quote error for %s: %s", sym, exc)
        return None


def fetch_multiquotes(syms: list[str]) -> dict[str, dict[str, Any]]:
    """Fetch batch live quotes via OpenAlgo/Shoonya multiquotes API."""
    if not syms:
        return {}
    auth_token, feed_token, broker = get_session_credentials()
    if not auth_token or not broker:
        return {}

    req_items = []
    reverse_map: dict[tuple[str, str], str] = {}
    for s in syms[:100]:
        oa_sym, oa_exch = symbol_to_openalgo(s)
        req_items.append({"symbol": oa_sym, "exchange": oa_exch})
        reverse_map[(oa_sym, oa_exch)] = s.upper()

    out: dict[str, dict[str, Any]] = {}
    try:
        from services.quotes_service import get_multiquotes_with_auth

        for i in range(0, len(req_items), 40):
            chunk = req_items[i : i + 40]
            ok, payload, _ = get_multiquotes_with_auth(
                auth_token, feed_token, broker, chunk
            )
            if not ok or payload.get("status") != "success":
                continue
            for item in payload.get("results") or []:
                if item.get("status") != "success":
                    continue
                d = item.get("data") or {}
                ltp = float(d.get("ltp") or 0)
                prev = float(d.get("prev_close") or 0)
                if ltp <= 0:
                    continue
                orig_sym = reverse_map.get(
                    (item.get("symbol", ""), item.get("exchange", "")),
                    item.get("symbol", ""),
                )
                pct = round((ltp / prev - 1) * 100, 2) if prev > 0 else None
                out[orig_sym] = {
                    "ltp": round(ltp, 2),
                    "prev": round(prev, 2) if prev else None,
                    "open": d.get("open"),
                    "high": d.get("high"),
                    "low": d.get("low"),
                    "volume": d.get("volume") or 0,
                    "pct": pct,
                    "live": True,
                    "source": broker,
                }
    except Exception as exc:
        logger.debug("Shoonya multiquotes error: %s", exc)
    return out


def fetch_history(sym: str, tf: str = "5m", lookback_days: int | None = None) -> pd.DataFrame | None:
    """Fetch OHLCV DataFrame (UTC DatetimeIndex) via OpenAlgo/Shoonya API."""
    auth_token, feed_token, broker = get_session_credentials()
    if not auth_token or not broker:
        return None

    oa_sym, oa_exch = symbol_to_openalgo(sym)
    interval, default_days = _TF_MAP.get(tf, ("5m", 30))
    days = lookback_days if lookback_days is not None else default_days
    now_utc = datetime.now(UTC)
    end_date = now_utc.strftime("%Y-%m-%d")
    start_date = (now_utc - timedelta(days=days)).strftime("%Y-%m-%d")

    try:
        from services.history_service import get_history_with_auth

        ok, payload, _ = get_history_with_auth(
            auth_token,
            feed_token,
            broker,
            oa_sym,
            oa_exch,
            interval,
            start_date,
            end_date,
        )
        if not ok or payload.get("status") != "success":
            return None
        rows = payload.get("data") or []
        if not rows:
            return None
        df = pd.DataFrame(rows)
        if "timestamp" not in df.columns or "close" not in df.columns:
            return None
        df["timestamp"] = pd.to_datetime(df["timestamp"], unit="s", utc=True)
        df = df.set_index("timestamp").sort_index()
        for col in ("open", "high", "low", "close", "volume"):
            if col not in df.columns:
                df[col] = 0.0
            df[col] = pd.to_numeric(df[col], errors="coerce")
        df = df.dropna(subset=["open", "high", "low", "close"])
        df["volume"] = df["volume"].fillna(0)
        return df[["open", "high", "low", "close", "volume"]]
    except Exception as exc:
        logger.debug("Shoonya history error for %s (%s): %s", sym, tf, exc)
        return None
