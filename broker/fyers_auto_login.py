"""Non-blocking Fyers v3 TOTP + PIN auto-login with daily token caching.

Authenticates against Fyers API v3 on OpenAlgo startup in a background daemon
thread and caches the daily access token in ``keys/fyers_token.txt`` (IST date).
If credentials are missing, ``fyers-apiv3`` is not installed, or authentication
fails, a warning is logged and the application continues booting normally.
"""

from __future__ import annotations

import base64
import json
import os
import threading
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import pyotp
import pytz
import requests

from utils.logging import get_logger

logger = get_logger(__name__)

_IST = pytz.timezone("Asia/Kolkata")
_DEFAULT_TOKEN_FILE = "keys/fyers_token.txt"

_SEND_OTP_URL = "https://api-t2.fyers.in/vagator/v2/send_login_otp_v2"
_VERIFY_OTP_URL = "https://api-t2.fyers.in/vagator/v2/verify_otp"
_VERIFY_PIN_URL = "https://api-t2.fyers.in/vagator/v2/verify_pin_v2"
_TOKEN_URL = "https://api-t1.fyers.in/api/v3/token"

_lock = threading.Lock()
_fyers_client: Any | None = None
_access_token: str | None = None
_token_date: str | None = None
_last_error: str | None = None
_login_thread: threading.Thread | None = None


def _today_ist() -> str:
    return datetime.now(_IST).strftime("%Y-%m-%d")


def _b64(value: str) -> str:
    return base64.b64encode(value.encode("utf-8")).decode("ascii")


def _split_app_id(app_id: str) -> tuple[str, str]:
    if "-" in app_id:
        prefix, app_type = app_id.rsplit("-", 1)
        return prefix.strip(), app_type.strip() or "100"
    return app_id.strip(), "100"


def _token_file_path() -> Path:
    raw = os.getenv("FYERS_TOKEN_FILE", _DEFAULT_TOKEN_FILE).strip() or _DEFAULT_TOKEN_FILE
    return Path(raw)


def _read_cached_token(expected_client_id: str) -> str | None:
    path = _token_file_path()
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    if data.get("date") != _today_ist():
        return None
    if expected_client_id and data.get("client_id") != expected_client_id:
        return None
    token = (data.get("access_token") or "").strip()
    return token or None


def _write_cached_token(client_id: str, access_token: str) -> None:
    path = _token_file_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "date": _today_ist(),
        "client_id": client_id,
        "access_token": access_token,
        "updated_at": datetime.now(_IST).isoformat(),
    }
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def _build_fyers_client(app_id: str, access_token: str) -> Any:
    from fyers_apiv3 import fyersModel

    return fyersModel.FyersModel(
        client_id=app_id,
        token=access_token,
        is_async=False,
        log_path="",
    )


def _validate_client(client: Any) -> bool:
    try:
        resp = client.get_profile()
        return isinstance(resp, dict) and (resp.get("s") == "ok" or resp.get("code") == 200)
    except Exception as exc:
        logger.debug(f"Fyers profile validation failed: {exc}")
        return False


def _perform_totp_pin_login(
    client_id: str,
    app_id: str,
    secret_key: str,
    redirect_uri: str,
    totp_key: str,
    pin: str,
) -> str:
    from fyers_apiv3 import fyersModel

    session_http = requests.Session()
    session_http.headers.update({"Content-Type": "application/json"})

    # 1. Request OTP session
    r1 = session_http.post(
        _SEND_OTP_URL,
        json={"fy_id": _b64(client_id), "app_id": "2"},
        timeout=15,
    )
    r1.raise_for_status()
    j1 = r1.json()
    req_key = j1.get("request_key")
    if not req_key:
        raise RuntimeError(f"send_login_otp failed: {j1.get('message', j1)}")

    # 2. Verify TOTP
    otp_code = pyotp.TOTP(totp_key.replace(" ", "")).now()
    r2 = session_http.post(
        _VERIFY_OTP_URL,
        json={"request_key": req_key, "otp": otp_code},
        timeout=15,
    )
    r2.raise_for_status()
    j2 = r2.json()
    req_key_2 = j2.get("request_key")
    if not req_key_2:
        raise RuntimeError(f"verify_otp failed: {j2.get('message', j2)}")

    # 3. Verify PIN
    r3 = session_http.post(
        _VERIFY_PIN_URL,
        json={"request_key": req_key_2, "identity_type": "pin", "identifier": _b64(pin)},
        timeout=15,
    )
    r3.raise_for_status()
    j3 = r3.json()
    vagator_token = (j3.get("data") or {}).get("access_token")
    if not vagator_token:
        raise RuntimeError(f"verify_pin failed: {j3.get('message', j3)}")

    # 4. Exchange for auth_code
    app_prefix, app_type = _split_app_id(app_id)
    r4 = session_http.post(
        _TOKEN_URL,
        headers={"Authorization": f"Bearer {vagator_token}"},
        json={
            "fyers_id": client_id,
            "app_id": app_prefix,
            "redirect_uri": redirect_uri,
            "appType": app_type,
            "code_challenge": "",
            "state": "openalgo_fyers",
            "scope": "",
            "nonce": "",
            "response_type": "code",
            "create_cookie": True,
        },
        timeout=15,
    )
    r4.raise_for_status()
    j4 = r4.json()
    redirect_out = j4.get("Url") or j4.get("url")
    if not redirect_out:
        raise RuntimeError(f"v3 token exchange failed: {j4.get('message', j4)}")

    auth_codes = parse_qs(urlparse(redirect_out).query).get("auth_code")
    if not auth_codes:
        raise RuntimeError("auth_code missing in Fyers redirect URL")

    # 5. Generate final v3 access_token
    fyers_session = fyersModel.SessionModel(
        client_id=app_id,
        secret_key=secret_key,
        redirect_uri=redirect_uri,
        response_type="code",
        grant_type="authorization_code",
    )
    fyers_session.set_token(auth_codes[0])
    token_resp = fyers_session.generate_token()
    access_token = (token_resp or {}).get("access_token")
    if not access_token:
        raise RuntimeError(f"generate_token failed: {token_resp}")

    return access_token


