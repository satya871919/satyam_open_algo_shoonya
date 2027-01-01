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
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pandas as pd

from broker.flattrade_data import get_flattrade_quote, get_flattrade_status
from broker.fyers_auto_login import get_fyers_client, get_fyers_status
from utils.logging import get_logger

logger = get_logger(__name__)

_IST = timezone(timedelta(hours=5, minutes=30))
_CACHE_DIR = Path("market_lab/data/fyers_cache")
_SHOONYA_CACHE_DIR = Path("market_lab/data/shoonya_cache")
_QUOTA_PATH = Path("keys/fyers_quota_state.json")
_CACHE_LOCK = threading.Lock()
_RAM_LRU_MAX = 128
_RAM_HISTORY_LRU: OrderedDict[tuple[str, str, str, str, str, str], tuple[float, int, list[dict[str, Any]]]] = OrderedDict()
_INFLIGHT_LOCK = threading.Lock()
_INFLIGHT_HISTORY: dict[tuple[str, str, str, str, str, bool], dict[str, Any]] = {}
_FYERS_RATE_LOCK = threading.Lock()
_FYERS_QUOTA_LOCK = threading.Lock()
_LAST_FYERS_CALL = 0.0
_MIN_FYERS_INTERVAL = 0.25  # 4 req/sec ceiling (Standard limit: 5 req/sec)
_FYERS_BACKOFF_UNTIL = 0.0

# Fyers v3 Standard Data API limits: 5 req/sec, 50 req/min, 5,000 req/day.
# Because Shoonya has higher capacity for bulk/derivative history, keep Fyers
# strictly for lightweight/short-span spot & index lookups and route heavier
# spans to Shoonya.
_FYERS_MAX_PER_MIN = 25
_FYERS_DAILY_LIMIT = 5000
_FYERS_HISTORY_DAILY_CAP = 2500
_FYERS_TOTAL_SOFT_CAP = 4500
_FYERS_MIN_CALL_TIMES: deque[float] = deque()
_FYERS_QUOTA_DATE: str = ""
_FYERS_QUOTA_COUNT: int = 0

_FYERS_ELIGIBLE_EXCHANGES = frozenset({"NSE", "BSE", "NSE_INDEX", "BSE_INDEX"})
_FYERS_MAX_SPAN_DAYS: dict[str, int] = {
    "1": 5,
    "3": 5,
    "5": 20,
    "10": 20,
    "15": 20,
    "30": 30,
    "45": 30,
    "60": 60,
    "120": 90,
    "240": 90,
    "D": 180,
}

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


def _today_ist() -> datetime:
    return datetime.now(_IST)


def _is_market_hours_ist(now_ist: datetime | None = None) -> bool:
    dt = now_ist or _today_ist()
    if dt.weekday() >= 5:
        return False
    mins = dt.hour * 60 + dt.minute
    return (9 * 60 + 15) <= mins <= (15 * 60 + 35)


