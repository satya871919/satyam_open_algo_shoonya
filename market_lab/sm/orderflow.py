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
    top = float(ob.get("top") or ob.get("hi") or 0)
    bot = float(ob.get("bot") or ob.get("lo") or 0)
    raw_dir = ob.get("dir", 0)
    direction = 1 if raw_dir in (1, "bull", "BULL") else (-1 if raw_dir in (-1, "bear", "BEAR") else int(_finite(raw_dir, 0)))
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


def _normalize_ob(ob: dict[str, Any] | None) -> dict[str, Any] | None:
    """Normalize Order Block dictionary to always expose bot, top, dir."""
    if not ob:
        return None
    top = float(ob.get("top") or ob.get("hi") or 0)
    bot = float(ob.get("bot") or ob.get("lo") or 0)
    if top <= 0 or bot <= 0:
        return None
    raw_dir = ob.get("dir", 0)
    direction = 1 if raw_dir in (1, "bull", "BULL") else (-1 if raw_dir in (-1, "bear", "BEAR") else int(_finite(raw_dir, 0)))
    return {
        "bot": round(min(bot, top), 2),
        "top": round(max(bot, top), 2),
        "dir": direction,
        "dist_pct": ob.get("dist_pct"),
    }


def _compute_impulse(bars: list[list[float]]) -> float:
    """Estimate the impulse multiple (max recent candle range vs median range)."""
    ranges = []
    for b in bars or []:
        if len(b) >= 4:
            r = abs(_finite(b[1]) - _finite(b[2]))
            if r > 0:
                ranges.append(r)
    if len(ranges) < 2:
        return 1.5
    avg_r = sum(ranges) / len(ranges)
    if avg_r <= 1e-6:
        return 1.5
    return round(min(6.0, max(1.0, max(ranges[-6:]) / avg_r)), 1)


