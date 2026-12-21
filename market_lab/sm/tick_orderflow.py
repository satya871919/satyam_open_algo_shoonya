"""Real-time Bid/Ask Tick & Footprint Order-Flow Engine.

Captures live Shoonya MODE_DEPTH / MODE_QUOTE ticks, classifies each trade
execution into aggressive Buy vs Sell using the Quote Rule (LTP >= sp1 /
LTP <= bp1) with Tick Rule fallback, and aggregates ticks into any requested
timeframe (1m, 3m, 5m, 15m, etc.) with:
  - Volume-at-Price (HVN Profile, POC, VAH, VAL, VWAP)
  - Heavy Absorption detection (high opposing delta + rejection + DOM wall)
  - Stacked Diagonal Imbalance zones
  - Live 5-level DOM snapshot & Book Imbalance (tbq vs tsq)
"""

from __future__ import annotations

import math
import threading
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any

MAX_TICKS_PER_SYMBOL = 50_000


@dataclass(slots=True)
class ClassifiedTick:
    """Single classified market execution tick."""

    ts_ms: int
    price: float
    qty: int
    side: str  # "buy" | "sell"
    bp1: float
    sp1: float
    bq1: int
    sq1: int
    tbq: int
    tsq: int


class TickOrderFlowStore:
    """Thread-safe store of classified Bid/Ask ticks and live DOM snapshots."""

    def __init__(self, max_ticks: int = MAX_TICKS_PER_SYMBOL) -> None:
        self._max_ticks = max_ticks
        self._lock = threading.Lock()
        self._ticks: dict[str, deque[ClassifiedTick]] = {}
        self._last_state: dict[str, dict[str, Any]] = {}
        self._dom: dict[str, dict[str, Any]] = {}

    @staticmethod
    def _key(symbol: str, exchange: str | None = None) -> str:
        sym = (symbol or "").strip().upper()
        exch = (exchange or "").strip().upper()
        return f"{exch}:{sym}" if exch else sym

    def _find_key_unlocked(self, symbol: str, exchange: str | None = None) -> str | None:
        exact = self._key(symbol, exchange)
        if exact in self._ticks or exact in self._dom:
            return exact
        sym = (symbol or "").strip().upper()
        for k in self._ticks:
            if k == sym or k.endswith(f":{sym}"):
                return k
        for k in self._dom:
            if k == sym or k.endswith(f":{sym}"):
                return k
        return None

    def record_tick(self, symbol: str, exchange: str, data: dict[str, Any]) -> ClassifiedTick | None:
        """Classify and store a normalized Shoonya quote/depth packet."""
        if not symbol or not isinstance(data, dict):
            return None

        ltp = float(data.get("ltp") or 0.0)
        if not math.isfinite(ltp) or ltp <= 0.0:
            return None

        ts_ms = int(data.get("timestamp") or time.time() * 1000)
        cum_vol = int(data.get("volume") or 0)
        ltq = int(data.get("last_quantity") or 0)
        tbq = int(data.get("total_buy_quantity") or 0)
        tsq = int(data.get("total_sell_quantity") or 0)

        depth = data.get("depth") or {}
        buys = depth.get("buy") or []
        sells = depth.get("sell") or []
        bp1 = float(buys[0].get("price") or 0.0) if buys else 0.0
        bq1 = int(buys[0].get("quantity") or 0) if buys else 0
        sp1 = float(sells[0].get("price") or 0.0) if sells else 0.0
        sq1 = int(sells[0].get("quantity") or 0) if sells else 0

        key = self._key(symbol, exchange)
        with self._lock:
            prev = self._last_state.get(key, {})
            prev_vol = int(prev.get("volume") or 0)
            prev_ltp = float(prev.get("ltp") or 0.0)
            prev_side = str(prev.get("side") or "buy")

            # Prefer delta of cumulative volume when available; fallback to ltq.
            if cum_vol > prev_vol > 0:
                qty = cum_vol - prev_vol
            elif prev_vol == 0 and ltq > 0:
                qty = ltq
            elif ltq > 0 and cum_vol == 0:
                qty = ltq
            else:
                qty = 0

            # Quote Rule -> Tick Rule fallback
            if sp1 > 0.0 and ltp >= sp1:
                side = "buy"
            elif bp1 > 0.0 and ltp <= bp1:
                side = "sell"
            elif prev_ltp > 0.0 and ltp > prev_ltp:
                side = "buy"
            elif prev_ltp > 0.0 and ltp < prev_ltp:
                side = "sell"
            else:
                side = prev_side

            self._last_state[key] = {
                "volume": cum_vol if cum_vol > 0 else prev_vol,
                "ltp": ltp,
                "side": side,
                "ts_ms": ts_ms,
            }

            if buys or sells or tbq or tsq:
                self._dom[key] = {
                    "ts_ms": ts_ms,
                    "ltp": ltp,
                    "tbq": tbq,
                    "tsq": tsq,
                    "buy": buys[:5],
                    "sell": sells[:5],
                }

            if qty <= 0:
                return None

            tick = ClassifiedTick(
                ts_ms=ts_ms,
                price=ltp,
                qty=qty,
                side=side,
                bp1=bp1,
                sp1=sp1,
                bq1=bq1,
                sq1=sq1,
                tbq=tbq,
                tsq=tsq,
            )
            buf = self._ticks.get(key)
            if buf is None:
                buf = deque(maxlen=self._max_ticks)
                self._ticks[key] = buf
            buf.append(tick)
            return tick

    def get_snapshot(
        self,
        symbol: str,
        timeframe_sec: int = 60,
        exchange: str | None = None,
        price_step: float | None = None,
        max_bars: int = 200,
    ) -> dict[str, Any]:
        """Aggregate stored ticks into timeframe bars, HVN, absorption, and DOM."""
        tf_sec = max(5, int(timeframe_sec or 60))
        with self._lock:
            key = self._find_key_unlocked(symbol, exchange)
            ticks = list(self._ticks.get(key, ())) if key else []
            dom = dict(self._dom.get(key, {})) if key else {}

        if not ticks:
            return {
                "symbol": symbol,
                "exchange": exchange or "",
                "mode": "NO_LIVE_TICKS",
                "timeframe_sec": tf_sec,
                "tick_count": 0,
                "bars": [],
                "hvn_zones": [],
                "absorption": [],
                "imbalances": [],
                "dom": dom,
                "summary": {
                    "vwap": None,
                    "poc": None,
                    "vah": None,
                    "val": None,
                    "buy_pct": 50.0,
                    "cvd": 0,
                    "book_imb": 0.0,
                    "score": 0,
                },
            }

        step = _auto_price_step(ticks, price_step)
        buckets: dict[int, list[ClassifiedTick]] = defaultdict(list)
        for t in ticks:
            bar_ts = (t.ts_ms // 1000 // tf_sec) * tf_sec
            buckets[bar_ts].append(t)

        sorted_ts = sorted(buckets.keys())[-max_bars:]
        bars: list[dict[str, Any]] = []
        session_levels: dict[float, list[int]] = defaultdict(lambda: [0, 0])  # [buy, sell]
        absorption_events: list[dict[str, Any]] = []
        imbalance_zones: list[dict[str, Any]] = []

        total_pv = 0.0
        total_vol = 0
        total_buy = 0
        total_sell = 0
        cvd = 0
        bar_vols: list[int] = []

        for bar_ts in sorted_ts:
            bticks = buckets[bar_ts]
            o = bticks[0].price
            c = bticks[-1].price
            h = max(t.price for t in bticks)
            low = min(t.price for t in bticks)

            buy_v = 0
            sell_v = 0
            lvl_map: dict[float, list[int]] = defaultdict(lambda: [0, 0])
            for t in bticks:
                lvl = round(round(t.price / step) * step, 4)
                if t.side == "buy":
                    buy_v += t.qty
                    lvl_map[lvl][0] += t.qty
                    session_levels[lvl][0] += t.qty
                else:
                    sell_v += t.qty
                    lvl_map[lvl][1] += t.qty
                    session_levels[lvl][1] += t.qty
                total_pv += t.price * t.qty
                total_vol += t.qty

            vol = buy_v + sell_v
            delta = buy_v - sell_v
            cvd += delta
            total_buy += buy_v
            total_sell += sell_v
            bar_vols.append(vol)

            # Stacked diagonal imbalance check (Ask[p] >= 3x Bid[p - step])
            sorted_lvls = sorted(lvl_map.keys())
            buy_streak = 0
            sell_streak = 0
            for idx in range(1, len(sorted_lvls)):
                p_curr = sorted_lvls[idx]
                p_prev = sorted_lvls[idx - 1]
                ask_v = lvl_map[p_curr][0]
                bid_v = lvl_map[p_prev][1]
                if ask_v >= max(1, bid_v) * 3 and ask_v >= 10:
                    buy_streak += 1
                    if buy_streak == 3:
                        imbalance_zones.append(
                            {
                                "time": bar_ts,
                                "side": "bullish",
                                "price": p_curr,
                                "strength": f"{buy_streak}x",
                            }
                        )
                else:
                    buy_streak = 0

                if bid_v >= max(1, ask_v) * 3 and bid_v >= 10:
                    sell_streak += 1
                    if sell_streak == 3:
                        imbalance_zones.append(
                            {
                                "time": bar_ts,
                                "side": "bearish",
                                "price": p_prev,
                                "strength": f"{sell_streak}x",
                            }
                        )
                else:
                    sell_streak = 0

            # Heavy Absorption check (vs rolling avg bar volume)
            avg_v = sum(bar_vols[-20:]) / max(1, len(bar_vols[-20:]))
            rng = max(h - low, step)
            lower_wick = min(o, c) - low
            upper_wick = h - max(o, c)

            if vol >= avg_v * 1.8 and avg_v > 0:
                # Aggressive selling absorbed -> bullish reversal/hold
                if delta < 0 and (c >= o or lower_wick >= rng * 0.4):
                    absorption_events.append(
                        {
                            "time": bar_ts,
                            "side": "bullish",
                            "price": low,
                            "volume": vol,
                            "delta": delta,
                        }
                    )
                # Aggressive buying absorbed -> bearish reversal/hold
                elif delta > 0 and (c <= o or upper_wick >= rng * 0.4):
                    absorption_events.append(
                        {
                            "time": bar_ts,
                            "side": "bearish",
                            "price": h,
                            "volume": vol,
                            "delta": delta,
                        }
                    )

            bars.append(
                {
                    "time": bar_ts,
                    "open": o,
                    "high": h,
                    "low": low,
                    "close": c,
                    "volume": vol,
                    "buy_vol": buy_v,
                    "sell_vol": sell_v,
                    "delta": delta,
                    "cvd": cvd,
                }
            )

        # HVN Profile + POC / VAH / VAL
        hvn_zones, poc, vah, val = _compute_hvn_and_va(session_levels, step)
        vwap = round(total_pv / total_vol, 2) if total_vol > 0 else None
        buy_pct = round(100.0 * total_buy / total_vol, 1) if total_vol > 0 else 50.0

        tbq = int(dom.get("tbq") or 0)
        tsq = int(dom.get("tsq") or 0)
        book_imb = round((tbq - tsq) / (tbq + tsq) * 100.0, 1) if (tbq + tsq) > 0 else 0.0

        last_price = bars[-1]["close"]
        checks = 0
        if vwap is not None and last_price > vwap:
            checks += 1
        if poc is not None and last_price > poc:
            checks += 1
        if buy_pct > 50.0:
            checks += 1
        if cvd > 0:
            checks += 1
        if book_imb > 0.0:
            checks += 1

        return {
            "symbol": symbol,
            "exchange": exchange or "",
            "mode": "LIVE_BID_ASK",
            "timeframe_sec": tf_sec,
            "tick_count": len(ticks),
            "bars": bars,
            "hvn_zones": hvn_zones,
            "absorption": absorption_events[-30:],
            "imbalances": imbalance_zones[-20:],
            "dom": dom,
            "summary": {
                "vwap": vwap,
                "poc": poc,
                "vah": vah,
                "val": val,
                "buy_pct": buy_pct,
                "cvd": cvd,
                "book_imb": book_imb,
                "bull_checks": checks,
                "score": int((checks / 5.0) * 100),
            },
        }


def _auto_price_step(ticks: list[ClassifiedTick], explicit_step: float | None) -> float:
    if explicit_step and explicit_step > 0:
        return float(explicit_step)
    prices = [t.price for t in ticks]
    span = max(prices) - min(prices)
    avg_p = sum(prices) / len(prices)
    raw = max(span / 40.0, avg_p * 0.0002, 0.05)
    # Round to clean tick multiple
    if raw >= 5.0:
        return float(round(raw))
    if raw >= 1.0:
        return round(raw * 2.0) / 2.0
    return round(raw, 2)


def _compute_hvn_and_va(
    levels: dict[float, list[int]], step: float
) -> tuple[list[dict[str, Any]], float | None, float | None, float | None]:
    if not levels:
        return [], None, None, None

    sorted_prices = sorted(levels.keys())
    totals = [levels[p][0] + levels[p][1] for p in sorted_prices]
    grand_total = sum(totals)
    if grand_total <= 0:
        return [], None, None, None

    poc_idx = max(range(len(sorted_prices)), key=lambda i: totals[i])
    poc = sorted_prices[poc_idx]

    # 70% Value Area
    target_va = grand_total * 0.70
    va_sum = totals[poc_idx]
    l_idx, r_idx = poc_idx, poc_idx
    while va_sum < target_va and (l_idx > 0 or r_idx < len(sorted_prices) - 1):
        left_v = totals[l_idx - 1] if l_idx > 0 else -1
        right_v = totals[r_idx + 1] if r_idx < len(sorted_prices) - 1 else -1
        if left_v >= right_v:
            l_idx -= 1
            va_sum += totals[l_idx]
        else:
            r_idx += 1
            va_sum += totals[r_idx]
    val = sorted_prices[l_idx]
    vah = sorted_prices[r_idx]

    # Top HVN zones (local peaks or top 6 volume levels)
    avg_lvl = grand_total / len(sorted_prices)
    hvn_candidates: list[dict[str, Any]] = []
    for i, p in enumerate(sorted_prices):
        tot = totals[i]
        if tot < avg_lvl * 1.25:
            continue
        bv, sv = levels[p]
        dom_pct = round(100.0 * max(bv, sv) / tot, 1)
        bias = "buy" if bv >= sv else "sell"
        hvn_candidates.append(
            {
                "price": p,
                "low": round(p - step * 0.5, 4),
                "high": round(p + step * 0.5, 4),
                "volume": tot,
                "buy_vol": bv,
                "sell_vol": sv,
                "dominance_pct": dom_pct,
                "bias": bias,
            }
        )

    hvn_candidates.sort(key=lambda x: x["volume"], reverse=True)
    return hvn_candidates[:8], poc, vah, val


GLOBAL_TICK_STORE = TickOrderFlowStore()


def record_shoonya_tick(symbol: str, exchange: str, normalized_data: dict[str, Any]) -> None:
    """Safely record a normalized Shoonya tick into the global order-flow store."""
    GLOBAL_TICK_STORE.record_tick(symbol, exchange, normalized_data)