def _load_quota_state_unlocked(today_str: str) -> None:
    global _FYERS_QUOTA_DATE, _FYERS_QUOTA_COUNT
    if _FYERS_QUOTA_DATE == today_str:
        return
    _FYERS_QUOTA_DATE = today_str
    _FYERS_QUOTA_COUNT = 0
    if not _QUOTA_PATH.is_file():
        return
    try:
        raw = json.loads(_QUOTA_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and raw.get("date") == today_str:
            _FYERS_QUOTA_COUNT = max(0, int(raw.get("count") or 0))
    except Exception:
        pass


def _save_quota_state_unlocked() -> None:
    try:
        _QUOTA_PATH.parent.mkdir(parents=True, exist_ok=True)
        _QUOTA_PATH.write_text(
            json.dumps({"date": _FYERS_QUOTA_DATE, "count": _FYERS_QUOTA_COUNT}),
            encoding="utf-8",
        )
    except Exception:
        pass


def _reserve_fyers_slot(*, is_history: bool = True) -> bool:
    """Non-blocking per-minute & daily budget check before calling Fyers Data API."""
    global _FYERS_QUOTA_COUNT
    now_mono = time.monotonic()
    if now_mono < _FYERS_BACKOFF_UNTIL:
        return False

    today_str = _today_ist().strftime("%Y-%m-%d")
    cap = _FYERS_HISTORY_DAILY_CAP if is_history else _FYERS_TOTAL_SOFT_CAP
    with _FYERS_QUOTA_LOCK:
        _load_quota_state_unlocked(today_str)
        if _FYERS_QUOTA_COUNT >= cap:
            return False

        cutoff = now_mono - 60.0
        while _FYERS_MIN_CALL_TIMES and _FYERS_MIN_CALL_TIMES[0] < cutoff:
            _FYERS_MIN_CALL_TIMES.popleft()
        if len(_FYERS_MIN_CALL_TIMES) >= _FYERS_MAX_PER_MIN:
            return False

        _FYERS_MIN_CALL_TIMES.append(now_mono)
        _FYERS_QUOTA_COUNT += 1
        _save_quota_state_unlocked()
        return True


def _handle_fyers_error_response(resp: Any, context: str) -> None:
    global _FYERS_BACKOFF_UNTIL
    if not isinstance(resp, dict):
        return
    code = resp.get("code")
    msg = str(resp.get("message", "") or "").lower()
    if code in (-360, 429) or "limit" in msg:
        is_daily = "requests/day" in msg or "5,000" in msg
        wait_sec = 1800.0 if is_daily else 60.0
        _FYERS_BACKOFF_UNTIL = max(_FYERS_BACKOFF_UNTIL, time.monotonic() + wait_sec)
        logger.warning(
            "Fyers %s rate-limited (backing off %.0fs, falling back to Shoonya): %s",
            context,
            wait_sec,
            msg,
        )


def get_fyers_quota_status() -> dict[str, Any]:
    """Return live Fyers quota usage snapshot for diagnostics/UI."""
    now_mono = time.monotonic()
    today_str = _today_ist().strftime("%Y-%m-%d")
    with _FYERS_QUOTA_LOCK:
        _load_quota_state_unlocked(today_str)
        cutoff = now_mono - 60.0
        while _FYERS_MIN_CALL_TIMES and _FYERS_MIN_CALL_TIMES[0] < cutoff:
            _FYERS_MIN_CALL_TIMES.popleft()
        used = _FYERS_QUOTA_COUNT
        per_min = len(_FYERS_MIN_CALL_TIMES)
    backoff_left = max(0.0, _FYERS_BACKOFF_UNTIL - now_mono)
    return {
        "date": today_str,
        "used": used,
        "history_soft_cap": _FYERS_HISTORY_DAILY_CAP,
        "daily_limit": _FYERS_DAILY_LIMIT,
        "remaining_history": max(0, _FYERS_HISTORY_DAILY_CAP - used),
        "per_min_used": per_min,
        "per_min_limit": _FYERS_MAX_PER_MIN,
        "backing_off": backoff_left > 0,
        "backoff_sec": round(backoff_left),
    }


def _is_fyers_eligible_history(
    symbol: str, exchange: str, interval: str, start_date: str, end_date: str
) -> bool:
    """Only route spot equities/indices with small-to-medium lookbacks to Fyers."""
    exch = (exchange or "NSE").strip().upper()
    sym = (symbol or "").strip().upper()
    if ":" not in sym and not sym.endswith(".NS") and exch not in _FYERS_ELIGIBLE_EXCHANGES:
        return False

    fyers_res = _FYERS_INTERVAL_MAP.get(interval)
    if not fyers_res:
        return False

    max_days = _FYERS_MAX_SPAN_DAYS.get(fyers_res)
    if max_days is not None:
        try:
            d0 = datetime.strptime(str(start_date)[:10], "%Y-%m-%d")
            d1 = datetime.strptime(str(end_date)[:10], "%Y-%m-%d")
            if (d1 - d0).days > max_days:
                return False
        except Exception:
            pass
    return True


def _throttle_fyers() -> None:
    global _LAST_FYERS_CALL
    with _FYERS_RATE_LOCK:
        now = time.monotonic()
        wait = _MIN_FYERS_INTERVAL - (now - _LAST_FYERS_CALL)
        if wait > 0:
            time.sleep(wait)
        _LAST_FYERS_CALL = time.monotonic()


def _cache_key(
    symbol: str,
    exchange: str,
    interval: str,
    start_date: str,
    end_date: str,
    cache_dir: Path = _CACHE_DIR,
) -> Path:
    raw = f"{symbol.upper()}|{exchange.upper()}|{interval}|{start_date}|{end_date}"
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    return cache_dir / f"{digest}.json"


def _cache_ttl_seconds(interval: str, end_date: str = "") -> int:
    now_ist = _today_ist()
    today_str = now_ist.strftime("%Y-%m-%d")
    if end_date and str(end_date)[:10] < today_str:
        return 86400  # Past closed sessions never change
    if not _is_market_hours_ist(now_ist):
        return 21600  # 6h cache after close / weekends
    if interval in ("D", "1d", "W", "M"):
        return 3600
    if interval in ("30m", "1h", "60m", "2h", "4h"):
        return 600
    return 120


def _is_stale_intraday_before_close(saved_at: float, end_date: str) -> bool:
    """Reject a cache entry written before today's 15:31 IST close once market has closed."""
    now_ist = _today_ist()
    today_str = now_ist.strftime("%Y-%m-%d")
    if end_date and str(end_date)[:10] < today_str:
        return False
    close_ist = now_ist.replace(hour=15, minute=31, second=0, microsecond=0)
    if now_ist >= close_ist:
        saved_ist = datetime.fromtimestamp(saved_at, tz=UTC).astimezone(_IST)
        if saved_ist.strftime("%Y-%m-%d") == today_str and saved_ist < close_ist:
            return True
    return False


def _read_history_cache(
    symbol: str,
    exchange: str,
    interval: str,
    start_date: str,
    end_date: str,
    *,
    cache_dir: Path = _CACHE_DIR,
) -> list[dict[str, Any]] | None:
    ttl = _cache_ttl_seconds(interval, end_date)
    ram_key = (
        str(cache_dir),
        symbol.upper(),
        exchange.upper(),
        interval,
        str(start_date),
        str(end_date),
    )
    now = time.time()
    with _CACHE_LOCK:
        ram_hit = _RAM_HISTORY_LRU.get(ram_key)
        if ram_hit is not None:
            saved_at, _, records = ram_hit
            if (now - saved_at) <= ttl and not _is_stale_intraday_before_close(saved_at, end_date):
                _RAM_HISTORY_LRU.move_to_end(ram_key)
                return records
            _RAM_HISTORY_LRU.pop(ram_key, None)

        path = _cache_key(symbol, exchange, interval, start_date, end_date, cache_dir=cache_dir)
        if not path.is_file():
            return None
        try:
            mtime = path.stat().st_mtime
            if (now - mtime) > ttl or _is_stale_intraday_before_close(mtime, end_date):
                return None
            payload = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(payload, list) and payload:
                _RAM_HISTORY_LRU[ram_key] = (mtime, ttl, payload)
                while len(_RAM_HISTORY_LRU) > _RAM_LRU_MAX:
                    _RAM_HISTORY_LRU.popitem(last=False)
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
    *,
    cache_dir: Path = _CACHE_DIR,
) -> None:
    if not records:
        return
    ttl = _cache_ttl_seconds(interval, end_date)
    ram_key = (
        str(cache_dir),
        symbol.upper(),
        exchange.upper(),
        interval,
        str(start_date),
        str(end_date),
    )
    path = _cache_key(symbol, exchange, interval, start_date, end_date, cache_dir=cache_dir)
    with _CACHE_LOCK:
        _RAM_HISTORY_LRU[ram_key] = (time.time(), ttl, records)
        _RAM_HISTORY_LRU.move_to_end(ram_key)
        while len(_RAM_HISTORY_LRU) > _RAM_LRU_MAX:
            _RAM_HISTORY_LRU.popitem(last=False)
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(records), encoding="utf-8")
        except Exception as exc:
            logger.debug(f"History cache write skipped: {exc}")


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
    flattrade = get_flattrade_status()
    auth_token, _, broker = get_shoonya_session_credentials()
    shoonya_logged_in = bool(auth_token and (broker or "").lower() == "shoonya")

    return {
        "fyers": fyers,
        "fyers_data": "Connected" if fyers["connected"] else "Disconnected",
        "fyers_quota": get_fyers_quota_status(),
        "flattrade": flattrade,
        "flattrade_data": "Connected" if flattrade["connected"] else "Connect",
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
    if not _is_fyers_eligible_history(symbol, exchange, interval, start_date, end_date):
        return None

    client = get_fyers_client()
    if client is None:
        return None

    cached = _read_history_cache(symbol, exchange, interval, start_date, end_date)
    if cached is not None:
        return cached

    fyers_res = _FYERS_INTERVAL_MAP.get(interval)
    if not fyers_res:
        return None

    if not _reserve_fyers_slot(is_history=True):
        return None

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
            _handle_fyers_error_response(resp, "history")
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
    allow_fyers: bool = True,
) -> tuple[bool, dict[str, Any], int]:
    """Fetch OHLCV history with budget-aware Fyers v3 primary and Shoonya fallback.

    Both Fyers and Shoonya responses are persisted to disk so restarting the
    server or re-opening tabs does not re-burn broker API limits for the same
    symbol/interval/date window. Concurrent identical calls are coalesced.
    """
    flight_key = (
        symbol.upper(),
        exchange.upper(),
        interval,
        str(start_date),
        str(end_date),
        bool(allow_fyers),
    )
    leader_slot: dict[str, Any] | None = None
    with _INFLIGHT_LOCK:
        existing_slot = _INFLIGHT_HISTORY.get(flight_key)
        if existing_slot is None:
            leader_slot = {"event": threading.Event(), "result": None}
            _INFLIGHT_HISTORY[flight_key] = leader_slot

    if existing_slot is not None:
        existing_slot["event"].wait(timeout=35.0)
        res = existing_slot.get("result")
        if res is not None:
            return res

    try:
        result = _execute_hybrid_history(
            symbol,
            exchange,
            interval,
            start_date,
            end_date,
            auth_token=auth_token,
            feed_token=feed_token,
            broker=broker,
            allow_fyers=allow_fyers,
        )
        if leader_slot is not None:
            leader_slot["result"] = result
        return result
    finally:
        if leader_slot is not None:
            with _INFLIGHT_LOCK:
                _INFLIGHT_HISTORY.pop(flight_key, None)
                leader_slot["event"].set()


