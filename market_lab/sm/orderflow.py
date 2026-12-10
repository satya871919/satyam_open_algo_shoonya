"""Order-Flow, Volume-at-Price (POC), CVD, and Order-Block Zone engine.

Computes the 5-stage Order-Flow Funnel across the 218 F&O universe:
  1. LTP > VWAP (or < VWAP for bearish)
  2. LTP > POC  (Point of Control from Volume-at-Price profile)
  3. Buy% > 50  (Aggressive buying share across intraday bars)
  4. CVD > 0    (Cumulative Volume Delta)
  5. Book Imb > 0 (Order-book / short-window delta imbalance)

Also classifies each stock's nearest Order Block into IN_ZONE, RETESTED_HELD,
or UNTESTED, and provides a demo fixture when live feeds are still warming up.
"""

from __future__ import annotations

import math
from typing import Any


def _finite(val: Any, default: float = 0.0) -> float:
    """Return float(val) if finite, otherwise default."""
    try:
        num = float(val)
        return num if math.isfinite(num) else default
    except (TypeError, ValueError):
        return default


def _bar_buy_sell(o: float, h: float, low: float, c: float, vol: float) -> tuple[float, float]:
    """Split a bar's volume into aggressive buy and sell portions."""
    span = h - low
    if span > 1e-6:
        buy_ratio = (c - low) / span
    elif c > o:
        buy_ratio = 0.7
    elif c < o:
        buy_ratio = 0.3
    else:
        buy_ratio = 0.5
    buy_ratio = max(0.05, min(0.95, buy_ratio))
    return vol * buy_ratio, vol * (1.0 - buy_ratio)


def compute_volume_profile(bars: list[list[float]], value_cr: float | None = None, bins: int = 12) -> dict[str, Any]:
    """Compute Volume-at-Price bins, POC, VAH/VAL, VWAP, Buy%, CVD, and Book Imbalance."""
    clean_bars: list[tuple[float, float, float, float]] = []
    for b in bars or []:
        if len(b) < 4:
            continue
        o, h, low, c = _finite(b[0], math.nan), _finite(b[1], math.nan), _finite(b[2], math.nan), _finite(b[3], math.nan)
        if math.isfinite(o) and math.isfinite(h) and math.isfinite(low) and math.isfinite(c) and h >= low:
            clean_bars.append((o, h, low, c))

    if not clean_bars:
        return {
            "vwap": None,
            "poc": None,
            "vah": None,
            "val": None,
            "buy_pct": 50.0,
            "cvd": 0.0,
            "book_imb": 0.0,
            "profile": [],
        }

    lows = [b[2] for b in clean_bars]
    highs = [b[1] for b in clean_bars]
    lo = min(lows)
    hi = max(highs)
    if hi <= lo:
        hi = lo + max(0.05, lo * 0.001)

    step = (hi - lo) / bins
    buy_bins = [0.0] * bins
    sell_bins = [0.0] * bins

    total_pv = 0.0
    total_vol = 0.0
    total_buy = 0.0
    total_sell = 0.0
    recent_deltas: list[float] = []

    val_cr = _finite(value_cr, 10.0)
    base_vol = max(val_cr * 100.0 / max(len(clean_bars), 1), 1.0)

    for o, h, low, c in clean_bars:
        # Weight bar volume by price range expansion relative to tick
        bar_vol = base_vol * (1.0 + min(3.0, abs(c - o) / max(lo * 0.002, 0.05)))
        bv, sv = _bar_buy_sell(o, h, low, c, bar_vol)
        tp = (h + low + c) / 3.0

        total_pv += tp * bar_vol
        total_vol += bar_vol
        total_buy += bv
        total_sell += sv
        recent_deltas.append(bv - sv)

        b_start = max(0, min(bins - 1, int((low - lo) / step)))
        b_end = max(0, min(bins - 1, int((h - lo) / step)))
        count = max(1, b_end - b_start + 1)
        for idx in range(b_start, b_end + 1):
            buy_bins[idx] += bv / count
            sell_bins[idx] += sv / count

    totals = [buy_bins[i] + sell_bins[i] for i in range(bins)]
    poc_idx = max(range(bins), key=lambda i: totals[i])
    poc = round(lo + (poc_idx + 0.5) * step, 2)

    # 70% Value Area around POC
    target_va = sum(totals) * 0.70
    va_sum = totals[poc_idx]
    l_idx, r_idx = poc_idx, poc_idx
    while va_sum < target_va and (l_idx > 0 or r_idx < bins - 1):
        left_v = totals[l_idx - 1] if l_idx > 0 else -1.0
        right_v = totals[r_idx + 1] if r_idx < bins - 1 else -1.0
        if left_v >= right_v:
            l_idx -= 1
            va_sum += totals[l_idx]
        else:
            r_idx += 1
            va_sum += totals[r_idx]

    val = round(lo + l_idx * step, 2)
    vah = round(lo + (r_idx + 1) * step, 2)
    vwap = round(total_pv / max(total_vol, 1e-6), 2)
    buy_pct = round(total_buy / max(total_vol, 1e-6) * 100.0, 1)
    cvd = round(total_buy - total_sell, 1)

    tail_deltas = recent_deltas[-3:]
    tail_abs = sum(abs(x) for x in tail_deltas) or 1.0
    book_imb = round(sum(tail_deltas) / tail_abs, 2)

    max_bin = max(totals) or 1.0
    profile = [
        {
            "price": round(lo + (i + 0.5) * step, 2),
            "buy": round(buy_bins[i] / max_bin, 3),
            "sell": round(sell_bins[i] / max_bin, 3),
            "is_poc": i == poc_idx,
        }
        for i in range(bins)
    ]

    return {
        "vwap": vwap,
        "poc": poc,
        "vah": vah,
        "val": val,
        "buy_pct": buy_pct,
        "cvd": cvd,
        "book_imb": book_imb,
        "profile": profile,
    }