def run_fyers_autologin() -> bool:
    """Authenticate Fyers v3 synchronously (safe to call from a background thread)."""
    global _fyers_client, _access_token, _token_date, _last_error

    enabled = os.getenv("FYERS_AUTOLOGIN", "true").strip().lower() in ("true", "1", "yes", "t")
    if not enabled:
        with _lock:
            _last_error = "FYERS_AUTOLOGIN disabled"
        logger.info("Fyers auto-login skipped (FYERS_AUTOLOGIN=false).")
        return False

    client_id = os.getenv("FYERS_CLIENT_ID", "").strip()
    app_id = os.getenv("FYERS_APP_ID", "").strip()
    secret_key = os.getenv("FYERS_SECRET_KEY", "").strip()
    redirect_uri = os.getenv("FYERS_REDIRECT_URI", "https://127.0.0.1:5000/fyers/callback").strip()
    totp_key = os.getenv("FYERS_TOTP_KEY", "").strip()
    pin = os.getenv("FYERS_PIN", "").strip()

    required_base = {
        "FYERS_CLIENT_ID": client_id,
        "FYERS_APP_ID": app_id,
    }
    missing_base = [k for k, v in required_base.items() if not v or v.startswith("YOUR_")]
    if missing_base:
        msg = f"Fyers auto-login skipped; missing/placeholder env vars: {', '.join(missing_base)}"
        with _lock:
            _last_error = msg
        logger.warning(msg)
        return False

    try:
        import fyers_apiv3  # noqa: F401
    except ImportError:
        msg = "fyers-apiv3 package not installed; Fyers data feed unavailable"
        with _lock:
            _last_error = msg
        logger.warning(msg)
        return False

    try:
        # 1. Try today's cached token first (works even before TOTP/PIN are configured)
        cached = _read_cached_token(client_id)
        if cached:
            client = _build_fyers_client(app_id, cached)
            if _validate_client(client):
                with _lock:
                    _fyers_client = client
                    _access_token = cached
                    _token_date = _today_ist()
                    _last_error = None
                logger.info("Fyers v3 session restored from daily token cache.")
                return True
            logger.info("Cached Fyers token expired or invalid; re-authenticating...")

        # 2. Fresh TOTP + PIN login requires secret, TOTP key, and PIN
        required_login = {
            "FYERS_SECRET_KEY": secret_key,
            "FYERS_TOTP_KEY": totp_key,
            "FYERS_PIN": pin,
        }
        missing_login = [k for k, v in required_login.items() if not v or v.startswith("YOUR_")]
        if missing_login:
            msg = f"Fyers TOTP auto-login skipped; missing/placeholder env vars: {', '.join(missing_login)}"
            with _lock:
                _last_error = msg
            logger.warning(msg)
            return False

        # 2. Fresh TOTP + PIN login
        token = _perform_totp_pin_login(
            client_id=client_id,
            app_id=app_id,
            secret_key=secret_key,
            redirect_uri=redirect_uri,
            totp_key=totp_key,
            pin=pin,
        )
        client = _build_fyers_client(app_id, token)
        _write_cached_token(client_id, token)

        with _lock:
            _fyers_client = client
            _access_token = token
            _token_date = _today_ist()
            _last_error = None

        logger.info("Fyers v3 auto-login succeeded and daily token cached.")
        return True
    except Exception as exc:
        with _lock:
            _fyers_client = None
            _access_token = None
            _last_error = str(exc)
        logger.warning(f"Fyers v3 auto-login failed (continuing boot): {exc}")
        return False


def start_fyers_autologin_async() -> threading.Thread | None:
    """Start Fyers v3 auto-login in a non-blocking daemon thread."""
    global _login_thread
    with _lock:
        if _login_thread is not None and _login_thread.is_alive():
            return _login_thread
        t = threading.Thread(
            target=run_fyers_autologin,
            name="fyers-autologin",
            daemon=True,
        )
        _login_thread = t
        t.start()
        return t


def get_fyers_client() -> Any | None:
    """Return the active FyersModel client if connected for today's trading date."""
    with _lock:
        if _fyers_client is not None and _token_date == _today_ist():
            return _fyers_client
        return None


def get_fyers_access_token() -> str | None:
    """Return the active Fyers v3 access token (or None if disconnected)."""
    with _lock:
        if _access_token and _token_date == _today_ist():
            return _access_token
        return None


def get_fyers_status() -> dict[str, Any]:
    """Return current Fyers connection status for health checks and UI."""
    with _lock:
        connected = _fyers_client is not None and _token_date == _today_ist()
        return {
            "connected": connected,
            "status": "Connected" if connected else "Disconnected",
            "token_date": _token_date,
            "last_error": _last_error,
            "client_id": os.getenv("FYERS_CLIENT_ID", "").strip() or None,
        }