def _execute_hybrid_history(
    symbol: str,
    exchange: str,
    interval: str,
    start_date: str,
    end_date: str,
    *,
    auth_token: str | None = None,
    feed_token: str | None = None,
    broker: str | None = None,
    allow_fyers: bool = True,
) -> tuple[bool, dict[str, Any], int]:
    if allow_fyers:
        fyers_records = _fetch_fyers_history(symbol, exchange, interval, start_date, end_date)
        if fyers_records:
            return (
                True,
                {"status": "success", "source": "fyers", "data": fyers_records},
                200,
            )

    # Check persistent Shoonya disk cache before hitting broker API again
    cached_shoonya = _read_history_cache(
        symbol,
        exchange,
        interval,
        start_date,
        end_date,
        cache_dir=_SHOONYA_CACHE_DIR,
    )
    if cached_shoonya:
        return (
            True,
            {"status": "success", "source": broker or "shoonya", "data": cached_shoonya},
            200,
        )

    # Fallback / direct route to Shoonya
    if not auth_token or not broker:
        auth_token, feed_token, broker = get_shoonya_session_credentials()
    if auth_token and broker:
        from services.history_service import get_history_with_auth

        ok, payload, code = get_history_with_auth(
            auth_token, feed_token, broker, symbol, exchange, interval, start_date, end_date
        )
        if ok and isinstance(payload, dict):
            payload.setdefault("source", broker)
            rows = payload.get("data")
            if isinstance(rows, list) and rows:
                _write_history_cache(
                    symbol,
                    exchange,
                    interval,
                    start_date,
                    end_date,
                    rows,
                    cache_dir=_SHOONYA_CACHE_DIR,
                )
        return ok, payload, code

    return (
        False,
        {
            "status": "error",
            "message": f"Neither Fyers Data nor Shoonya session is available for {exchange}:{symbol}",
        },
        503,
    )