def classify_ob_zone(ltp: float, ob: dict[str, Any] | None, bars: list[list[float]]) -> str:
    """Classify Order Block status as IN_ZONE, RETESTED_HELD, UNTESTED, or NONE."""
    if not ob:
        return "NONE"
    top = float(ob.get("top") or 0)
    bot = float(ob.get("bot") or 0)
    direction = int(ob.get("dir") or 0)
    if top <= 0 or bot <= 0:
        return "NONE"
    if bot <= ltp <= top:
        return "IN_ZONE"

    # Check if recent bars touched the zone and held outside it
    recent = bars[-12:] if bars else []
    touched = any((float(b[2]) <= top and float(b[1]) >= bot) for b in recent[:-1])
    if touched:
        if (direction > 0 and ltp > top) or (direction < 0 and ltp < bot):
            return "RETESTED_HELD"
    return "UNTESTED"


def evaluate_stock(row: dict[str, Any]) -> dict[str, Any]:
    """Compute full Order-Flow metrics and 5-stage confluence score for one stock."""
    bars = row.get("bars") or []
    ltp = float(row.get("ltp") or 0)
    vp = compute_volume_profile(bars, row.get("value_cr"))

    vwap = vp["vwap"] or ltp
    poc = vp["poc"] or ltp
    buy_pct = vp["buy_pct"]
    cvd = vp["cvd"]
    book_imb = vp["book_imb"]

    bull_signals = {
        "vwap": ltp > vwap,
        "poc": ltp > poc,
        "buy": buy_pct > 50.0,
        "cvd": cvd > 0.0,
        "book": book_imb > 0.0,
    }
    bear_signals = {
        "vwap": ltp < vwap,
        "poc": ltp < poc,
        "buy": buy_pct < 50.0,
        "cvd": cvd < 0.0,
        "book": book_imb < 0.0,
    }
    bull_score = sum(1 for v in bull_signals.values() if v)
    bear_score = sum(1 for v in bear_signals.values() if v)

    ob = (row.get("read") or {}).get("ob")
    ob_status = classify_ob_zone(ltp, ob, bars)
    bias = "BULL" if bull_score >= bear_score else "BEAR"
    score = bull_score if bias == "BULL" else bear_score
    signals = bull_signals if bias == "BULL" else bear_signals

    return {
        "sym": row["sym"],
        "name": row.get("name", row["sym"]),
        "sector": row.get("sector", ""),
        "ltp": ltp,
        "pct": row.get("pct", 0.0),
        "from_open": row.get("from_open", 0.0),
        "value_cr": row.get("value_cr"),
        "bias": bias,
        "score": score,
        "bull_score": bull_score,
        "bear_score": bear_score,
        "signals": signals,
        "vwap": vp["vwap"],
        "poc": vp["poc"],
        "vah": vp["vah"],
        "val": vp["val"],
        "buy_pct": buy_pct,
        "cvd": cvd,
        "book_imb": book_imb,
        "ob": ob,
        "ob_status": ob_status,
        "struct": (row.get("read") or {}).get("struct"),
        "profile": vp["profile"],
    }


