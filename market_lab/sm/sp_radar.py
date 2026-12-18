"""SP BOT Radar for Market Lab Smart Money (Top 20 BUY/SELL, Entering Top 20, Pre-Signals)."""

from __future__ import annotations

import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import pandas as pd

logger = logging.getLogger(__name__)

_RADAR_LOCK = threading.Lock()
_RADAR_CACHE: dict[tuple[str, float, float, float, int], tuple[float, dict[str, Any]]] = {}
_WARMING_KEYS: set[tuple[str, str]] = set()
_WARM_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="ml_sp_warm")
_CACHE_TTL_SEC = 10.0
_PRE_SIGNAL_GAP_PCT = 0.60


def _warm_symbol(sym: str, tf: str) -> None:
    """Fetch history in background into sp_screener_service cache without blocking API."""
    from services.sp_screener_service import _get_cached_bars, _schedule_hist_save

    key = (sym, tf)
    try:
        _get_cached_bars(sym, "NSE", tf, force=False)
        _schedule_hist_save()
    except Exception as exc:
        logger.debug("SP radar warm failed for %s (%s): %s", sym, tf, exc)
    finally:
        with _RADAR_LOCK:
            _WARMING_KEYS.discard(key)


def _get_fast_df(sym: str, tf: str, live_ltp: float | None) -> tuple[pd.DataFrame | None, bool]:
    """Return DataFrame from in-memory caches instantly; queue background fetch if cold."""
    from market_lab.sm import feed as SM_FEED
    from services.sp_screener_service import (
        _HIST_CACHE,
        _HIST_LOCK,
        _apply_live_tick_to_bars,
        _get_cached_bars,
        _load_hist_cache_once,
    )

    # 1. Check Market Lab chart cache first
    cached_chart = SM_FEED._CHART_CACHE.get((sym, tf))
    if cached_chart and (cached_chart[1] or {}).get("candles"):
        candles = cached_chart[1]["candles"]
        if len(candles) >= 10:
            df = pd.DataFrame(candles)
            if "timestamp" not in df.columns and "time" in df.columns:
                df["timestamp"] = df["time"]
            if live_ltp and live_ltp > 0 and len(df) > 0:
                ltp_f = float(live_ltp)
                df.loc[df.index[-1], "close"] = ltp_f
                df.loc[df.index[-1], "high"] = max(float(df["high"].iloc[-1]), ltp_f)
                df.loc[df.index[-1], "low"] = min(float(df["low"].iloc[-1]), ltp_f)
            return df, False

    # 2. Check SP Screener history cache (instant, non-blocking)
    _load_hist_cache_once()
    hist_key = f"NSE:{sym}:{tf}"
    has_cached = False
    with _HIST_LOCK:
        entry = _HIST_CACHE.get(hist_key)
        if entry and entry.get("v") == 2 and len(entry.get("bars") or []) >= 5:
            has_cached = True

    if has_cached:
        bars, _ = _get_cached_bars(sym, "NSE", tf, force=False)
        if bars and len(bars) >= 10:
            df = _apply_live_tick_to_bars(sym, "NSE", tf, bars, live_ltp)
            return df, False

    # 2b. Instant fallback for 15m/60m: resample cached 5m bars while native TF warms in background
    if tf in {"15m", "60m"}:
        bars_5m = None
        with _HIST_LOCK:
            e5 = _HIST_CACHE.get(f"NSE:{sym}:5m")
            if e5 and e5.get("v") == 2 and len(e5.get("bars") or []) >= 30:
                bars_5m = [list(b) for b in e5["bars"]]
        if bars_5m and len(bars_5m[0]) >= 5:
            bucket_sec = 900 if tf == "15m" else 3600
            grouped: dict[int, list[float]] = {}
            for b in bars_5m:
                bk = int(b[4]) // bucket_sec
                if bk not in grouped:
                    grouped[bk] = [float(b[0]), float(b[1]), float(b[2]), float(b[3]), float(bk * bucket_sec)]
                else:
                    g = grouped[bk]
                    g[1] = max(g[1], float(b[1]))
                    g[2] = min(g[2], float(b[2]))
                    g[3] = float(b[3])
            res_bars = [grouped[k] for k in sorted(grouped.keys())]
            if len(res_bars) >= 10:
                wkey = (sym, tf)
                with _RADAR_LOCK:
                    if wkey not in _WARMING_KEYS:
                        _WARMING_KEYS.add(wkey)
                        _WARM_POOL.submit(_warm_symbol, sym, tf)
                df = _apply_live_tick_to_bars(sym, "NSE", tf, res_bars, live_ltp)
                return df, True

    # 3. Cold miss: queue background warm-up instead of blocking UI
    wkey = (sym, tf)
    with _RADAR_LOCK:
        if wkey not in _WARMING_KEYS:
            _WARMING_KEYS.add(wkey)
            _WARM_POOL.submit(_warm_symbol, sym, tf)
    return None, True


