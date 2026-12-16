"""Unit & integration tests for Dual-Broker Hybrid Data Router, Fyers Auto-Login, and AI Engines."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock, patch

import numpy as np
import pandas as pd


def _sample_df(n: int = 80) -> pd.DataFrame:
    now = datetime.now(UTC)
    idx = pd.date_range(end=now, periods=n, freq="5min", tz="UTC")
    base = 100.0 + np.linspace(0, 5, n) + np.sin(np.linspace(0, 6, n)) * 0.5
    return pd.DataFrame(
        {
            "open": base - 0.2,
            "high": base + 0.5,
            "low": base - 0.5,
            "close": base,
            "volume": np.full(n, 1000.0),
        },
        index=idx,
    )


def test_fyers_autologin_graceful_when_missing_env(monkeypatch):
    from broker import fyers_auto_login as fal

    for k in ("FYERS_CLIENT_ID", "FYERS_APP_ID", "FYERS_SECRET_KEY", "FYERS_TOTP_KEY", "FYERS_PIN"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("FYERS_AUTOLOGIN", "true")

    ok = fal.run_fyers_autologin()
    assert ok is False
    st = fal.get_fyers_status()
    assert st["connected"] is False
    assert st["status"] == "Disconnected"


def test_fyers_autologin_uses_daily_cached_token(monkeypatch, tmp_path):
    from broker import fyers_auto_login as fal

    token_file = tmp_path / "fyers_token.txt"
    token_file.write_text(
        json.dumps(
            {
                "date": fal._today_ist(),
                "client_id": "XY12345",
                "access_token": "tok_today_123",
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("FYERS_AUTOLOGIN", "true")
    monkeypatch.setenv("FYERS_CLIENT_ID", "XY12345")
    monkeypatch.setenv("FYERS_APP_ID", "APP123-100")
    monkeypatch.setenv("FYERS_SECRET_KEY", "sec123")
    monkeypatch.setenv("FYERS_TOTP_KEY", "JBSWY3DPEHPK3PXP")
    monkeypatch.setenv("FYERS_PIN", "1234")
    monkeypatch.setenv("FYERS_TOKEN_FILE", str(token_file))

    mock_client = MagicMock()
    mock_client.get_profile.return_value = {"s": "ok", "code": 200}

    with patch.object(fal, "_build_fyers_client", return_value=mock_client):
        ok = fal.run_fyers_autologin()

    assert ok is True
    assert fal.get_fyers_client() is mock_client
    assert fal.get_fyers_status()["status"] == "Connected"


def test_hybrid_history_fyers_primary_and_shoonya_fallback(tmp_path, monkeypatch):
    from services import hybrid_data_router as hdr

    monkeypatch.setattr(hdr, "_CACHE_DIR", tmp_path / "fyers_cache")
    mock_fyers = MagicMock()
    mock_fyers.history.return_value = {
        "s": "ok",
        "candles": [[1700000000, 100.0, 102.0, 99.0, 101.5, 5000]],
    }

    with patch.object(hdr, "get_fyers_client", return_value=mock_fyers):
        ok, payload, code = hdr.get_hybrid_history(
            "RELIANCE", "NSE", "5m", "2026-01-01", "2026-01-02"
        )
    assert ok is True
    assert code == 200
    assert payload["source"] == "fyers"
    assert len(payload["data"]) == 1

    # Now simulate Fyers down -> Shoonya fallback
    with (
        patch.object(hdr, "get_fyers_client", return_value=None),
        patch.object(hdr, "get_shoonya_session_credentials", return_value=("auth", "feed", "shoonya")),
        patch(
            "services.history_service.get_history_with_auth",
            return_value=(True, {"status": "success", "data": [{"timestamp": 1700000300, "close": 102.0}]}, 200),
        ),
    ):
        ok2, payload2, code2 = hdr.get_hybrid_history(
            "RELIANCE", "NSE", "5m", "2026-01-01", "2026-01-02"
        )
    assert ok2 is True
    assert code2 == 200
    assert payload2["source"] == "shoonya"


def test_kronos_and_ultron_services_on_hybrid_df():
    from services.ai_engines.kronos_forecast_service import forecast_next_candle
    from services.ai_engines.ultron_analysis_service import analyze_symbol

    df = _sample_df(80)
    with (
        patch("services.ai_engines.kronos_forecast_service.get_hybrid_history_df", return_value=df),
        patch("services.ai_engines.ultron_analysis_service.get_hybrid_history_df", return_value=df),
    ):
        k_out = forecast_next_candle("NIFTY", "NSE_INDEX", "5m")
        u_out = analyze_symbol("NIFTY", "NSE_INDEX", "15m", include_news=False)

    assert k_out["status"] == "success"
    assert k_out["direction"] in ("BULLISH", "BEARISH", "NEUTRAL")
    assert k_out["predicted_high"] >= k_out["predicted_low"]

    assert u_out["status"] == "success"
    assert u_out["trend"] in ("BULLISH", "BEARISH", "SIDEWAYS")
    assert -5 <= u_out["score"] <= 5


def test_agent_ai_toolkit_sandbox_order_routing():
    from services.agent.tools import ToolContext
    from services.agent.tools.ai_engines import AIEnginesToolkit

    ctx = ToolContext(api_key="test_key_123", trading_enabled=False, analyzer_mode=True)
    tk = AIEnginesToolkit(ctx)

    with patch(
        "services.agent.tools.ai_engines.sandbox_place_order",
        return_value=(True, {"status": "success", "orderid": "SBX123"}, 200),
    ) as mock_sbx:
        raw = tk.ai_sandbox_order("RELIANCE", "NSE", "BUY", 1)

    parsed = json.loads(raw)
    assert parsed["sandbox_only"] is True
    assert parsed["ok"] is True
    mock_sbx.assert_called_once()
