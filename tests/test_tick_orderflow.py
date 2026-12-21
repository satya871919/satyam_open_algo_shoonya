"""Unit tests for real Bid/Ask tick order-flow engine."""

from market_lab.sm.tick_orderflow import TickOrderFlowStore


def _pkt(ts_ms: int, ltp: float, cum_vol: int, bp1: float, sp1: float, ltq: int = 0, bq1: int = 100, sq1: int = 100, tbq: int = 5000, tsq: int = 3000):
    return {
        "ltp": ltp,
        "volume": cum_vol,
        "last_quantity": ltq,
        "total_buy_quantity": tbq,
        "total_sell_quantity": tsq,
        "timestamp": ts_ms,
        "depth": {
            "buy": [{"price": bp1, "quantity": bq1, "orders": 2}],
            "sell": [{"price": sp1, "quantity": sq1, "orders": 2}],
        },
    }


def test_quote_rule_and_multi_timeframe_aggregation():
    store = TickOrderFlowStore()
    base = 1_700_000_100_000  # divisible by 60_000 and 180_000

    # Tick 1: Aggressive Buy (ltp >= sp1), ltq = 50
    t1 = store.record_tick("RELIANCE", "NSE", _pkt(base, 2500.5, 50, bp1=2500.0, sp1=2500.5, ltq=50))
    assert t1 is not None
    assert t1.side == "buy"
    assert t1.qty == 50

    # Tick 2: Aggressive Sell (ltp <= bp1), qty = 150 (cum_vol 200 - 50)
    t2 = store.record_tick("RELIANCE", "NSE", _pkt(base + 10_000, 2500.0, 200, bp1=2500.0, sp1=2500.5))
    assert t2 is not None
    assert t2.side == "sell"
    assert t2.qty == 150

    # Tick 3 (next minute): Aggressive Buy, qty = 300 (cum_vol 500 - 200)
    t3 = store.record_tick("RELIANCE", "NSE", _pkt(base + 70_000, 2501.0, 500, bp1=2500.5, sp1=2501.0))
    assert t3 is not None
    assert t3.side == "buy"
    assert t3.qty == 300

    snap_1m = store.get_snapshot("RELIANCE", timeframe_sec=60, exchange="NSE")
    assert snap_1m["mode"] == "LIVE_BID_ASK"
    assert snap_1m["tick_count"] == 3
    assert len(snap_1m["bars"]) == 2
    assert snap_1m["summary"]["buy_pct"] == 70.0  # (50 + 300) / 500
    assert snap_1m["summary"]["cvd"] == 200  # 350 - 150
    assert snap_1m["summary"]["book_imb"] == 25.0  # (5000 - 3000) / 8000 * 100
    assert snap_1m["summary"]["poc"] is not None
    assert len(snap_1m["hvn_zones"]) >= 1

    # 3m timeframe groups into fewer bars seamlessly
    snap_3m = store.get_snapshot("RELIANCE", timeframe_sec=180, exchange="NSE")
    assert snap_3m["timeframe_sec"] == 180
    assert len(snap_3m["bars"]) == 1
    assert snap_3m["bars"][0]["volume"] == 500


def test_no_ticks_returns_empty_mode():
    store = TickOrderFlowStore()
    snap = store.get_snapshot("NIFTY", timeframe_sec=60)
    assert snap["mode"] == "NO_LIVE_TICKS"
    assert snap["tick_count"] == 0
    assert snap["bars"] == []
