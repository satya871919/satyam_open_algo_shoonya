"""MWS-Ultron Analysis Service.

Combines MWS-Ultron technical primitives (``external_engines/MWS-Ultron/friday/analysis.py``)
with Market Lab Smart Money Concepts (``market_lab/sm/smc.py``), India news headlines
(``market_lab/sx/news.py``), and cached research notes (``market_lab/data/research/``)
on top of the Fyers + Shoonya hybrid OHLCV data router.
"""

from __future__ import annotations

import json
import types
from pathlib import Path
from typing import Any

import pandas as pd

from services.hybrid_data_router import get_hybrid_history_df
from utils.logging import get_logger

logger = get_logger(__name__)

_ULTRON_ANALYSIS_PY = Path("external_engines/MWS-Ultron/friday/analysis.py").resolve()
_RESEARCH_DIR = Path("market_lab/data/research")


def _load_ultron_math() -> dict[str, Any]:
    """Load pure-math helpers (ema, rsi, swings, cluster) from MWS-Ultron."""
    if not _ULTRON_ANALYSIS_PY.is_file():
        return {}
    try:
        # Load without executing package-level macOS imports
        source = _ULTRON_ANALYSIS_PY.read_text(encoding="utf-8")
        cleaned = source.replace("from . import data", "data = _dummy_data")
        ns: dict[str, Any] = {
            "__name__": "ultron_analysis_math",
            "_dummy_data": types.SimpleNamespace(Bars=object),
        }
        exec(compile(cleaned, str(_ULTRON_ANALYSIS_PY), "exec"), ns)
        return {
            k: ns[k]
            for k in ("ema", "rsi", "cluster")
            if k in ns and callable(ns[k])
        }
    except Exception as exc:
        logger.debug(f"MWS-Ultron math helper load skipped: {exc}")
        return {}


def _load_research_context(symbol: str) -> list[str]:
    """Read any cached research snippets matching ``symbol`` in market_lab/data/research."""
    if not _RESEARCH_DIR.is_dir():
        return []
    sym_upper = symbol.upper()
    hits: list[str] = []
    for p in sorted(_RESEARCH_DIR.glob("*"))[:50]:
        if sym_upper in p.name.upper() and p.is_file():
            try:
                text = p.read_text(encoding="utf-8", errors="ignore")[:400]
                if p.suffix.lower() == ".json":
                    data = json.loads(text)
                    hits.append(str(data)[:250])
                else:
                    hits.append(text.strip())
            except Exception:
                continue
    return hits[:3]