def evaluate_stock(row: dict[str, Any]) -> dict[str, Any]:
    """Compute full Order-Flow metrics and 5-stage confluence score for one stock."""
    bars = row.get("bars") or []
    ltp = float(row.get("ltp") or 0)
    pct = float(row.get("pct") or 0.0)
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

    raw_ob = (row.get("read") or {}).get("ob")
    ob = _normalize_ob(raw_ob)
    ob_status = classify_ob_zone(ltp, ob, bars)
    bias = "BULL" if bull_score >= bear_score else "BEAR"
    score = bull_score if bias == "BULL" else bear_score
    signals = bull_signals if bias == "BULL" else bear_signals

    # Distance metrics for detail popover
    vwap_dist_pct = round(((ltp - vwap) / vwap * 100.0) if vwap else 0.0, 2)
    poc_dist_pct = round(((ltp - poc) / poc * 100.0) if poc else 0.0, 2)
    book_imb_pct = round(book_imb * 100.0, 2)

    # Estimated net rupee crore flow from turnover and buy/sell share
    val_cr = _finite(row.get("value_cr"), 50.0)
    flow_ratio = max(-0.85, min(0.85, (buy_pct - 50.0) / 50.0))
    net_flow_cr = round(val_cr * flow_ratio, 1)

    # 0-100 Setup Score (flow + OB)
    zone_pts = {"IN_ZONE": 16, "RETESTED_HELD": 13, "UNTESTED": 9, "NONE": 0}.get(ob_status, 0)
    struct = (row.get("read") or {}).get("struct")
    struct_pts = 8 if struct else 0
    mom_pts = min(10, int(round(abs(pct) * 1.8)))
    setup_score = max(12, min(99, score * 13 + zone_pts + struct_pts + mom_pts))

    # Support / Zone / Resistance levels
    bar_lows = [_finite(b[2]) for b in bars if len(b) >= 4]
    bar_highs = [_finite(b[1]) for b in bars if len(b) >= 4]
    liq = (row.get("read") or {}).get("liq") or {}
    support = liq.get("pdl") or (round(min(bar_lows), 1) if bar_lows else round(ltp * 0.99, 1))
    resistance = liq.get("pdh") or (round(max(bar_highs), 1) if bar_highs else round(ltp * 1.01, 1))
    if bias == "BULL" and ltp >= float(resistance):
        resistance_label = "none above"
        support_label = f"{round(float(support), 1)}"
    elif bias == "BEAR" and ltp <= float(support):
        support_label = "none below"
        resistance_label = f"{round(float(resistance), 1)}"
    else:
        support_label = f"{round(float(support), 1)}"
        resistance_label = f"{round(float(resistance), 1)}"

    ob_dist_pct = None
    if ob:
        if ob["bot"] <= ltp <= ob["top"]:
            ob_dist_pct = 0.0
        else:
            edge = ob["top"] if ltp > ob["top"] else ob["bot"]
            ob_dist_pct = round(abs((ltp - edge) / ltp) * 100.0, 2) if ltp else 0.0

    spark = [round(_finite(b[3]), 2) for b in bars[-24:] if len(b) >= 4]

    return {
        "sym": row["sym"],
        "name": row.get("name", row["sym"]),
        "sector": row.get("sector", ""),
        "ltp": ltp,
        "pct": pct,
        "from_open": row.get("from_open", 0.0),
        "value_cr": row.get("value_cr"),
        "net_flow_cr": net_flow_cr,
        "bias": bias,
        "score": score,
        "setup_score": setup_score,
        "bull_score": bull_score,
        "bear_score": bear_score,
        "signals": signals,
        "vwap": vp["vwap"],
        "vwap_dist_pct": vwap_dist_pct,
        "poc": vp["poc"],
        "poc_dist_pct": poc_dist_pct,
        "vah": vp["vah"],
        "val": vp["val"],
        "buy_pct": buy_pct,
        "cvd": cvd,
        "book_imb": book_imb,
        "book_imb_pct": book_imb_pct,
        "ob": ob,
        "ob_status": ob_status,
        "ob_dist_pct": ob_dist_pct,
        "ob_impulse": _compute_impulse(bars),
        "support_label": support_label,
        "resistance_label": resistance_label,
        "struct": struct,
        "spark": spark,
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


def _sort_key(sort_by: str):
    if sort_by == "flow":
        return lambda e: (-abs(float(e.get("net_flow_cr") or 0)), -e["setup_score"])
    if sort_by == "pct":
        return lambda e: (-abs(float(e.get("pct") or 0)), -e["setup_score"])
    if sort_by == "confluence":
        return lambda e: (-e["score"], -e["setup_score"], -abs(float(e.get("pct") or 0)))
    # Default: "setup" -> Setup score (flow + OB)
    return lambda e: (-e["setup_score"], -e["score"], -abs(float(e.get("pct") or 0)))


def build_snapshot(
    stocks_dict: dict[str, dict[str, Any]],
    limit: int = 20,
    sector: str | None = None,
    sort_by: str = "setup",
) -> dict[str, Any]:
    """Build the full Order-Flow funnel summary, top-ranked tiles, screener, and money rotation."""
    demo = False
    rows = list(stocks_dict.values())
    if not rows:
        rows = _demo_rows()
        demo = True

    evaluated = [evaluate_stock(r) for r in rows]

    # Sector list across full universe
    sec_counts: dict[str, int] = {}
    sec_flows: dict[str, dict[str, Any]] = {}
    for e in evaluated:
        sec_name = (e.get("sector") or "Other").strip() or "Other"
        sec_counts[sec_name] = sec_counts.get(sec_name, 0) + 1
        bucket = sec_flows.setdefault(sec_name, {"sector": sec_name, "net_cr": 0.0, "count": 0, "pct_sum": 0.0})
        bucket["net_cr"] += float(e.get("net_flow_cr") or 0.0)
        bucket["pct_sum"] += float(e.get("pct") or 0.0)
        bucket["count"] += 1

    sectors_list = [
        {"name": k, "count": v}
        for k, v in sorted(sec_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]

    # Sector rotation (Leaving vs Arriving)
    sec_summary = []
    for s in sec_flows.values():
        cnt = max(1, s["count"])
        sec_summary.append(
            {
                "sector": s["sector"],
                "net_cr": round(s["net_cr"], 1),
                "avg_pct": round(s["pct_sum"] / cnt, 2),
                "count": s["count"],
            }
        )
    leaving = sorted([s for s in sec_summary if s["net_cr"] < 0], key=lambda s: s["net_cr"])[:6]
    arriving = sorted([s for s in sec_summary if s["net_cr"] > 0], key=lambda s: -s["net_cr"])[:6]
    net_total_cr = round(sum(s["net_cr"] for s in sec_summary), 1)

    # Stock Inflow / Outflow (Rs Cr) across universe
    inflow_stocks = sorted(
        [e for e in evaluated if (e.get("net_flow_cr") or 0) > 0],
        key=lambda e: -float(e["net_flow_cr"]),
    )
    outflow_stocks = sorted(
        [e for e in evaluated if (e.get("net_flow_cr") or 0) < 0],
        key=lambda e: float(e["net_flow_cr"]),
    )
    inflow_outflow = {
        "total_inflow_cr": round(sum(float(e["net_flow_cr"]) for e in inflow_stocks), 1),
        "total_outflow_cr": round(abs(sum(float(e["net_flow_cr"]) for e in outflow_stocks)), 1),
        "inflow": [
            {"sym": e["sym"], "sector": e["sector"], "net_cr": e["net_flow_cr"], "pct": e["pct"], "ltp": e["ltp"]}
            for e in inflow_stocks[:8]
        ],
        "outflow": [
            {"sym": e["sym"], "sector": e["sector"], "net_cr": e["net_flow_cr"], "pct": e["pct"], "ltp": e["ltp"]}
            for e in outflow_stocks[:8]
        ],
    }

    # Optional sector filter for screener & tiles
    filtered = evaluated
    if sector and sector.upper() != "ALL":
        sec_low = sector.strip().lower()
        filtered = [e for e in evaluated if (e.get("sector") or "").strip().lower() == sec_low]

    # Funnel counts across filtered universe
    funnel = {
        "total": len(filtered),
        "vwap_bull": sum(1 for e in filtered if e["vwap"] and e["ltp"] > e["vwap"]),
        "poc_bull": sum(1 for e in filtered if e["poc"] and e["ltp"] > e["poc"]),
        "buy_bull": sum(1 for e in filtered if e["buy_pct"] > 50.0),
        "cvd_bull": sum(1 for e in filtered if e["cvd"] > 0.0),
        "book_bull": sum(1 for e in filtered if e["book_imb"] > 0.0),
        "buying": sum(1 for e in filtered if e["bias"] == "BULL" and e["score"] >= 3),
        "selling": sum(1 for e in filtered if e["bias"] == "BEAR" and e["score"] >= 3),
    }

    # Top 3 Bullish + Top 3 Bearish for Setup Screener
    key_fn = _sort_key(sort_by)
    bull_pool = sorted([e for e in filtered if e["bias"] == "BULL"], key=key_fn)
    bear_pool = sorted([e for e in filtered if e["bias"] == "BEAR"], key=key_fn)
    screener = {
        "bull_count": len(bull_pool),
        "bear_count": len(bear_pool),
        "bullish": bull_pool[:3],
        "bearish": bear_pool[:3],
    }

    # Rank by confluence score, then OB zone priority, then |pct| for Terminal Grid
    zone_rank = {"IN_ZONE": 3, "RETESTED_HELD": 2, "UNTESTED": 1, "NONE": 0}
    ranked = sorted(
        filtered,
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
        "filtered_count": len(filtered),
        "sectors": sectors_list,
        "screener": screener,
        "sector_rotation": {
            "net_total_cr": net_total_cr,
            "leaving": leaving,
            "arriving": arriving,
            "all_sectors": sorted(sec_summary, key=lambda s: -abs(s["net_cr"]))[:12],
        },
        "inflow_outflow": inflow_outflow,
    }
