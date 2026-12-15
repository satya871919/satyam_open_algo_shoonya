"""SP Screener 6-Month Futures Backtest Service.

Runs historical backtests of the SP Screener signals (SP BOT / Sandeep Pro v3)
using NSE/NFO Futures lot sizes, monthly contract rollover, realistic NSE
transaction charges (STT, Stamp Duty, Exchange, SEBI, IPFT, GST, Brokerage),
slippage, and portfolio-level margin management (e.g. ₹1 Cr margin cap).
"""

from __future__ import annotations

import calendar
import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime, timedelta
from typing import Any

import numpy as np
import pandas as pd

from services.sp_screener_service import (
    DEFAULT_ATR_MULT,
    DEFAULT_ATR_PERIOD,
    DEFAULT_TARGET_MULT,
    IDX_ATR_MULT,
    IDX_ATR_PERIOD,
    IDX_TARGET_MULT,
    _calc_rma,
    _step_tstop,
    _universe_targets,
    compute_sandeep_pro_v3_signals,
)

logger = logging.getLogger(__name__)

_IST = timedelta(hours=5, minutes=30)

# Fallback lot sizes when SymToken DB is not populated for a symbol.
_FALLBACK_LOT_SIZES: dict[str, int] = {
    "NIFTY": 65,
    "BANKNIFTY": 30,
    "FINNIFTY": 60,
    "MIDCPNIFTY": 120,
    "SENSEX": 20,
    "RELIANCE": 500,
    "TCS": 250,
    "HDFCBANK": 750,
    "ICICIBANK": 700,
    "INFY": 500,
    "BHARTIARTL": 475,
    "SBIN": 750,
    "LT": 175,
    "ITC": 1975,
    "AXISBANK": 625,
    "KOTAKBANK": 400,
    "BAJFINANCE": 750,
    "HINDUNILVR": 300,
    "MARUTI": 50,
    "SUNPHARMA": 350,
    "TITAN": 175,
    "M&M": 200,
    "NTPC": 1500,
    "ULTRACEMCO": 50,
    "TATAMOTORS": 800,
    "TATASTEEL": 5500,
    "POWERGRID": 1800,
    "ASIANPAINT": 250,
    "WIPRO": 3000,
    "HCLTECH": 350,
    "BAJAJFINSV": 500,
    "ADANIPORTS": 400,
    "COALINDIA": 1350,
    "ONGC": 2250,
    "JSWSTEEL": 675,
    "GRASIM": 250,
    "TECHM": 600,
    "HINDALCO": 1400,
    "DRREDDY": 625,
    "CIPLA": 375,
    "APOLLOHOSP": 125,
    "EICHERMOT": 175,
    "DIVISLAB": 100,
    "HEROMOTOCO": 150,
    "INDUSINDBK": 700,
    "TATACONSUM": 550,
    "NESTLEIND": 500,
    "SBILIFE": 375,
    "HDFCLIFE": 1100,
    "BPCL": 1800,
    "BRITANNIA": 100,
    "BEL": 2850,
    "TRENT": 100,
    "SHRIRAMFIN": 825,
    "BAJAJ-AUTO": 75,
}


def resolve_future_info(underlying: str) -> dict[str, Any]:
    """Resolve current NFO Futures contract & lot size from SymToken DB or fallback."""
    try:
        from database.symbol import fno_search_symbols_db

        rows = fno_search_symbols_db(underlying, exchange="NFO", instrumenttype="FUT")
        exact = [r for r in rows if (r.get("name") or "").upper() == underlying.upper()]
        candidates = exact or rows
        if candidates:
            # Sort by expiry ascending so nearest active contract comes first
            def _exp_key(row: dict[str, Any]) -> datetime:
                try:
                    return datetime.strptime(str(row.get("expiry", "")), "%d-%b-%y")
                except Exception:
                    return datetime.max

            candidates.sort(key=_exp_key)
            near = candidates[0]
            lot = int(near.get("lotsize") or 0)
            if lot > 0:
                return {
                    "symbol": underlying,
                    "lot_size": lot,
                    "current_contract": near.get("symbol") or f"{underlying}FUT",
                    "expiry": near.get("expiry") or "",
                    "tick_size": float(near.get("tick_size") or 0.05),
                    "source": "db",
                }
    except Exception as exc:
        logger.debug("DB future lookup failed for %s: %s", underlying, exc)

    lot = _FALLBACK_LOT_SIZES.get(underlying.upper(), 1)
    return {
        "symbol": underlying,
        "lot_size": lot,
        "current_contract": f"{underlying}FUT",
        "expiry": "",
        "tick_size": 0.05,
        "source": "fallback" if underlying.upper() in _FALLBACK_LOT_SIZES else "default",
    }


