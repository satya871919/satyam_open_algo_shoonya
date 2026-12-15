"""Unit tests for SP Screener 6-month Futures backtest service."""

from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from services.sp_screener_backtest_service import (
    calculate_futures_costs,
    extract_sp_bot_events,
    format_month_contract,
    resolve_future_info,
    simulate_futures_portfolio,
)


def test_calculate_futures_costs_100_to_102():
    res = calculate_futures_costs(
        buy_price=100.0,
        sell_price=102.0,
        qty=1000,
        brokerage_per_order=20.0,
        slippage_pct=0.05,
    )
    assert res["gross_pnl"] == 2000.0
    assert res["brokerage"] == 40.0
    assert res["stt"] == 20.4
    assert res["stamp_duty"] == 2.0
    # Slippage = 0.05% of (100000 + 102000) = 101.0
    assert res["slippage"] == 101.0
    assert res["net_pnl"] == round(2000.0 - res["total_charges"] - 101.0, 2)
    assert res["net_pnl"] > 1800.0


def test_resolve_future_info_nifty():
    info = resolve_future_info("NIFTY")
    assert info["lot_size"] > 0
    assert "NIFTY" in info["current_contract"]


def test_format_month_contract():
    dt = datetime(2026, 12, 15, 10, 0)
    assert format_month_contract("RELIANCE", dt) == "RELIANCE26DECFUT"
    # After last Thursday of Dec 2026 (Dec 31 is Thu, so Dec 28 is still Dec)
    dt_jan = datetime(2026, 12, 31, 15, 0)
    assert format_month_contract("RELIANCE", dt_jan) == "RELIANCE26DECFUT"


def test_extract_and_simulate_6m_portfolio():
    # Create synthetic 6-month trending/oscillating 1h bars
    n = 400
    base_ts = datetime(2026, 7, 1, 9, 15)
    tss = [base_ts + timedelta(hours=i) for i in range(n)]
    prices = 1000.0 + np.sin(np.linspace(0, 12 * np.pi, n)) * 60.0 + np.linspace(0, 80, n)
    df = pd.DataFrame({
        "ts": tss,
        "open": prices - 2.0,
        "high": prices + 5.0,
        "low": prices - 5.0,
        "close": prices,
    })

    events = extract_sp_bot_events(df, "RELIANCE", "NSE")
    assert len(events) > 4

    lot_infos = {"RELIANCE": {"symbol": "RELIANCE", "lot_size": 500, "current_contract": "RELIANCE26DECFUT", "source": "db"}}
    last_bars = {"RELIANCE": (tss[-1], float(prices[-1]))}

    out = simulate_futures_portfolio(
        {"RELIANCE": events},
        lot_infos,
        last_bars,
        capital=10_000_000.0,
        cash_buffer_pct=20.0,
        margin_pct=22.0,
        lots_per_trade=1,
        brokerage_per_order=20.0,
        slippage_pct=0.05,
    )
    assert out["summary"]["total_trades"] > 0
    assert len(out["monthly_summary"]) >= 1
    assert len(out["stock_summary"]) == 1
    assert out["summary"]["rollover_count"] >= 0
    assert out["summary"]["peak_margin_used"] <= out["summary"]["usable_margin"]