def analyze_symbol(
    symbol: str,
    exchange: str = "NSE",
    interval: str = "15m",
    lookback_days: int = 30,
    include_news: bool = True,
) -> dict[str, Any]:
    """Run MWS-Ultron + SMC + News confluence analysis for ``symbol``."""
    df = get_hybrid_history_df(
        symbol=symbol,
        exchange=exchange,
        interval=interval,
        lookback_days=lookback_days,
    )
    if df is None or len(df) < 25:
        return {
            "status": "error",
            "symbol": symbol.upper(),
            "exchange": exchange.upper(),
            "interval": interval,
            "message": "Insufficient OHLCV history from Fyers/Shoonya hybrid router.",
        }

    closes = df["close"].astype(float).tolist()
    highs = df["high"].astype(float).tolist()
    lows = df["low"].astype(float).tolist()
    price = closes[-1]

    ultron = _load_ultron_math()
    ema_fn = ultron.get("ema")
    rsi_fn = ultron.get("rsi")

    if ema_fn:
        e20 = ema_fn(closes, 20)
        e50 = ema_fn(closes, 50)
        ema20 = e20[-1]
        ema50 = e50[-1]
        slope = (e20[-1] - e20[-6]) / e20[-6] * 100 if len(e20) > 6 and e20[-6] else 0.0
    else:
        s_closes = df["close"].astype(float)
        e20_s = s_closes.ewm(span=20, adjust=False).mean()
        e50_s = s_closes.ewm(span=50, adjust=False).mean()
        ema20 = float(e20_s.iloc[-1])
        ema50 = float(e50_s.iloc[-1])
        slope = float((e20_s.iloc[-1] - e20_s.iloc[-6]) / e20_s.iloc[-6] * 100) if len(e20_s) > 6 else 0.0

    if rsi_fn:
        rsi_val = rsi_fn(closes[-200:])
    else:
        s_c = pd.Series(closes[-200:], dtype="float64")
        delta = s_c.diff()
        gain = delta.clip(lower=0.0).ewm(alpha=1 / 14, adjust=False).mean()
        loss = (-delta.clip(upper=0.0)).ewm(alpha=1 / 14, adjust=False).mean()
        rs = gain / loss.replace(0.0, float("nan"))
        rsi_series = 100.0 - (100.0 / (1.0 + rs))
        last_rsi = rsi_series.iloc[-1]
        rsi_val = float(last_rsi) if pd.notna(last_rsi) else 100.0

    score = 0
    score += 1 if price > ema20 else -1
    score += 1 if price > ema50 else -1
    score += 1 if ema20 > ema50 else -1
    score += 1 if slope > 0.3 else (-1 if slope < -0.3 else 0)
    if rsi_val is not None:
        if 52 <= rsi_val <= 70:
            score += 1
        elif 30 <= rsi_val <= 48:
            score -= 1

    # SMC Fair Value Gaps & Order Blocks
    untouched_bull_fvg = 0
    untouched_bear_fvg = 0
    smc_fvgs: list[dict[str, Any]] = []
    smc_obs: list[dict[str, Any]] = []
    try:
        from market_lab.sm import structure as sm_structure
        from market_lab.sm.smc import fvgs, order_blocks

        fvg_list = fvgs(df, lookback=min(len(df), 300))
        unfilled_fvgs = [g for g in fvg_list if not g["filled"]]
        untouched_bull_fvg = sum(1 for g in unfilled_fvgs if g["dir"] > 0)
        untouched_bear_fvg = sum(1 for g in unfilled_fvgs if g["dir"] < 0)
        if untouched_bull_fvg > untouched_bear_fvg:
            score = min(5, score + 1)
        elif untouched_bear_fvg > untouched_bull_fvg:
            score = max(-5, score - 1)

        t_end = int(df.index[-1].timestamp())
        for g in unfilled_fvgs[-6:]:
            smc_fvgs.append(
                {
                    "dir": "bull" if g["dir"] > 0 else "bear",
                    "lo": round(float(g["lo"]), 2),
                    "hi": round(float(g["hi"]), 2),
                    "t_start": int(g["time"].timestamp()),
                    "t_end": t_end,
                }
            )

        if len(df) >= 30:
            ev = sm_structure.analyse(df, 2)["events"]
            ob_list = [ob for ob in order_blocks(df, ev, lookback=min(len(df), 300)) if not ob.get("broken")]
            for ob in ob_list[-4:]:
                smc_obs.append(
                    {
                        "dir": "bull" if ob["dir"] > 0 else "bear",
                        "lo": round(float(ob["lo"]), 2),
                        "hi": round(float(ob["hi"]), 2),
                        "t_start": int(ob["time"].timestamp()),
                        "t_end": t_end,
                    }
                )
    except Exception as exc:
        logger.debug(f"SMC FVG/OB enrichment skipped for {symbol}: {exc}")

    trend = "BULLISH" if score >= 2 else ("BEARISH" if score <= -2 else "SIDEWAYS")

    # News headlines (best-effort, non-blocking)
    headlines: list[dict[str, str]] = []
    if include_news:
        try:
            from market_lab.sx.news import search, tag

            raw_news = search(symbol, days=14, limit=5) or []
            for item in raw_news[:5]:
                title = item.get("title", "") if isinstance(item, dict) else str(item)
                if title:
                    headlines.append({"title": title, "tag": tag(title)})
        except Exception as exc:
            logger.debug(f"News lookup skipped for {symbol}: {exc}")

    research_notes = _load_research_context(symbol)

    return {
        "status": "success",
        "engine": "mws_ultron_smc",
        "symbol": symbol.upper(),
        "exchange": exchange.upper(),
        "interval": interval,
        "price": round(price, 2),
        "trend": trend,
        "score": int(score),
        "ema20": round(ema20, 2),
        "ema50": round(ema50, 2),
        "rsi_14": round(rsi_val, 2) if rsi_val is not None else None,
        "swing_high": round(max(highs[-20:]), 2),
        "swing_low": round(min(lows[-20:]), 2),
        "smc_untouched_fvgs": {
            "bullish": untouched_bull_fvg,
            "bearish": untouched_bear_fvg,
        },
        "smc_fvgs": smc_fvgs,
        "smc_obs": smc_obs,
        "news": headlines,
        "research_notes": research_notes,
        "candles_used": len(df),
    }