def _last_thursday_of_month(year: int, month: int) -> datetime:
    """Return last Thursday (monthly expiry approximation) for a given year/month."""
    last_day = calendar.monthrange(year, month)[1]
    dt = datetime(year, month, last_day)
    # Thursday is weekday 3
    offset = (dt.weekday() - 3) % 7
    return dt - timedelta(days=offset)


def _contract_month_for_dt(dt: datetime) -> tuple[int, int]:
    """Determine which monthly expiry (year, month) a timestamp belongs to."""
    exp = _last_thursday_of_month(dt.year, dt.month)
    if dt.date() <= exp.date():
        return dt.year, dt.month
    if dt.month == 12:
        return dt.year + 1, 1
    return dt.year, dt.month + 1


def format_month_contract(underlying: str, dt: datetime) -> str:
    """Format monthly futures contract label, e.g. RELIANCE26DECFUT."""
    yr, mo = _contract_month_for_dt(dt)
    mon_abbr = datetime(yr, mo, 1).strftime("%b").upper()
    return f"{underlying.upper()}{yr % 100:02d}{mon_abbr}FUT"


def calculate_futures_costs(
    buy_price: float,
    sell_price: float,
    qty: int,
    *,
    brokerage_per_order: float = 20.0,
    slippage_pct: float = 0.05,
) -> dict[str, float]:
    """Calculate Gross P&L, NSE Futures taxes/charges, slippage, and Net P&L.

    Rates (NSE Equity & Index Futures):
      - Brokerage: brokerage_per_order * 2 (Buy + Sell)
      - STT: 0.02% on Sell Value
      - Exchange Txn Charges: 0.00173% on total turnover
      - SEBI + IPFT Charges: 0.0002% (₹20/Cr) on total turnover
      - Stamp Duty: 0.002% on Buy Value
      - GST: 18% on (Brokerage + Exchange Txn + SEBI + IPFT)
      - Slippage: slippage_pct% on both Buy and Sell values
    """
    buy_val = float(buy_price) * int(qty)
    sell_val = float(sell_price) * int(qty)
    turnover = buy_val + sell_val

    brokerage = float(brokerage_per_order) * 2.0
    stt = sell_val * 0.0002
    exchange_txn = turnover * 0.0000173
    sebi_ipft = turnover * 0.000002
    stamp_duty = buy_val * 0.00002
    gst = (brokerage + exchange_txn + sebi_ipft) * 0.18

    total_charges = brokerage + stt + exchange_txn + sebi_ipft + stamp_duty + gst
    slippage = turnover * (float(slippage_pct) / 100.0)
    gross_pnl = sell_val - buy_val
    net_pnl = gross_pnl - total_charges - slippage

    return {
        "buy_value": round(buy_val, 2),
        "sell_value": round(sell_val, 2),
        "turnover": round(turnover, 2),
        "gross_pnl": round(gross_pnl, 2),
        "brokerage": round(brokerage, 2),
        "stt": round(stt, 2),
        "exchange_txn": round(exchange_txn, 2),
        "sebi_ipft": round(sebi_ipft, 2),
        "stamp_duty": round(stamp_duty, 2),
        "gst": round(gst, 2),
        "total_charges": round(total_charges, 2),
        "slippage": round(slippage, 2),
        "net_pnl": round(net_pnl, 2),
    }