def get_hybrid_history_df_with_source(
    symbol: str,
    exchange: str = "NSE",
    interval: str = "5m",
    lookback_days: int = 30,
    *,
    allow_fyers: bool = True,
) -> tuple[pd.DataFrame | None, str | None]:
    """Return ``(df, source)`` (UTC DatetimeIndex) using Fyers primary + Shoonya fallback."""
    now_utc = datetime.now(UTC)
    end_date = now_utc.strftime("%Y-%m-%d")
    start_date = (now_utc - timedelta(days=lookback_days)).strftime("%Y-%m-%d")

    ok, payload, _ = get_hybrid_history(
        symbol,
        exchange,
        interval,
        start_date,
        end_date,
        allow_fyers=allow_fyers,
    )
    if not ok or payload.get("status") != "success":
        return None, None

    rows = payload.get("data") or []
    if not rows:
        return None, None

    source = str(payload.get("source") or "shoonya")
    df = pd.DataFrame(rows)
    if "timestamp" not in df.columns or "close" not in df.columns:
        return None, None

    df["timestamp"] = pd.to_datetime(df["timestamp"], unit="s", utc=True)
    df = df.set_index("timestamp").sort_index()
    for col in ("open", "high", "low", "close", "volume"):
        if col not in df.columns:
            df[col] = 0.0
        df[col] = pd.to_numeric(df[col], errors="coerce")
    df = df.dropna(subset=["open", "high", "low", "close"])
    df["volume"] = df["volume"].fillna(0)
    return df[["open", "high", "low", "close", "volume"]], source


