"""Dual-Broker Hybrid Data Router (Fyers v3 + Shoonya).

Routing policy:
- Historical OHLCV: Primary = Fyers v3 (with local caching in ``market_lab/data/fyers_cache``
  to respect rate limits); Fallback = Shoonya (via OpenAlgo ``get_history_with_auth``).
- Live Quotes & Execution: Primary = Shoonya (WebSocket + order execution);
  Backup = Fyers v3 quotes/WebSocket before Shoonya manual login completes or if
  Shoonya disconnects.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pandas as pd

from broker.fyers_auto_login import get_fyers_client, get_fyers_status
from utils.logging import get_logger

logger = get_logger(__name__)

_CACHE_DIR = Path("market_lab/data/fyers_cache")
_CACHE_LOCK = threading.Lock()
_FYERS_RATE_LOCK = threading.Lock()
_LAST_FYERS_CALL = 0.0
_MIN_FYERS_INTERVAL = 0.25  # 4 req/sec ceiling

_FYERS_INDEX_MAP: dict[str, str] = {
    "NIFTY": "NSE:NIFTY50-INDEX",
    "NIFTY 50": "NSE:NIFTY50-INDEX",
    "BANKNIFTY": "NSE:NIFTYBANK-INDEX",
    "NIFTY BANK": "NSE:NIFTYBANK-INDEX",
    "FINNIFTY": "NSE:FINNIFTY-INDEX",
    "MIDCPNIFTY": "NSE:MIDCPNIFTY-INDEX",
    "SENSEX": "BSE:SENSEX-INDEX",
    "INDIAVIX": "NSE:INDIAVIX-INDEX",
}

_FYERS_INTERVAL_MAP: dict[str, str] = {
    "1m": "1",
    "3m": "3",
    "5m": "5",
    "10m": "10",
    "15m": "15",
    "30m": "30",
    "45m": "45",
    "1h": "60",
    "60m": "60",
    "2h": "120",
    "4h": "240",
    "D": "D",
    "1d": "D",
}


def to_fyers_symbol(symbol: str, exchange: str = "NSE") -> str:
    """Convert an OpenAlgo (symbol, exchange) pair to Fyers v3 symbol format."""
    sym = (symbol or "").strip().upper()
    exch = (exchange or "NSE").strip().upper()

    if ":" in sym:
        return sym
    if sym.endswith(".NS"):
        sym = sym[:-3]
        exch = "NSE"

    if sym in _FYERS_INDEX_MAP:
        return _FYERS_INDEX_MAP[sym]

    if exch in ("NSE_INDEX", "BSE_INDEX"):
        prefix = "BSE" if exch == "BSE_INDEX" else "NSE"
        return f"{prefix}:{sym}-INDEX"
    if exch in ("NSE", "BSE"):
        return f"{exch}:{sym}-EQ"
    if exch == "NFO":
        return f"NSE:{sym}"
    if exch == "BFO":
        return f"BSE:{sym}"
    return f"{exch}:{sym}"


def _throttle_fyers() -> None:
    global _LAST_FYERS_CALL
    with _FYERS_RATE_LOCK:
        now = time.monotonic()
        wait = _MIN_FYERS_INTERVAL - (now - _LAST_FYERS_CALL)
        if wait > 0:
            time.sleep(wait)
        _LAST_FYERS_CALL = time.monotonic()


def _cache_key(symbol: str, exchange: str, interval: str, start_date: str, end_date: str) -> Path:
    raw = f"{symbol.upper()}|{exchange.upper()}|{interval}|{start_date}|{end_date}"
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    return _CACHE_DIR / f"{digest}.json"


def _cache_ttl_seconds(interval: str) -> int:
    if interval in ("D", "1d", "W", "M"):
        return 3600
    if interval in ("1h", "60m", "30m"):
        return 300
    return 60


def _read_history_cache(
    symbol: str, exchange: str, interval: str, start_date: str, end_date: str
) -> list[dict[str, Any]] | None:
    path = _cache_key(symbol, exchange, interval, start_date, end_date)
    if not path.is_file():
        return None
    ttl = _cache_ttl_seconds(interval)
    with _CACHE_LOCK:
        try:
            age = time.time() - path.stat().st_mtime
            if age > ttl:
                return None
            payload = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(payload, list) and payload:
                return payload
        except Exception:
            return None
    return None


def _write_history_cache(
    symbol: str,
    exchange: str,
    interval: str,
    start_date: str,
    end_date: str,
    records: list[dict[str, Any]],
) -> None:
    if not records:
        return
    path = _cache_key(symbol, exchange, interval, start_date, end_date)
    with _CACHE_LOCK:
        try:
            _CACHE_DIR.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(records), encoding="utf-8")
        except Exception as exc:
            logger.debug(f"Fyers history cache write skipped: {exc}")


def get_shoonya_session_credentials() -> tuple[str | None, str | None, str | None]:
    """Return active Shoonya (auth_token, feed_token, broker) from auth_db if logged in."""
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
        logger.debug(f"Shoonya credential lookup failed: {exc}")
        return None, None, None


def get_dual_broker_status() -> dict[str, Any]:
    """Return unified status for both Fyers (Data/Backup) and Shoonya (Live/Execution)."""
    fyers = get_fyers_status()
    auth_token, _, broker = get_shoonya_session_credentials()
    shoonya_logged_in = bool(auth_token and (broker or "").lower() == "shoonya")

    return {
        "fyers": fyers,
        "fyers_data": "Connected" if fyers["connected"] else "Disconnected",
        "shoonya": {
            "logged_in": shoonya_logged_in,
            "status": "Logged In" if shoonya_logged_in else "Pending",
            "broker": broker if shoonya_logged_in else None,
        },
        "shoonya_live": "Logged In" if shoonya_logged_in else "Pending",
    }


def _fetch_fyers_history(
    symbol: str, exchange: str, interval: str, start_date: str, end_date: str
) -> list[dict[str, Any]] | None:
    client = get_fyers_client()
    if client is None:
        return None

    fyers_res = _FYERS_INTERVAL_MAP.get(interval)
    if not fyers_res:
        return None

    cached = _read_history_cache(symbol, exchange, interval, start_date, end_date)
    if cached is not None:
        return cached

    fyers_sym = to_fyers_symbol(symbol, exchange)
    _throttle_fyers()
    try:
        resp = client.history(
            {
                "symbol": fyers_sym,
                "resolution": fyers_res,
                "date_format": "1",
                "range_from": start_date,
                "range_to": end_date,
                "cont_flag": "1",
            }
        )
        if not isinstance(resp, dict) or resp.get("s") != "ok":
            return None
        candles = resp.get("candles") or []
        if not candles:
            return None

        records = [
            {
                "timestamp": int(c[0]),
                "open": float(c[1]),
                "high": float(c[2]),
                "low": float(c[3]),
                "close": float(c[4]),
                "volume": int(c[5]) if len(c) > 5 else 0,
                "oi": 0,
            }
            for c in candles
            if len(c) >= 5
        ]
        _write_history_cache(symbol, exchange, interval, start_date, end_date, records)
        return records
    except Exception as exc:
        logger.debug(f"Fyers history failed for {fyers_sym} ({interval}): {exc}")
        return None


def get_hybrid_history(
    symbol: str,
    exchange: str,
    interval: str,
    start_date: str,
    end_date: str,
    *,
    auth_token: str | None = None,
    feed_token: str | None = None,
    broker: str | None = None,
) -> tuple[bool, dict[str, Any], int]:
    """Fetch OHLCV history with Fyers v3 primary and Shoonya fallback."""
    fyers_records = _fetch_fyers_history(symbol, exchange, interval, start_date, end_date)
    if fyers_records:
        return (
            True,
            {"status": "success", "source": "fyers", "data": fyers_records},
            200,
        )

    # Fallback to Shoonya
    if not auth_token or not broker:
        auth_token, feed_token, broker = get_shoonya_session_credentials()
    if auth_token and broker:
        from services.history_service import get_history_with_auth

        ok, payload, code = get_history_with_auth(
            auth_token, feed_token, broker, symbol, exchange, interval, start_date, end_date
        )
        if ok and isinstance(payload, dict):
            payload.setdefault("source", broker)
        return ok, payload, code

    return (
        False,
        {
            "status": "error",
            "message": f"Neither Fyers Data nor Shoonya session is available for {exchange}:{symbol}",
        },
        503,
    )


def get_hybrid_history_df(
    symbol: str,
    exchange: str = "NSE",
    interval: str = "5m",
    lookback_days: int = 30,
) -> pd.DataFrame | None:
    """Return OHLCV DataFrame (UTC DatetimeIndex) using Fyers primary + Shoonya fallback."""
    now_utc = datetime.now(UTC)
    end_date = now_utc.strftime("%Y-%m-%d")
    start_date = (now_utc - timedelta(days=lookback_days)).strftime("%Y-%m-%d")

    ok, payload, _ = get_hybrid_history(symbol, exchange, interval, start_date, end_date)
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


def get_hybrid_quote(symbol: str, exchange: str = "NSE") -> dict[str, Any] | None:
    """Fetch live quote: Shoonya primary, Fyers v3 backup."""
    auth_token, feed_token, broker = get_shoonya_session_credentials()
    if auth_token and broker:
        try:
            from services.quotes_service import get_quotes_with_auth

            ok, payload, _ = get_quotes_with_auth(
                auth_token, feed_token, broker, symbol, exchange
            )
            if ok and payload.get("status") == "success":
                d = payload.get("data") or {}
                ltp = float(d.get("ltp") or 0)
                if ltp > 0:
                    prev = float(d.get("prev_close") or 0)
                    return {
                        "sym": symbol.upper(),
                        "exchange": exchange.upper(),
                        "ltp": round(ltp, 2),
                        "prev": round(prev, 2) if prev else None,
                        "open": d.get("open"),
                        "high": d.get("high"),
                        "low": d.get("low"),
                        "volume": d.get("volume") or 0,
                        "pct": round((ltp / prev - 1) * 100, 2) if prev > 0 else None,
                        "live": True,
                        "source": broker,
                    }
        except Exception as exc:
            logger.debug(f"Shoonya quote failed for {exchange}:{symbol}: {exc}")

    # Backup: Fyers v3 quotes
    client = get_fyers_client()
    if client is None:
        return None
    fyers_sym = to_fyers_symbol(symbol, exchange)
    _throttle_fyers()
    try:
        resp = client.quotes({"symbols": fyers_sym})
        if not isinstance(resp, dict) or resp.get("s") != "ok":
            return None
        items = resp.get("d") or []
        if not items:
            return None
        v = items[0].get("v") or {}
        ltp = float(v.get("lp") or 0)
        if ltp <= 0:
            return None
        prev = float(v.get("prev_close_price") or 0)
        return {
            "sym": symbol.upper(),
            "exchange": exchange.upper(),
            "ltp": round(ltp, 2),
            "prev": round(prev, 2) if prev else None,
            "open": v.get("open_price"),
            "high": v.get("high_price"),
            "low": v.get("low_price"),
            "volume": v.get("volume") or 0,
            "pct": round((ltp / prev - 1) * 100, 2) if prev > 0 else None,
            "live": True,
            "source": "fyers_backup",
        }
    except Exception as exc:
        logger.debug(f"Fyers backup quote failed for {fyers_sym}: {exc}")
        return None


def get_hybrid_multiquotes(
    items: list[tuple[str, str]],
) -> dict[tuple[str, str], dict[str, Any]]:
    """Fetch batch live quotes: Shoonya primary, Fyers v3 backup/fill."""
    out: dict[tuple[str, str], dict[str, Any]] = {}
    if not items:
        return out

    # 1. Shoonya primary (chunks of 40)
    auth_token, feed_token, broker = get_shoonya_session_credentials()
    if auth_token and broker:
        try:
            from services.quotes_service import get_multiquotes_with_auth

            req_items = [{"symbol": s.upper(), "exchange": e.upper()} for s, e in items]
            for i in range(0, len(req_items), 40):
                chunk = req_items[i : i + 40]
                ok, payload, _ = get_multiquotes_with_auth(
                    auth_token, feed_token, broker, chunk
                )
                if not ok or payload.get("status") != "success":
                    continue
                for res in payload.get("results") or []:
                    if res.get("status") != "success":
                        continue
                    d = res.get("data") or {}
                    ltp = float(d.get("ltp") or 0)
                    if ltp <= 0:
                        continue
                    prev = float(d.get("prev_close") or 0)
                    key = (str(res.get("symbol") or "").upper(), str(res.get("exchange") or "").upper())
                    out[key] = {
                        "ltp": round(ltp, 2),
                        "prev": round(prev, 2) if prev else None,
                        "open": d.get("open"),
                        "high": d.get("high"),
                        "low": d.get("low"),
                        "volume": d.get("volume") or 0,
                        "pct": round((ltp / prev - 1) * 100, 2) if prev > 0 else None,
                        "live": True,
                        "source": broker,
                    }
        except Exception as exc:
            logger.debug(f"Shoonya multiquotes failed: {exc}")

    # 2. Fyers v3 fill/backup for any missing items (chunks of 50)
    missing = [(s.upper(), e.upper()) for s, e in items if (s.upper(), e.upper()) not in out]
    if missing:
        client = get_fyers_client()
        if client is not None:
            fyers_to_oa: dict[str, tuple[str, str]] = {}
            fyers_syms: list[str] = []
            for sym, exch in missing:
                fs = to_fyers_symbol(sym, exch)
                fyers_to_oa[fs] = (sym, exch)
                fyers_syms.append(fs)
            for i in range(0, len(fyers_syms), 50):
                batch = fyers_syms[i : i + 50]
                _throttle_fyers()
                try:
                    resp = client.quotes({"symbols": ",".join(batch)})
                    if not isinstance(resp, dict) or resp.get("s") != "ok":
                        continue
                    for entry in resp.get("d") or []:
                        v = entry.get("v") or {}
                        ltp = float(v.get("lp") or 0)
                        if ltp <= 0:
                            continue
                        n_sym = str(entry.get("n") or "")
                        oa_key = fyers_to_oa.get(n_sym)
                        if not oa_key:
                            continue
                        prev = float(v.get("prev_close_price") or 0)
                        out[oa_key] = {
                            "ltp": round(ltp, 2),
                            "prev": round(prev, 2) if prev else None,
                            "open": v.get("open_price"),
                            "high": v.get("high_price"),
                            "low": v.get("low_price"),
                            "volume": v.get("volume") or 0,
                            "pct": round((ltp / prev - 1) * 100, 2) if prev > 0 else None,
                            "live": True,
                            "source": "fyers_backup",
                        }
                except Exception as exc:
                    logger.debug(f"Fyers multiquotes batch failed: {exc}")

    return out