def _normalize_df(df: pd.DataFrame) -> pd.DataFrame | None:
    """Normalize OHLC DataFrame to have IST-aware datetime column 'ts' and float OHLC."""
    if df is None or df.empty:
        return None
    cols = {str(c).lower(): c for c in df.columns}
    if not {"open", "high", "low", "close"}.issubset(cols):
        return None

    work = df[[cols["open"], cols["high"], cols["low"], cols["close"]]].copy()
    work.columns = ["open", "high", "low", "close"]
    work = work.dropna()
    if len(work) < 10:
        return None

    ts_col = cols.get("timestamp") or cols.get("datetime") or cols.get("date")
    if ts_col is not None:
        raw_ts = df.loc[work.index, ts_col]
        if pd.api.types.is_numeric_dtype(raw_ts):
            dt_idx = pd.to_datetime(raw_ts, unit="s", utc=True) + _IST
        else:
            dt_idx = pd.to_datetime(raw_ts)
            if dt_idx.dt.tz is not None:
                dt_idx = dt_idx.dt.tz_convert(UTC) + _IST
    elif isinstance(work.index, pd.DatetimeIndex):
        dt_idx = work.index
        if dt_idx.tz is not None:
            dt_idx = dt_idx.tz_convert(UTC) + _IST
    else:
        return None

    work["ts"] = pd.to_datetime(dt_idx).dt.tz_localize(None)
    work = work.sort_values("ts").drop_duplicates(subset=["ts"]).reset_index(drop=True)
    return work


def _fetch_futures_chart_df(
    underlying: str,
    fut_info: dict[str, Any],
    tf: str,
    months: int,
) -> tuple[pd.DataFrame | None, str]:
    """Fetch actual NFO Futures OHLC DataFrame via Shoonya API (never Spot chart)."""
    days = max(30, int(months) * 31 + 15)
    now_utc = datetime.now(UTC)
    start_d = (now_utc - timedelta(days=days)).strftime("%Y-%m-%d")
    end_d = now_utc.strftime("%Y-%m-%d")
    fut_symbol = str(fut_info.get("current_contract") or "")
    if not fut_symbol or fut_info.get("source") != "db":
        return None, f"no_nfo_contract({underlying})"

    try:
        from market_lab import shoonya_bridge as SB

        auth_token, feed_token, broker = SB.get_session_credentials()
        if not (auth_token and broker):
            return None, "no_broker_session"

        from services.history_service import get_history_with_auth

        oa_tf = {"5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h", "1d": "D"}.get(tf, "1h")
        ok, payload, _ = get_history_with_auth(
            auth_token=auth_token,
            feed_token=feed_token,
            broker=broker,
            symbol=fut_symbol,
            exchange="NFO",
            interval=oa_tf,
            start_date=start_d,
            end_date=end_d,
        )
        if ok and payload.get("status") == "success":
            rows = payload.get("data") or []
            if rows:
                norm = _normalize_df(pd.DataFrame(rows))
                if norm is not None and len(norm) >= 10:
                    return norm, f"NFO:{fut_symbol} ({len(norm)} bars)"
        return None, f"empty_nfo({fut_symbol})"
    except Exception as exc:
        logger.debug("Shoonya NFO futures history failed for %s (%s): %s", fut_symbol, tf, exc)
        return None, f"error({fut_symbol})"


