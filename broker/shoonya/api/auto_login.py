"""Automated headless OAuth login for Shoonya using Playwright + TOTP."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, urlparse

import pyotp

from broker.shoonya.api.auth_api import authenticate_broker
from utils.logging import get_logger

logger = get_logger(__name__)

_lock = threading.Lock()
_login_thread: threading.Thread | None = None
_last_error: str | None = None


def _extract_code(url: str) -> str | None:
    if not url or "code=" not in url:
        return None
    parsed = urlparse(url)
    code = (parse_qs(parsed.query).get("code") or [""])[0].strip()
    return code or None


def _capture_oauth_code_in_process(
    oauth_url: str,
    user_id: str,
    password: str,
    totp_secret: str,
) -> tuple[str | None, str | None]:
    """Run Playwright Chromium in a clean asyncio environment to capture OAuth ?code=."""
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        return None, "playwright package not installed"

    captured_code: dict[str, str | None] = {"code": None}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context()
            page = context.new_page()

            def _on_request(req) -> None:
                if captured_code["code"] is None:
                    c = _extract_code(req.url)
                    if c:
                        captured_code["code"] = c

            page.on("request", _on_request)
            page.route(
                "**/*shoonya/callback*",
                lambda route: (
                    captured_code.__setitem__(
                        "code", _extract_code(route.request.url) or captured_code["code"]
                    ),
                    route.fulfill(status=200, content_type="text/plain", body="OK"),
                ),
            )

            page.goto(oauth_url, wait_until="domcontentloaded", timeout=30_000)

            # Wait for the visible 3-field login form on trade.shoonya.com
            # (the page also renders hidden inputs like #sipname before the form)
            uid_input = page.locator("input[type='text']:visible, input:not([type]):visible").first
            uid_input.wait_for(state="visible", timeout=20_000)
            uid_input.fill(user_id)

            pwd_inputs = page.locator("input[type='password']:visible")
            pwd_inputs.first.wait_for(state="visible", timeout=10_000)
            pwd_inputs.first.fill(password)

            otp = pyotp.TOTP(totp_secret).now()
            if pwd_inputs.count() >= 2:
                pwd_inputs.nth(1).fill(otp)
            else:
                text_inputs = page.locator(
                    "input[type='text']:visible, input[type='tel']:visible, input[type='number']:visible"
                )
                if text_inputs.count() >= 2:
                    text_inputs.nth(1).fill(otp)

            login_btn = page.locator("button:has-text('Login'):visible, button[type='submit']:visible").first
            login_btn.click()

            deadline = time.monotonic() + 20.0
            while time.monotonic() < deadline and not captured_code["code"]:
                c = _extract_code(page.url)
                if c:
                    captured_code["code"] = c
                    break
                page.wait_for_timeout(200)

            if not captured_code["code"]:
                body_text = (page.locator("body").inner_text(timeout=2000) or "").strip()
                browser.close()
                return None, f"Shoonya OAuth code not captured ({body_text[:160]})"

            browser.close()
            return captured_code["code"], None
    except Exception as exc:
        return None, f"Shoonya Playwright login failed: {exc}"


def _capture_oauth_code_subprocess(
    oauth_url: str,
    user_id: str,
    password: str,
    totp_secret: str,
) -> tuple[str | None, str | None]:
    """Invoke Playwright in a clean subprocess so Eventlet/SelectorEventLoop never interferes."""
    env = os.environ.copy()
    env["SHOONYA_CAPTURE_URL"] = oauth_url
    env["SHOONYA_CAPTURE_UID"] = user_id
    env["SHOONYA_CAPTURE_PWD"] = password
    env["SHOONYA_CAPTURE_TOTP"] = totp_secret
    try:
        proc = subprocess.run(
            [sys.executable, "-m", "broker.shoonya.api.auto_login", "--capture"],
            capture_output=True,
            text=True,
            timeout=65,
            env=env,
        )
        out = (proc.stdout or "").strip().splitlines()
        for line in reversed(out):
            if line.startswith("{"):
                data = json.loads(line)
                return data.get("code"), data.get("error")
        err = (proc.stderr or proc.stdout or "").strip()
        return None, f"Shoonya capture subprocess failed: {err[:200]}"
    except Exception as exc:
        return None, f"Shoonya capture subprocess error: {exc}"


def run_shoonya_autologin(force: bool = False) -> tuple[bool, str]:
    """Authenticate Shoonya OAuth via headless Chromium + TOTP and persist to auth_db."""
    global _last_error
    from database.auth_db import get_autologin_session, upsert_auth
    from database.user_db import User
    from utils.config import is_shoonya_autologin_enabled

    if not force and not is_shoonya_autologin_enabled():
        return False, "Shoonya auto-login disabled"

    if not force:
        existing = get_autologin_session(broker="shoonya")
        if existing and existing.get("name"):
            return True, f"Shoonya session already active for {existing['name']}"

    full_api_key = os.getenv("BROKER_API_KEY", "").strip()
    if not full_api_key or ":::" not in full_api_key:
        _last_error = "BROKER_API_KEY must be in format userid:::client_id"
        return False, _last_error

    default_uid, client_id = [part.strip() for part in full_api_key.split(":::", 1)]
    user_id = os.getenv("SHOONYA_USER_ID", default_uid).strip() or default_uid
    password = os.getenv("SHOONYA_PASSWORD", "").strip()
    totp_secret = os.getenv("SHOONYA_TOTP_SECRET", "").strip().replace(" ", "")

    if not all([user_id, password, totp_secret, client_id]):
        _last_error = "Shoonya auto-login credentials incomplete in .env"
        return False, _last_error

    oauth_url = f"https://api.shoonya.com/OAuthlogin/authorize/oauth?client_id={client_id}"
    code, cap_err = _capture_oauth_code_subprocess(oauth_url, user_id, password, totp_secret)
    if not code:
        _last_error = cap_err or "Shoonya OAuth code capture failed"
        logger.warning(_last_error)
        return False, _last_error

    auth_token, shoonya_uid, err = authenticate_broker(code)
    if not auth_token:
        _last_error = err or "Shoonya GenAcsTok exchange failed"
        return False, _last_error

    user_row = User.query.first()
    app_username = user_row.username if user_row else "admin"
    upsert_auth(
        app_username,
        auth_token,
        broker="shoonya",
        feed_token=None,
        user_id=shoonya_uid,
        autologin_enabled=True,
    )
    _last_error = None
    logger.info(f"Shoonya auto-login succeeded for {app_username} ({shoonya_uid})")
    return True, f"Shoonya connected for {app_username}"


def start_shoonya_autologin_async(
    db_ready: threading.Event | None = None,
    app=None,
) -> threading.Thread | None:
    """Run Shoonya morning auto-login in a daemon thread on startup."""
    global _login_thread
    from utils.config import is_shoonya_autologin_enabled

    if not is_shoonya_autologin_enabled():
        return None

    with _lock:
        if _login_thread is not None and _login_thread.is_alive():
            return _login_thread

        def _worker() -> None:
            if db_ready is not None:
                db_ready.wait(timeout=30)
            try:
                if app is not None:
                    with app.app_context():
                        ok, msg = run_shoonya_autologin(force=False)
                else:
                    ok, msg = run_shoonya_autologin(force=False)
                if ok:
                    logger.info(f"Shoonya startup auto-login: {msg}")
                else:
                    logger.warning(f"Shoonya startup auto-login skipped/failed: {msg}")
            except Exception as exc:
                logger.warning(f"Shoonya startup auto-login error: {exc}")

        t = threading.Thread(target=_worker, name="shoonya-autologin", daemon=True)
        t.start()
        _login_thread = t
        return t


if __name__ == "__main__":
    if "--capture" in sys.argv:
        c, e = _capture_oauth_code_in_process(
            os.environ.get("SHOONYA_CAPTURE_URL", ""),
            os.environ.get("SHOONYA_CAPTURE_UID", ""),
            os.environ.get("SHOONYA_CAPTURE_PWD", ""),
            os.environ.get("SHOONYA_CAPTURE_TOTP", ""),
        )
        print(json.dumps({"code": c, "error": e}), flush=True)