def get_hybrid_history_df(
    symbol: str,
    exchange: str = "NSE",
    interval: str = "5m",
    lookback_days: int = 30,
    *,
    allow_fyers: bool = True,
) -> pd.DataFrame | None:
    """Return OHLCV DataFrame (UTC DatetimeIndex) using Fyers primary + Shoonya fallback."""
    df, _ = get_hybrid_history_df_with_source(
        symbol=symbol,
        exchange=exchange,
        interval=interval,
        lookback_days=lookback_days,
        allow_fyers=allow_fyers,
    )
    return df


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

    # Backup 1: Flattrade PiConnectTP quotes (fast, no Fyers daily quota cost)
    ft_quote = get_flattrade_quote(symbol, exchange)
    if ft_quote is not None:
        return ft_quote

    # Backup 2: Fyers v3 quotes (shares global backoff/quota guard)
    exch_up = (exchange or "NSE").strip().upper()
    if exch_up not in _FYERS_ELIGIBLE_EXCHANGES:
        return None
    client = get_fyers_client()
    if client is None or not _reserve_fyers_slot(is_history=False):
        return None
    fyers_sym = to_fyers_symbol(symbol, exchange)
    _throttle_fyers()
    try:
        resp = client.quotes({"symbols": fyers_sym})
        if not isinstance(resp, dict) or resp.get("s") != "ok":
            _handle_fyers_error_response(resp, "quotes")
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

    # 1. Shoonya primary (parallel chunks of 40)
    auth_token, feed_token, broker = get_shoonya_session_credentials()
    if auth_token and broker:
        try:
            from services.quotes_service import get_multiquotes_with_auth

            req_items = [{"symbol": s.upper(), "exchange": e.upper()} for s, e in items]
            chunks = [req_items[i : i + 40] for i in range(0, len(req_items), 40)]

            def _fetch_shoonya_chunk(chunk):
                return get_multiquotes_with_auth(auth_token, feed_token, broker, chunk)

            with ThreadPoolExecutor(max_workers=min(4, len(chunks))) as pool:
                futs = [pool.submit(_fetch_shoonya_chunk, ch) for ch in chunks]
                for fut in as_completed(futs):
                    try:
                        ok, payload, _ = fut.result()
                    except Exception as exc:
                        logger.debug(f"Shoonya multiquotes chunk failed: {exc}")
                        continue
                    if not ok or payload.get("status") != "success":
                        continue
                    for res in payload.get("results") or []:
                        # OpenAlgo's multiquotes omits per-item `status` on success.
                        if res.get("status") not in (None, "success"):
                            continue
                        d = res.get("data") or {}
                        ltp = float(d.get("ltp") or 0)
                        if ltp <= 0:
                            continue
                        prev = float(d.get("prev_close") or 0)
                        key = (
                            str(res.get("symbol") or "").upper(),
                            str(res.get("exchange") or "").upper(),
                        )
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

    # 2. Flattrade PiConnectAPI parallel fill for any missing items (NSE/NFO/BSE/BFO/MCX)
    ft_missing = [
        (sym.upper(), exch.upper())
        for sym, exch in items
        if (sym.upper(), exch.upper()) not in out
    ]
    if ft_missing:
        with ThreadPoolExecutor(max_workers=min(8, len(ft_missing))) as pool:
            fut_map = {
                pool.submit(get_flattrade_quote, sym, exch): (sym, exch)
                for sym, exch in ft_missing
            }
            for fut in as_completed(fut_map):
                key = fut_map[fut]
                try:
                    fq = fut.result()
                except Exception:
                    fq = None
                if fq is not None:
                    out[key] = fq

    # 3. Fyers v3 fill/backup for any missing spot/index items (chunks of 50)
    missing = [
        (s.upper(), e.upper())
        for s, e in items
        if (s.upper(), e.upper()) not in out and e.upper() in _FYERS_ELIGIBLE_EXCHANGES
    ]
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
                if not _reserve_fyers_slot(is_history=False):
                    break
                batch = fyers_syms[i : i + 50]
                _throttle_fyers()
                try:
                    resp = client.quotes({"symbols": ",".join(batch)})
                    if not isinstance(resp, dict) or resp.get("s") != "ok":
                        _handle_fyers_error_response(resp, "multiquotes")
                        break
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