def extract_sp_bot_events(
    df: pd.DataFrame,
    symbol: str,
    exchange: str,
    *,
    atr_mult: float | None = None,
    atr_period: float | None = None,
    target_mult: float | None = None,
    strategy: str = "sp_bot",
    fast_len: int = 10,
    slow_len: int = 20,
    frequency: str = "Balanced",
    exit_mode: str = "flip",
) -> list[dict[str, Any]]:
    """Extract chronological trade signals from OHLC DataFrame using SP Screener math."""
    is_idx = exchange.endswith("_INDEX")
    a_mult = atr_mult if atr_mult is not None else (IDX_ATR_MULT if is_idx else DEFAULT_ATR_MULT)
    a_per = atr_period if atr_period is not None else (IDX_ATR_PERIOD if is_idx else DEFAULT_ATR_PERIOD)
    t_mult = target_mult if target_mult is not None else (IDX_TARGET_MULT if is_idx else DEFAULT_TARGET_MULT)

    opens = df["open"].to_numpy(dtype=np.float64)
    highs = df["high"].to_numpy(dtype=np.float64)
    lows = df["low"].to_numpy(dtype=np.float64)
    closes = df["close"].to_numpy(dtype=np.float64)
    ts_list = df["ts"].tolist()
    n = len(closes)

    if strategy == "sandeep_pro_v3":
        vols = np.ones(n, dtype=np.float64)
        sigs, _, _ = compute_sandeep_pro_v3_signals(
            opens, highs, lows, closes, vols,
            fast_len=fast_len, slow_len=slow_len, frequency=frequency,
        )
        events: list[dict[str, Any]] = []
        for i in range(1, n):
            if sigs[i] in ("BUY", "SELL"):
                events.append({
                    "bar_idx": i,
                    "ts": ts_list[i].to_pydatetime() if hasattr(ts_list[i], "to_pydatetime") else ts_list[i],
                    "symbol": symbol,
                    "exchange": exchange,
                    "signal": sigs[i],
                    "price": float(closes[i]),
                    "target": None,
                    "sl": None,
                })
        return events

    # Default: SP BOT (Heikin-Ashi + ATR Trailing Stop)
    ha_close = (opens + highs + lows + closes) * 0.25
    ha_open = np.empty(n, dtype=np.float64)
    ha_open[0] = (opens[0] + closes[0]) * 0.5
    for i in range(1, n):
        ha_open[i] = (ha_open[i - 1] + ha_close[i - 1]) * 0.5
    ha_high = np.maximum(highs, np.maximum(ha_open, ha_close))
    ha_low = np.minimum(lows, np.minimum(ha_open, ha_close))
    src = (ha_open + ha_high + ha_low + ha_close) * 0.25

    prev_hac = np.empty(n, dtype=np.float64)
    prev_hac[0] = ha_close[0]
    prev_hac[1:] = ha_close[:-1]
    tr = np.maximum(
        ha_high - ha_low,
        np.maximum(np.abs(ha_high - prev_hac), np.abs(ha_low - prev_hac)),
    )
    tr[0] = ha_high[0] - ha_low[0]
    atr = _calc_rma(tr, a_per)
    loss = atr * float(a_mult)

    t_stop = np.empty(n, dtype=np.float64)
    t_stop[0] = src[0]

    events = []
    active_side: str | None = None
    active_target: float | None = None

    for i in range(1, n):
        pt, ps, cs, cl = t_stop[i - 1], src[i - 1], src[i], loss[i]
        curr_t = _step_tstop(pt, ps, cs, cl)
        t_stop[i] = curr_t
        bar_ts = ts_list[i].to_pydatetime() if hasattr(ts_list[i], "to_pydatetime") else ts_list[i]

        # Check target hit before flip if exit_mode == 'target_or_flip'
        if exit_mode == "target_or_flip" and active_side and active_target is not None:
            if active_side == "BUY" and highs[i] >= active_target:
                events.append({
                    "bar_idx": i,
                    "ts": bar_ts,
                    "symbol": symbol,
                    "exchange": exchange,
                    "signal": "EXIT_TARGET",
                    "price": float(active_target),
                    "target": None,
                    "sl": None,
                })
                active_side = None
                active_target = None
            elif active_side == "SELL" and lows[i] <= active_target:
                events.append({
                    "bar_idx": i,
                    "ts": bar_ts,
                    "symbol": symbol,
                    "exchange": exchange,
                    "signal": "EXIT_TARGET",
                    "price": float(active_target),
                    "target": None,
                    "sl": None,
                })
                active_side = None
                active_target = None

        sig = None
        if ps <= pt and cs > curr_t:
            sig = "BUY"
        elif ps >= pt and cs < curr_t:
            sig = "SELL"

        if sig:
            diff = abs(float(pt) - float(curr_t)) * t_mult
            tgt = (float(closes[i]) + diff) if sig == "BUY" else (float(closes[i]) - diff)
            active_side = sig
            active_target = tgt
            events.append({
                "bar_idx": i,
                "ts": bar_ts,
                "symbol": symbol,
                "exchange": exchange,
                "signal": sig,
                "price": float(closes[i]),
                "target": round(tgt, 2),
                "sl": round(float(curr_t), 2),
            })

    return events


