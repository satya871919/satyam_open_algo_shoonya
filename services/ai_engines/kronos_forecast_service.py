"""Kronos Forecast Service built on top of the Dual-Broker Hybrid Data Router.

Uses Fyers v3 (primary) + Shoonya (fallback) OHLCV candles to forecast
next-candle direction and price range. If ``torch`` and Kronos pretrained
weights are available, runs ``KronosPredictor`` from ``external_engines/Kronos``;
otherwise falls back to a deterministic ATR + EMA momentum range estimator
and explicitly reports the engine mode used.
"""

from __future__ import annotations

import os
import sys
import threading
from datetime import timedelta
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from services.hybrid_data_router import get_hybrid_history_df
from utils.logging import get_logger

logger = get_logger(__name__)

_KRONOS_DIR = Path("external_engines/Kronos").resolve()
_MODEL_LOCK = threading.Lock()
_PREDICTOR: Any | None = None
_PREDICTOR_FAILED: bool = False


def _load_kronos_predictor() -> Any | None:
    global _PREDICTOR, _PREDICTOR_FAILED
    if _PREDICTOR is not None:
        return _PREDICTOR
    if _PREDICTOR_FAILED:
        return None

    with _MODEL_LOCK:
        if _PREDICTOR is not None:
            return _PREDICTOR
        if _PREDICTOR_FAILED:
            return None

        model_id = os.getenv("KRONOS_MODEL_ID", "").strip()
        tok_id = os.getenv("KRONOS_TOKENIZER_ID", "").strip()
        if not model_id or not tok_id or not _KRONOS_DIR.is_dir():
            _PREDICTOR_FAILED = True
            return None

        try:
            import torch  # noqa: F401

            if str(_KRONOS_DIR) not in sys.path:
                sys.path.insert(0, str(_KRONOS_DIR))
            from model import Kronos, KronosPredictor, KronosTokenizer

            tokenizer = KronosTokenizer.from_pretrained(tok_id)
            model = Kronos.from_pretrained(model_id)
            device = "cuda:0" if torch.cuda.is_available() else "cpu"
            _PREDICTOR = KronosPredictor(model, tokenizer, device=device, max_context=512)
            logger.info(f"Kronos transformer predictor loaded on {device}.")
            return _PREDICTOR
        except Exception as exc:
            logger.info(f"Kronos transformer unavailable ({exc}); using statistical fallback.")
            _PREDICTOR_FAILED = True
            return None


def _interval_delta(interval: str) -> timedelta:
    mapping = {
        "1m": timedelta(minutes=1),
        "3m": timedelta(minutes=3),
        "5m": timedelta(minutes=5),
        "15m": timedelta(minutes=15),
        "30m": timedelta(minutes=30),
        "1h": timedelta(hours=1),
        "60m": timedelta(hours=1),
        "D": timedelta(days=1),
        "1d": timedelta(days=1),
    }
    return mapping.get(interval, timedelta(minutes=5))


def forecast_next_candle(
    symbol: str,
    exchange: str = "NSE",
    interval: str = "5m",
    lookback_days: int = 15,
    pred_len: int = 1,
) -> dict[str, Any]:
    """Forecast next-candle direction and high/low/close range for a symbol."""
    df = get_hybrid_history_df(
        symbol=symbol,
        exchange=exchange,
        interval=interval,
        lookback_days=lookback_days,
    )
    if df is None or len(df) < 20:
        return {
            "status": "error",
            "symbol": symbol.upper(),
            "exchange": exchange.upper(),
            "interval": interval,
            "message": "Insufficient OHLCV history from Fyers/Shoonya hybrid router.",
        }

    last_close = float(df["close"].iloc[-1])
    predictor = _load_kronos_predictor()

    if predictor is not None:
        try:
            ctx = df.tail(256).copy()
            x_ts = pd.Series(ctx.index.tz_localize(None))
            last_t = x_ts.iloc[-1]
            delta = _interval_delta(interval)
            y_ts = pd.Series([last_t + delta * (i + 1) for i in range(pred_len)])
            pred_df = predictor.predict(
                df=ctx[["open", "high", "low", "close", "volume"]].reset_index(drop=True),
                x_timestamp=x_ts,
                y_timestamp=y_ts,
                pred_len=pred_len,
                T=1.0,
                top_p=0.9,
                sample_count=1,
                verbose=False,
            )
            p_close = float(pred_df["close"].iloc[0])
            p_high = float(pred_df["high"].iloc[0])
            p_low = float(pred_df["low"].iloc[0])
            move_pct = ((p_close - last_close) / last_close) * 100.0 if last_close else 0.0
            direction = (
                "BULLISH" if move_pct > 0.05 else ("BEARISH" if move_pct < -0.05 else "NEUTRAL")
            )
            return {
                "status": "success",
                "engine": "kronos_transformer",
                "symbol": symbol.upper(),
                "exchange": exchange.upper(),
                "interval": interval,
                "last_close": round(last_close, 2),
                "predicted_close": round(p_close, 2),
                "predicted_high": round(p_high, 2),
                "predicted_low": round(p_low, 2),
                "expected_move_pct": round(move_pct, 3),
                "direction": direction,
                "confidence": min(0.95, round(0.55 + min(abs(move_pct) * 0.15, 0.35), 2)),
                "candles_used": len(ctx),
            }
        except Exception as exc:
            logger.warning(f"Kronos transformer inference failed for {symbol}: {exc}")

    # Deterministic statistical fallback using EMA slope + ATR volatility cone
    closes = df["close"].astype(float)
    highs = df["high"].astype(float)
    lows = df["low"].astype(float)
    ema_fast = closes.ewm(span=8, adjust=False).mean()
    ema_slow = closes.ewm(span=21, adjust=False).mean()

    tr = pd.concat(
        [
            highs - lows,
            (highs - closes.shift(1)).abs(),
            (lows - closes.shift(1)).abs(),
        ],
        axis=1,
    ).max(axis=1)
    atr_val = float(tr.tail(14).mean())

    momentum = float((ema_fast.iloc[-1] - ema_slow.iloc[-1]) / max(last_close, 1e-6))
    drift = float(np.clip(momentum * 0.35, -0.015, 0.015))
    pred_close = last_close * (1.0 + drift)
    pred_high = max(pred_close, last_close) + 0.65 * atr_val
    pred_low = min(pred_close, last_close) - 0.65 * atr_val
    move_pct = ((pred_close - last_close) / last_close) * 100.0 if last_close else 0.0
    direction = (
        "BULLISH" if move_pct > 0.05 else ("BEARISH" if move_pct < -0.05 else "NEUTRAL")
    )
    confidence = min(0.85, round(0.50 + min(abs(momentum) * 12.0, 0.30), 2))

    return {
        "status": "success",
        "engine": "kronos_statistical_fallback",
        "symbol": symbol.upper(),
        "exchange": exchange.upper(),
        "interval": interval,
        "last_close": round(last_close, 2),
        "predicted_close": round(pred_close, 2),
        "predicted_high": round(pred_high, 2),
        "predicted_low": round(pred_low, 2),
        "atr_14": round(atr_val, 2),
        "expected_move_pct": round(move_pct, 3),
        "direction": direction,
        "confidence": confidence,
        "candles_used": len(df),
    }
