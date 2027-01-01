"""Flattrade PiConnectTP fast data client & daily OAuth token cache.

Provides non-blocking daily token caching in ``keys/flattrade_token.txt`` (IST date),
OAuth request-code exchange, and fast live quotes / historical OHLCV via
``https://piconnect.flattrade.in/PiConnectTP/``.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import pandas as pd
import pyotp
import pytz
import requests
from requests.adapters import HTTPAdapter

from utils.logging import get_logger

logger = get_logger(__name__)

_IST = pytz.timezone("Asia/Kolkata")
_DEFAULT_TOKEN_FILE = "keys/flattrade_token.txt"
_AUTH_URL = "https://auth.flattrade.in/"
_SESSION_URL = "https://authapi.flattrade.in/auth/session"
_FTAUTH_URL = "https://authapi.flattrade.in/ftauth"
_TOKEN_URL = "https://authapi.flattrade.in/trade/apitoken"
_BASE_URL = "https://piconnect.flattrade.in/PiConnectAPI"

_lock = threading.Lock()
_cached_token: str | None = None
_cached_date: str | None = None
_last_error: str | None = None
_login_thread: threading.Thread | None = None
_http_session: requests.Session | None = None
_token_cache: dict[tuple[str, str], tuple[str, str]] = {}


def _get_http_session() -> requests.Session:
    global _http_session
    if _http_session is None:
        with _lock:
            if _http_session is None:
                sess = requests.Session()
                adapter = HTTPAdapter(pool_connections=16, pool_maxsize=16)
                sess.mount("https://", adapter)
                sess.mount("http://", adapter)
                _http_session = sess
    return _http_session

_EXCH_MAP = {
    "NSE": "NSE",
    "NFO": "NFO",
    "BSE": "BSE",
    "BFO": "BFO",
    "MCX": "MCX",
    "CDS": "CDS",
    "NSE_INDEX": "NSE",
    "BSE_INDEX": "BSE",
}

_INTERVAL_MAP = {
    "1m": "1",
    "3m": "3",
    "5m": "5",
    "10m": "10",
    "15m": "15",
    "30m": "30",
    "60m": "60",
    "1h": "60",
    "120m": "120",
    "240m": "240",
}


def _today_ist() -> str:
    return datetime.now(_IST).strftime("%Y-%m-%d")


def _token_file_path() -> Path:
    raw = os.getenv("FLATTRADE_TOKEN_FILE", _DEFAULT_TOKEN_FILE).strip() or _DEFAULT_TOKEN_FILE
    return Path(raw)


def _load_cached_token() -> str | None:
    p = _token_file_path()
    if not p.exists():
        return None
    try:
        raw = p.read_text(encoding="utf-8").strip()
        if not raw or "|" not in raw:
            return None
        dt, tok = raw.split("|", 1)
        if dt.strip() == _today_ist() and tok.strip():
            return tok.strip()
    except Exception:
        pass
    return None


def save_flattrade_token(token: str) -> None:
    global _cached_token, _cached_date, _last_error
    tok = (token or "").strip()
    if not tok:
        return
    with _lock:
        _cached_token = tok
        _cached_date = _today_ist()
        _last_error = None
        try:
            p = _token_file_path()
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"{_cached_date}|{tok}", encoding="utf-8")
        except Exception as exc:
            logger.warning("Failed to cache Flattrade token: %s", exc)


def get_flattrade_token() -> str | None:
    global _cached_token, _cached_date
    today = _today_ist()
    with _lock:
        if _cached_token and _cached_date == today:
            return _cached_token
        tok = _load_cached_token()
        if tok:
            _cached_token = tok
            _cached_date = today
            return tok
        return None


def get_flattrade_login_url() -> str:
    api_key = os.getenv("FLATTRADE_API_KEY", "").strip()
    return f"{_AUTH_URL}?app_key={api_key}"


def exchange_flattrade_code(request_code: str) -> tuple[bool, str]:
    global _last_error
    api_key = os.getenv("FLATTRADE_API_KEY", "").strip()
    api_secret = os.getenv("FLATTRADE_API_SECRET", "").strip()
    if not api_key or not api_secret:
        msg = "FLATTRADE_API_KEY or FLATTRADE_API_SECRET missing in .env"
        _last_error = msg
        return False, msg

    secret_hash = hashlib.sha256(f"{api_key}{request_code}{api_secret}".encode("utf-8")).hexdigest()
    try:
        resp = requests.post(
            _TOKEN_URL,
            json={"api_key": api_key, "request_code": request_code, "api_secret": secret_hash},
            timeout=10,
        )
        data = resp.json() if resp.content else {}
        if data.get("stat") == "Ok" and data.get("token"):
            save_flattrade_token(data["token"])
            logger.info("Flattrade token saved for client %s", data.get("client", ""))
            return True, "Flattrade connected successfully"
        msg = data.get("emsg") or f"Token exchange failed (HTTP {resp.status_code})"
        _last_error = msg
        return False, msg
    except Exception as exc:
        _last_error = str(exc)
        return False, str(exc)


def flattrade_auto_login(force: bool = False) -> tuple[bool, str]:
    """Authenticate against Flattrade PiConnectTP using TOTP + password."""
    global _last_error
    if not force and get_flattrade_token():
        return True, "Flattrade token already cached for today"

    client_id = os.getenv("FLATTRADE_CLIENT_ID", "").strip()
    password = os.getenv("FLATTRADE_PASSWORD", "").strip()
    totp_secret = os.getenv("FLATTRADE_TOTP_SECRET", "").strip().replace(" ", "")
    api_key = os.getenv("FLATTRADE_API_KEY", "").strip()
    api_secret = os.getenv("FLATTRADE_API_SECRET", "").strip()

    if not all([client_id, password, totp_secret, api_key, api_secret]):
        msg = "Flattrade auto-login credentials incomplete in .env"
        _last_error = msg
        return False, msg

    headers = {
        "User-Agent": "Mozilla/5.0",
        "Accept": "application/json",
        "Origin": "https://auth.flattrade.in",
        "Referer": "https://auth.flattrade.in/",
    }
    try:
        sess = requests.Session()
        sess_resp = sess.post(_SESSION_URL, headers=headers, timeout=10)
        sid = sess_resp.text.strip().strip('"')
        if not sid:
            msg = f"Flattrade session init failed (HTTP {sess_resp.status_code})"
            _last_error = msg
            return False, msg

        pwd_hash = hashlib.sha256(password.encode("utf-8")).hexdigest()
        otp = pyotp.TOTP(totp_secret).now()
        auth_payload = {
            "UserName": client_id,
            "Password": pwd_hash,
            "PAN_DOB": otp,
            "App": "",
            "ClientID": "",
            "Key": "",
            "APIKey": api_key,
            "Sid": sid,
            "Override": "",
            "Source": "AUTHPAGE",
        }
        auth_resp = sess.post(_FTAUTH_URL, json=auth_payload, headers=headers, timeout=10)
        auth_data = auth_resp.json() if auth_resp.content else {}
        redir = (auth_data.get("RedirectURL") or "").strip()
        if not redir:
            msg = auth_data.get("emsg") or f"Flattrade ftauth failed (HTTP {auth_resp.status_code})"
            _last_error = msg
            return False, msg

        code = (parse_qs(urlparse(redir).query).get("code") or [""])[0].strip()
        if not code:
            msg = "Flattrade RedirectURL missing request code"
            _last_error = msg
            return False, msg

        return exchange_flattrade_code(code)
    except Exception as exc:
        _last_error = str(exc)
        return False, str(exc)


def start_flattrade_autologin_async() -> None:
    """Kick off Flattrade TOTP auto-login in a background daemon thread."""
    global _login_thread
    if os.getenv("FLATTRADE_AUTOLOGIN", "true").strip().lower() not in ("1", "true", "yes"):
        return
    if _login_thread is not None and _login_thread.is_alive():
        return

    def _run():
        ok, msg = flattrade_auto_login()
        if ok:
            logger.info("Flattrade auto-login ready: %s", msg)
        else:
            logger.warning("Flattrade auto-login skipped/failed: %s", msg)

    _login_thread = threading.Thread(target=_run, name="FlattradeAutoLogin", daemon=True)
    _login_thread.start()


def get_flattrade_status() -> dict[str, Any]:
    tok = get_flattrade_token()
    return {
        "configured": bool(os.getenv("FLATTRADE_API_KEY", "").strip() and os.getenv("FLATTRADE_CLIENT_ID", "").strip()),
        "connected": bool(tok),
        "client_id": os.getenv("FLATTRADE_CLIENT_ID", "").strip(),
        "token_date": _cached_date,
        "last_error": _last_error,
        "login_url": get_flattrade_login_url(),
    }


def _resolve_noren_token(symbol: str, exchange: str) -> tuple[str, str] | None:
    sym_up = symbol.strip().upper()
    exch_up = exchange.strip().upper()
    cache_key = (sym_up, exch_up)
    cached = _token_cache.get(cache_key)
    if cached is not None:
        return cached
    try:
        from database.symbol import SymToken, db_session

        row = (
            db_session.query(SymToken.token, SymToken.brexchange)
            .filter(SymToken.symbol == sym_up, SymToken.exchange == exch_up)
            .first()
        )
        if row and row[0]:
            ft_exch = _EXCH_MAP.get(exch_up, row[1] or exch_up)
            val = (str(row[0]), ft_exch)
            _token_cache[cache_key] = val
            return val
    except Exception as exc:
        logger.debug("Flattrade token lookup failed for %s:%s: %s", exchange, symbol, exc)
    return None


def _post_piconnect(endpoint: str, payload: dict[str, Any]) -> dict[str, Any] | list[Any] | None:
    tok = get_flattrade_token()
    if not tok:
        return None
    body = f"jData={json.dumps(payload, separators=(',', ':'))}&jKey={tok}"
    try:
        resp = _get_http_session().post(
            f"{_BASE_URL}/{endpoint}",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=5,
        )
        if resp.status_code != 200:
            return None
        return resp.json()
    except Exception as exc:
        logger.debug("Flattrade %s error: %s", endpoint, exc)
        return None


def get_flattrade_quote(symbol: str, exchange: str) -> dict[str, Any] | None:
    client_id = os.getenv("FLATTRADE_CLIENT_ID", "").strip()
    if not client_id or not get_flattrade_token():
        return None
    resolved = _resolve_noren_token(symbol, exchange)
    if not resolved:
        return None
    token, ft_exch = resolved
    data = _post_piconnect("GetQuotes", {"uid": client_id, "exch": ft_exch, "token": token})
    if not isinstance(data, dict) or data.get("stat") != "Ok":
        return None
    ltp = float(data.get("lp") or 0)
    if ltp <= 0:
        return None
    prev = float(data.get("c") or 0)
    return {
        "sym": symbol.upper(),
        "exchange": exchange.upper(),
        "ltp": round(ltp, 2),
        "prev": round(prev, 2) if prev else None,
        "open": float(data["o"]) if data.get("o") else None,
        "high": float(data["h"]) if data.get("h") else None,
        "low": float(data["l"]) if data.get("l") else None,
        "volume": int(float(data.get("v") or 0)),
        "pct": round((ltp / prev - 1) * 100, 2) if prev > 0 else None,
        "live": True,
        "source": "flattrade",
    }


def get_flattrade_history(
    symbol: str,
    exchange: str,
    interval: str,
    start_date: str,
    end_date: str,
) -> pd.DataFrame | None:
    client_id = os.getenv("FLATTRADE_CLIENT_ID", "").strip()
    ft_int = _INTERVAL_MAP.get(interval)
    if not client_id or not ft_int or not get_flattrade_token():
        return None
    resolved = _resolve_noren_token(symbol, exchange)
    if not resolved:
        return None
    token, ft_exch = resolved
    st_dt = _IST.localize(datetime.strptime(start_date, "%Y-%m-%d"))
    en_dt = _IST.localize(datetime.strptime(end_date, "%Y-%m-%d").replace(hour=23, minute=59, second=59))
    data = _post_piconnect(
        "TPSeries",
        {
            "uid": client_id,
            "exch": ft_exch,
            "token": token,
            "st": str(int(st_dt.timestamp())),
            "et": str(int(en_dt.timestamp())),
            "intrv": ft_int,
        },
    )
    if not isinstance(data, list) or not data:
        return None
    rows = []
    for item in data:
        if item.get("stat") != "Ok":
            continue
        ts = item.get("ssboe") or item.get("time")
        if not ts:
            continue
        rows.append(
            {
                "timestamp": int(float(ts)),
                "open": float(item.get("into", 0)),
                "high": float(item.get("inth", 0)),
                "low": float(item.get("intl", 0)),
                "close": float(item.get("intc", 0)),
                "volume": int(float(item.get("intv", 0))),
                "oi": int(float(item.get("oi", 0))),
            }
        )
    if not rows:
        return None
    df = pd.DataFrame(rows).sort_values("timestamp").reset_index(drop=True)
    return df