def simulate_futures_portfolio(
    symbol_events: dict[str, list[dict[str, Any]]],
    lot_infos: dict[str, dict[str, Any]],
    last_bars: dict[str, tuple[datetime, float]],
    *,
    capital: float = 10_000_000.0,
    cash_buffer_pct: float = 20.0,
    margin_pct: float = 22.0,
    lots_per_trade: int = 1,
    brokerage_per_order: float = 20.0,
    slippage_pct: float = 0.05,
    start_dt: datetime | None = None,
) -> dict[str, Any]:
    """Simulate portfolio-level Futures trading across 6 months with margin cap & rollovers."""
    usable_margin = capital * max(0.1, (100.0 - cash_buffer_pct) / 100.0)

    # Merge all events chronologically
    all_events: list[dict[str, Any]] = []
    for sym, evs in symbol_events.items():
        for ev in evs:
            if start_dt and ev["ts"] < start_dt:
                continue
            all_events.append(ev)
    all_events.sort(key=lambda x: x["ts"])

    open_pos: dict[str, dict[str, Any]] = {}
    trades: list[dict[str, Any]] = []
    used_margin = 0.0
    peak_margin = 0.0
    skipped_margin = 0
    rollover_count = 0

    def _close_pos(sym: str, exit_ts: datetime, exit_price: float, reason: str) -> None:
        nonlocal used_margin
        pos = open_pos.pop(sym, None)
        if not pos:
            return
        used_margin = max(0.0, used_margin - pos["margin"])
        qty = pos["qty"]
        if pos["side"] == "BUY":
            costs = calculate_futures_costs(
                pos["entry_price"], exit_price, qty,
                brokerage_per_order=brokerage_per_order,
                slippage_pct=slippage_pct,
            )
        else:
            # Short sell: entry is sell, exit is buy
            costs = calculate_futures_costs(
                exit_price, pos["entry_price"], qty,
                brokerage_per_order=brokerage_per_order,
                slippage_pct=slippage_pct,
            )

        trades.append({
            "symbol": sym,
            "contract": pos["contract"],
            "month": pos["entry_ts"].strftime("%Y-%m"),
            "month_label": pos["entry_ts"].strftime("%b %Y"),
            "side": pos["side"],
            "lots": pos["lots"],
            "lot_size": pos["lot_size"],
            "qty": qty,
            "entry_time": pos["entry_ts"].strftime("%Y-%m-%d %H:%M"),
            "entry_price": round(pos["entry_price"], 2),
            "exit_time": exit_ts.strftime("%Y-%m-%d %H:%M"),
            "exit_price": round(exit_price, 2),
            "exit_reason": reason,
            "margin_used": round(pos["margin"], 2),
            **costs,
        })

    def _open_pos(sym: str, ts: datetime, price: float, side: str) -> bool:
        nonlocal used_margin, peak_margin, skipped_margin
        info = lot_infos[sym]
        lot_size = int(info["lot_size"])
        qty = lot_size * max(1, int(lots_per_trade))
        contract_val = price * qty
        req_margin = contract_val * (margin_pct / 100.0)

        if used_margin + req_margin > usable_margin:
            skipped_margin += 1
            return False

        used_margin += req_margin
        if used_margin > peak_margin:
            peak_margin = used_margin
        open_pos[sym] = {
            "side": side,
            "entry_ts": ts,
            "entry_price": price,
            "lots": max(1, int(lots_per_trade)),
            "lot_size": lot_size,
            "qty": qty,
            "margin": req_margin,
            "contract": format_month_contract(sym, ts),
        }
        return True

    for ev in all_events:
        sym = ev["symbol"]
        ts = ev["ts"]
        sig = ev["signal"]
        price = float(ev["price"])

        # Check monthly contract rollover for any open position in a new expiry month
        if sym in open_pos:
            pos = open_pos[sym]
            if _contract_month_for_dt(ts) != _contract_month_for_dt(pos["entry_ts"]):
                rollover_count += 1
                prev_side = pos["side"]
                _close_pos(sym, ts, price, "ROLLOVER")
                _open_pos(sym, ts, price, prev_side)

        if sig == "EXIT_TARGET":
            if sym in open_pos:
                _close_pos(sym, ts, price, "TARGET")
            continue

        if sym in open_pos:
            if open_pos[sym]["side"] == sig:
                continue
            _close_pos(sym, ts, price, "FLIP")

        _open_pos(sym, ts, price, sig)

    # Close any remaining open positions at last available bar
    for sym in list(open_pos.keys()):
        if sym in last_bars:
            last_ts, last_px = last_bars[sym]
            _close_pos(sym, last_ts, last_px, "EOD_CLOSE")

    # Aggregate metrics
    total_trades = len(trades)
    wins = [t for t in trades if t["net_pnl"] > 0]
    losses = [t for t in trades if t["net_pnl"] <= 0]
    gross_pnl = sum(t["gross_pnl"] for t in trades)
    total_charges = sum(t["total_charges"] for t in trades)
    total_slippage = sum(t["slippage"] for t in trades)
    net_pnl = sum(t["net_pnl"] for t in trades)

    gross_win = sum(t["net_pnl"] for t in wins)
    gross_loss = abs(sum(t["net_pnl"] for t in losses))
    profit_factor = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.0 if gross_win > 0 else 0.0)
    win_rate = round(len(wins) / total_trades * 100.0, 2) if total_trades > 0 else 0.0
    roi_pct = round(net_pnl / capital * 100.0, 2) if capital > 0 else 0.0

    # Equity curve & Max Drawdown
    cum_pnl = 0.0
    peak_eq = capital
    max_dd = 0.0
    equity_curve: list[dict[str, Any]] = []
    for idx, t in enumerate(trades, 1):
        cum_pnl += t["net_pnl"]
        eq = capital + cum_pnl
        if eq > peak_eq:
            peak_eq = eq
        dd = peak_eq - eq
        if dd > max_dd:
            max_dd = dd
        equity_curve.append({
            "trade_no": idx,
            "time": t["exit_time"],
            "cum_pnl": round(cum_pnl, 2),
            "equity": round(eq, 2),
        })
    max_dd_pct = round(max_dd / peak_eq * 100.0, 2) if peak_eq > 0 else 0.0

    # Month-wise breakdown
    month_map: dict[str, dict[str, Any]] = {}
    for t in trades:
        m = t["month"]
        if m not in month_map:
            month_map[m] = {
                "month": m,
                "month_label": t["month_label"],
                "trades": 0,
                "wins": 0,
                "losses": 0,
                "gross_pnl": 0.0,
                "charges": 0.0,
                "slippage": 0.0,
                "net_pnl": 0.0,
            }
        rec = month_map[m]
        rec["trades"] += 1
        if t["net_pnl"] > 0:
            rec["wins"] += 1
        else:
            rec["losses"] += 1
        rec["gross_pnl"] += t["gross_pnl"]
        rec["charges"] += t["total_charges"]
        rec["slippage"] += t["slippage"]
        rec["net_pnl"] += t["net_pnl"]

    monthly_summary = []
    for m in sorted(month_map.keys()):
        rec = month_map[m]
        rec["gross_pnl"] = round(rec["gross_pnl"], 2)
        rec["charges"] = round(rec["charges"], 2)
        rec["slippage"] = round(rec["slippage"], 2)
        rec["net_pnl"] = round(rec["net_pnl"], 2)
        rec["win_rate"] = round(rec["wins"] / rec["trades"] * 100.0, 1) if rec["trades"] else 0.0
        rec["roi_pct"] = round(rec["net_pnl"] / capital * 100.0, 2) if capital else 0.0
        monthly_summary.append(rec)

    # Stock-wise breakdown
    stock_map: dict[str, dict[str, Any]] = {}
    for sym, info in lot_infos.items():
        stock_map[sym] = {
            "symbol": sym,
            "current_contract": info["current_contract"],
            "lot_size": info["lot_size"],
            "lot_source": info["source"],
            "trades": 0,
            "buy_trades": 0,
            "sell_trades": 0,
            "wins": 0,
            "gross_pnl": 0.0,
            "charges": 0.0,
            "slippage": 0.0,
            "net_pnl": 0.0,
            "avg_margin": 0.0,
        }
    for t in trades:
        rec = stock_map.get(t["symbol"])
        if not rec:
            continue
        rec["trades"] += 1
        if t["side"] == "BUY":
            rec["buy_trades"] += 1
        else:
            rec["sell_trades"] += 1
        if t["net_pnl"] > 0:
            rec["wins"] += 1
        rec["gross_pnl"] += t["gross_pnl"]
        rec["charges"] += t["total_charges"]
        rec["slippage"] += t["slippage"]
        rec["net_pnl"] += t["net_pnl"]
        rec["avg_margin"] += t["margin_used"]

    stock_summary = []
    for sym, rec in stock_map.items():
        if rec["trades"] > 0:
            rec["avg_margin"] = round(rec["avg_margin"] / rec["trades"], 2)
            rec["win_rate"] = round(rec["wins"] / rec["trades"] * 100.0, 1)
        else:
            rec["win_rate"] = 0.0
        rec["gross_pnl"] = round(rec["gross_pnl"], 2)
        rec["charges"] = round(rec["charges"], 2)
        rec["slippage"] = round(rec["slippage"], 2)
        rec["net_pnl"] = round(rec["net_pnl"], 2)
        stock_summary.append(rec)
    stock_summary.sort(key=lambda r: r["net_pnl"], reverse=True)

    return {
        "summary": {
            "capital": round(capital, 2),
            "usable_margin": round(usable_margin, 2),
            "cash_buffer_pct": cash_buffer_pct,
            "margin_pct": margin_pct,
            "lots_per_trade": lots_per_trade,
            "total_trades": total_trades,
            "wins": len(wins),
            "losses": len(losses),
            "win_rate": win_rate,
            "profit_factor": profit_factor,
            "gross_pnl": round(gross_pnl, 2),
            "total_charges": round(total_charges, 2),
            "total_slippage": round(total_slippage, 2),
            "net_pnl": round(net_pnl, 2),
            "roi_pct": roi_pct,
            "max_drawdown": round(max_dd, 2),
            "max_drawdown_pct": max_dd_pct,
            "peak_margin_used": round(peak_margin, 2),
            "peak_margin_pct": round(peak_margin / capital * 100.0, 2) if capital else 0.0,
            "skipped_margin_signals": skipped_margin,
            "rollover_count": rollover_count,
        },
        "monthly_summary": monthly_summary,
        "stock_summary": stock_summary,
        "trades": trades,
        "equity_curve": equity_curve,
    }