def _eval_symbol(
    stock: dict[str, Any],
    tf: str,
    atr_mult: float,
    atr_period: float,
    target_mult: float,
) -> tuple[dict[str, Any] | None, bool]:
    """Evaluate SP BOT on cached bars + live LTP. Returns (item, is_warming)."""
    from services.sp_screener_service import evaluate_sp_bot

    sym = str(stock.get("sym") or "").upper()
    if not sym:
        return None, False

    live_ltp = stock.get("ltp")
    df, warming = _get_fast_df(sym, tf, float(live_ltp) if live_ltp else None)
    if df is None or len(df) < 10:
        return None, warming

    try:
        res = evaluate_sp_bot(
            df,
            symbol=sym,
            exchange="NSE",
            tf=tf,
            atr_mult=atr_mult,
            atr_period=atr_period,
            target_mult=target_mult,
        )
        if not res:
            return None, warming

        rank = int(stock.get("rank") or 999)
        side = str(stock.get("side") or "")
        gap_pct = float(res.get("gap_pct") or 999.0)
        is_fresh = bool(res.get("fresh"))
        is_ready = bool(res.get("ready")) or (gap_pct <= _PRE_SIGNAL_GAP_PCT)

        status = str(res.get("status") or "")
        if not is_fresh and is_ready and "READY" not in status:
            status = "READY -> SELL" if res.get("trend") == "BUY" else "READY -> BUY"

        return {
            "sym": sym,
            "rank": rank,
            "side": side,
            "in_top20": rank <= 20,
            "sector": stock.get("sector") or "",
            "pct": round(float(stock.get("pct") or 0.0), 2),
            "score": stock.get("score"),
            "disp": stock.get("disp"),
            "ltp": res.get("ltp"),
            "trend": res.get("trend"),
            "status": status,
            "fresh": res.get("fresh"),
            "ready": is_ready,
            "gap_pct": round(gap_pct, 2),
            "next_flip_label": res.get("next_flip_label"),
            "next_flip_price": res.get("next_flip_price"),
            "entry_time": res.get("entry_time") or "-",
            "target": res.get("target"),
            "pnl_pct": res.get("pnl_pct"),
            "setup_score": res.get("setup_score"),
        }, warming
    except Exception as exc:
        logger.debug("SP radar eval failed for %s (%s): %s", sym, tf, exc)
        return None, warming


def scan_sp_radar(
    tf: str = "15m",
    atr_mult: float = 1.65,
    atr_period: float = 10.0,
    target_mult: float = 1.9,
    top_n: int = 40,
    force: bool = False,
) -> dict[str, Any]:
    """Scan Top N Bullish and Top N Bearish Market Lab stocks with SP BOT (non-blocking)."""
    from market_lab.sm import feed as SM_FEED

    tf = tf if tf in {"1m", "3m", "5m", "15m", "60m", "1d"} else "15m"
    top_n = max(20, min(60, int(top_n)))
    cache_key = (tf, round(atr_mult, 3), round(atr_period, 2), round(target_mult, 2), top_n)
    now = time.time()

    if not force:
        with _RADAR_LOCK:
            cached = _RADAR_CACHE.get(cache_key)
            if cached and (now - cached[0]) < _CACHE_TTL_SEC:
                return cached[1]

    snap = SM_FEED.snapshot(paths=False)
    stocks = snap.get("stocks") or []

    bulls = sorted(
        [s for s in stocks if s.get("side") == "bull"],
        key=lambda r: int(r.get("rank") or 999),
    )[:top_n]
    bears = sorted(
        [s for s in stocks if s.get("side") == "bear"],
        key=lambda r: int(r.get("rank") or 999),
    )[:top_n]

    targets: list[dict[str, Any]] = []
    seen: set[str] = set()
    for s in bulls + bears:
        sym = str(s.get("sym") or "").upper()
        if sym and sym not in seen:
            seen.add(sym)
            targets.append(s)

    items: list[dict[str, Any]] = []
    warming_count = 0
    for st in targets:
        res, warming = _eval_symbol(st, tf, atr_mult, atr_period, target_mult)
        if warming:
            warming_count += 1
        if res is not None:
            items.append(res)

    by_sym = {it["sym"]: it for it in items}

    top20_buy = sorted(
        [
            it for it in items
            if it["in_top20"] and it["side"] == "bull" and (it["trend"] == "BUY" or it["fresh"] == "BUY" or it["status"] == "READY -> BUY")
        ],
        key=lambda x: (0 if x["fresh"] == "BUY" else (1 if x["status"] == "READY -> BUY" else 2), x["rank"]),
    )

    top20_sell = sorted(
        [
            it for it in items
            if it["in_top20"] and it["side"] == "bear" and (it["trend"] == "SELL" or it["fresh"] == "SELL" or it["status"] == "READY -> SELL")
        ],
        key=lambda x: (0 if x["fresh"] == "SELL" else (1 if x["status"] == "READY -> SELL" else 2), x["rank"]),
    )

    entering_top20 = sorted(
        [it for it in items if 21 <= it["rank"] <= top_n],
        key=lambda x: (x["rank"], 0 if (x["fresh"] or x["ready"]) else 1, x["gap_pct"]),
    )

    pre_signals = sorted(
        [it for it in items if it["fresh"] or it["ready"]],
        key=lambda x: (0 if x["fresh"] else 1, x["gap_pct"], x["rank"]),
    )

    payload = {
        "tf": tf,
        "scanned": len(items),
        "total_targets": len(targets),
        "warming": warming_count,
        "updated_at": int(time.time()),
        "top20_buy": top20_buy,
        "top20_sell": top20_sell,
        "entering_top20": entering_top20,
        "pre_signals": pre_signals,
        "by_sym": by_sym,
    }

    with _RADAR_LOCK:
        _RADAR_CACHE[cache_key] = (time.time(), payload)

    return payload