def _demo_rows() -> list[dict[str, Any]]:
    """Offline/startup demo fixture when live F&O feed has not populated yet."""
    samples = [
        ("DATAPATTNS", "Data Patterns", "Industrials", 4025.0, 4.85, 620.0, 1),
        ("IREDA", "Ireda", "Financials", 218.4, 3.40, 890.0, 1),
        ("UNIONBANK", "Union Bank", "Banks", 134.2, 2.75, 510.0, 1),
        ("RELIANCE", "Reliance Ind", "Energy", 1295.0, 1.45, 2450.0, 1),
        ("ICICIBANK", "ICICI Bank", "Banks", 1342.5, 1.15, 1980.0, 1),
        ("TATAMOTORS", "Tata Motors", "Auto", 812.0, -2.10, 1420.0, -1),
        ("INFY", "Infosys", "IT", 1890.0, -1.35, 1650.0, -1),
        ("TCS", "TCS", "IT", 4120.0, -0.95, 1340.0, -1),
    ]
    out = []
    for sym, name, sec, ltp, pct, val_cr, d in samples:
        bars = []
        base = ltp / (1.0 + pct / 100.0)
        for i in range(16):
            frac = (i + 1) / 16.0
            o = base + (ltp - base) * (i / 16.0)
            c = base + (ltp - base) * frac
            h = max(o, c) * 1.0025
            low = min(o, c) * 0.9975
            bars.append([round(o, 2), round(h, 2), round(low, 2), round(c, 2)])
        ob_bot = round(ltp * (0.994 if d > 0 else 1.002), 2)
        ob_top = round(ltp * (1.001 if d > 0 else 1.007), 2)
        out.append(
            {
                "sym": sym,
                "name": name,
                "sector": sec,
                "ltp": ltp,
                "pct": pct,
                "from_open": pct,
                "value_cr": val_cr,
                "bars": bars,
                "read": {
                    "ob": {"bot": ob_bot, "top": ob_top, "dir": d},
                    "struct": {"type": "BOS", "dir": d},
                },
            }
        )
    return out


def build_snapshot(stocks_dict: dict[str, dict[str, Any]], limit: int = 20) -> dict[str, Any]:
    """Build the full Order-Flow funnel summary and top-ranked tiles."""
    demo = False
    rows = list(stocks_dict.values())
    if not rows:
        rows = _demo_rows()
        demo = True

    evaluated = [evaluate_stock(r) for r in rows]

    # Funnel counts across all evaluated F&O stocks
    funnel = {
        "total": len(evaluated),
        "vwap_bull": sum(1 for e in evaluated if e["vwap"] and e["ltp"] > e["vwap"]),
        "poc_bull": sum(1 for e in evaluated if e["poc"] and e["ltp"] > e["poc"]),
        "buy_bull": sum(1 for e in evaluated if e["buy_pct"] > 50.0),
        "cvd_bull": sum(1 for e in evaluated if e["cvd"] > 0.0),
        "book_bull": sum(1 for e in evaluated if e["book_imb"] > 0.0),
        "buying": sum(1 for e in evaluated if e["bias"] == "BULL" and e["score"] >= 3),
        "selling": sum(1 for e in evaluated if e["bias"] == "BEAR" and e["score"] >= 3),
    }

    # Rank by confluence score, then OB zone priority, then |pct|
    zone_rank = {"IN_ZONE": 3, "RETESTED_HELD": 2, "UNTESTED": 1, "NONE": 0}
    ranked = sorted(
        evaluated,
        key=lambda e: (
            -e["score"],
            -zone_rank.get(e["ob_status"], 0),
            -abs(float(e.get("pct") or 0)),
        ),
    )

    return {
        "demo": demo,
        "funnel": funnel,
        "tiles": ranked[:limit],
        "all_count": len(evaluated),
    }