def run_screener_backtest(
    universe: str = "banknifty_stocks",
    tf: str = "1h",
    months: int = 6,
    capital: float = 10_000_000.0,
    cash_buffer_pct: float = 20.0,
    margin_pct: float = 22.0,
    lots_per_trade: int = 1,
    brokerage_per_order: float = 20.0,
    slippage_pct: float = 0.05,
    strategy: str = "sp_bot",
    exit_mode: str = "flip",
    atr_mult: float | None = None,
    atr_period: float | None = None,
    target_mult: float | None = None,
) -> dict[str, Any]:
    """Run full portfolio Futures backtest for an SP Screener universe."""
    targets = _universe_targets(universe)
    # Limit to equity/index symbols that have futures
    targets = [(sym, exch) for sym, exch in targets if exch in ("NSE", "NSE_INDEX", "BSE_INDEX")]

    lot_infos: dict[str, dict[str, Any]] = {}
    for sym, _ in targets:
        lot_infos[sym] = resolve_future_info(sym)

    symbol_events: dict[str, list[dict[str, Any]]] = {}
    last_bars: dict[str, tuple[datetime, float]] = {}
    data_sources: dict[str, str] = {}

    def _worker(sym: str) -> tuple[str, pd.DataFrame | None, str]:
        df, src = _fetch_futures_chart_df(sym, lot_infos[sym], tf, months)
        return sym, df, src

    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="sp_bt") as pool:
        futs = [pool.submit(_worker, sym) for sym, _ in targets]
        for fut in as_completed(futs):
            sym, df, src = fut.result()
            data_sources[sym] = src
            if df is not None and not df.empty:
                last_ts = df["ts"].iloc[-1]
                last_ts_dt = last_ts.to_pydatetime() if hasattr(last_ts, "to_pydatetime") else last_ts
                last_bars[sym] = (last_ts_dt, float(df["close"].iloc[-1]))
                symbol_events[sym] = extract_sp_bot_events(
                    df, sym, "NFO",
                    atr_mult=atr_mult,
                    atr_period=atr_period,
                    target_mult=target_mult,
                    strategy=strategy,
                    exit_mode=exit_mode,
                )

    start_dt = datetime.now() - timedelta(days=int(months) * 30)
    result = simulate_futures_portfolio(
        symbol_events,
        lot_infos,
        last_bars,
        capital=capital,
        cash_buffer_pct=cash_buffer_pct,
        margin_pct=margin_pct,
        lots_per_trade=lots_per_trade,
        brokerage_per_order=brokerage_per_order,
        slippage_pct=slippage_pct,
        start_dt=start_dt,
    )
    result["meta"] = {
        "universe": universe,
        "tf": tf,
        "months": months,
        "strategy": strategy,
        "exit_mode": exit_mode,
        "symbols_total": len(targets),
        "symbols_loaded": len(symbol_events),
        "data_sources": data_sources,
        "generated_ist": (datetime.now(UTC) + _IST).strftime("%Y-%m-%d %H:%M:%S IST"),
    }
    return result
