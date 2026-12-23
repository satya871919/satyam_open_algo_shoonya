"""
===============================================================================
                        SP BOT — TRADING STRATEGY (PYTHON)
                Heikin-Ashi + ATR Trailing Stop (tStop) Strategy
===============================================================================

Compatible with:
  1. SP Trading / OpenAlgo `/python` Strategy Runner (Shoonya Edition)
  2. Standalone execution using `openalgo` Python SDK

Run standalone:
    pip install openalgo numpy pandas
    export OPENALGO_API_KEY="your-api-key"
    export SYMBOL="NIFTY"            # or "RELIANCE", "NIFTY26D0125800PE", etc.
    export EXCHANGE="NFO"            # NSE, BSE, NFO, BFO, MCX
    export CANDLE_TIMEFRAME="5m"     # 5m for Options, 15m for Stocks
    python sp_bot_strategy.py

Run via SP Trading `/python` runner:
    Upload this file in `/python/new` and configure Exchange / Env vars.
    OPENALGO_API_KEY, OPENALGO_STRATEGY_EXCHANGE, STRATEGY_NAME, HOST_SERVER,
    and WEBSOCKET_URL are automatically injected by the platform.
"""

import os
import signal
import sys
import threading
import time
from datetime import datetime, timedelta

import numpy as np
import pandas as pd
from openalgo import api

# Ensure live log flushing inside OpenAlgo /python runner
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(line_buffering=True)

# ===============================================================================
# 1. STRATEGY & TRADING CONFIGURATION
# ===============================================================================

API_KEY = os.getenv("OPENALGO_API_KEY", "your-openalgo-api-key")
API_HOST = os.getenv("HOST_SERVER", "http://127.0.0.1:5000")
WS_URL = os.getenv("WEBSOCKET_URL", "ws://127.0.0.1:8765")

SYMBOL = os.getenv("SYMBOL", "RELIANCE")
EXCHANGE = os.getenv("OPENALGO_STRATEGY_EXCHANGE", os.getenv("EXCHANGE", "NSE")).upper()

# Default timeframe: 5m for Options/Derivatives (NFO/BFO/MCX), 15m for Stocks (NSE/BSE)
_default_tf = "15m" if EXCHANGE in ("NSE", "BSE") else "5m"
CANDLE_TIMEFRAME = os.getenv("CANDLE_TIMEFRAME", _default_tf)

QUANTITY = int(os.getenv("QUANTITY", "1"))
PRODUCT = os.getenv("PRODUCT", "MIS")               # MIS (Intraday) / NRML / CNC
TRADE_DIRECTION = os.getenv("TRADE_DIRECTION", "BOTH").upper()  # LONG, SHORT, BOTH
AUTO_TRADE = os.getenv("AUTO_TRADE", "true").lower() in ("true", "1", "yes")

# SP Bot Core Indicator Settings (matches sp_settings.json & sp_screener.py)
ATR_MULTIPLIER = float(os.getenv("ATR_MULTIPLIER", "1.75"))
ATR_PERIOD = float(os.getenv("ATR_PERIOD", "10.0"))
TARGET_MULT = float(os.getenv("TARGET_MULT", "2.0"))
ALERT_GAP = float(os.getenv("ALERT_GAP", "2.5"))

LOOKBACK_DAYS = int(os.getenv("LOOKBACK_DAYS", "7"))
SIGNAL_CHECK_INTERVAL = int(os.getenv("SIGNAL_CHECK_INTERVAL", "5"))
USE_TRAILING_SL_EXIT = os.getenv("USE_TRAILING_SL_EXIT", "true").lower() in ("true", "1", "yes")
USE_TARGET_EXIT = os.getenv("USE_TARGET_EXIT", "true").lower() in ("true", "1", "yes")

STRATEGY_NAME = os.getenv("STRATEGY_NAME", "SP_BOT")


# ===============================================================================
# 2. SP BOT CORE INDICATOR ENGINE (EXACT MATH FROM sp_screener.py)
# ===============================================================================

def calc_rma(arr: np.ndarray, length: float) -> np.ndarray:
    """Wilder's RMA with custom alpha = 1 / max(0.1, length)."""
    alpha = 1.0 / max(0.1, float(length))
    rma = np.empty(len(arr), dtype=np.float64)
    rma[0] = arr[0]
    one_minus = 1.0 - alpha
    for i in range(1, len(arr)):
        rma[i] = alpha * arr[i] + one_minus * rma[i - 1]
    return rma


def step_tstop(pt: float, ps: float, cs: float, cl: float) -> float:
    """2-candle confirmation trailing stop step."""
    if cs > pt and ps > pt:
        return max(pt, cs - cl)
    if cs < pt and ps < pt:
        return min(pt, cs + cl)
    return (cs - cl) if cs > pt else (cs + cl)


def calc_target(entry_price: float, stop_loss: float, is_buy: bool, target_mult: float = TARGET_MULT) -> float:
    """Calculate target price at risk * target_mult."""
    diff = abs(entry_price - stop_loss) * target_mult
    return (entry_price + diff) if is_buy else (entry_price - diff)


def compute_sp_bot_signals(df: pd.DataFrame, atr_mult: float = ATR_MULTIPLIER, atr_period: float = ATR_PERIOD) -> pd.DataFrame:
    """
    Compute Heikin-Ashi candles, HA ohlc4 (src), HA ATR, Trailing Stop (tstop),
    and BUY / SELL crossover signals on an OHLC DataFrame.
    """
    if df is None or len(df) < 3:
        return pd.DataFrame()

    work = df.copy()
    opens = work["open"].to_numpy(dtype=np.float64)
    highs = work["high"].to_numpy(dtype=np.float64)
    lows = work["low"].to_numpy(dtype=np.float64)
    closes = work["close"].to_numpy(dtype=np.float64)
    n = len(closes)

    # 1. Heikin-Ashi OHLC
    ha_close = (opens + highs + lows + closes) * 0.25
    ha_open = np.empty(n, dtype=np.float64)
    ha_open[0] = (opens[0] + closes[0]) * 0.5
    for i in range(1, n):
        ha_open[i] = (ha_open[i - 1] + ha_close[i - 1]) * 0.5

    ha_high = np.maximum(highs, np.maximum(ha_open, ha_close))
    ha_low = np.minimum(lows, np.minimum(ha_open, ha_close))

    # 2. Double-smoothed HA source (ohlc4 of HA)
    src = (ha_open + ha_high + ha_low + ha_close) * 0.25

    # 3. True Range on HA candles + RMA ATR
    prev_hac = np.empty(n, dtype=np.float64)
    prev_hac[0] = ha_close[0]
    prev_hac[1:] = ha_close[:-1]
    tr = np.maximum(
        ha_high - ha_low,
        np.maximum(np.abs(ha_high - prev_hac), np.abs(ha_low - prev_hac)),
    )
    tr[0] = ha_high[0] - ha_low[0]

    atr = calc_rma(tr, atr_period)
    loss = atr * float(atr_mult)

    # 4. Trailing Stop (tstop) & Crossover Signals
    t_stop = np.empty(n, dtype=np.float64)
    t_stop[0] = src[0]
    signals = [None] * n

    for i in range(1, n):
        pt, ps, cs, cl = t_stop[i - 1], src[i - 1], src[i], loss[i]
        curr_t = step_tstop(pt, ps, cs, cl)
        t_stop[i] = curr_t

        if ps <= pt and cs > curr_t:
            signals[i] = "BUY"
        elif ps >= pt and cs < curr_t:
            signals[i] = "SELL"

    work["ha_open"] = ha_open
    work["ha_high"] = ha_high
    work["ha_low"] = ha_low
    work["ha_close"] = ha_close
    work["src"] = src
    work["tstop"] = t_stop
    work["signal"] = signals
    work["signal_gap"] = np.round(np.abs(src - t_stop), 2)
    return work


# ===============================================================================
# 3. SP BOT EXECUTION ENGINE (OPENALGO / SHOONYA)
# ===============================================================================

class SPBotStrategy:
    def __init__(self):
        self.client = api(api_key=API_KEY, host=API_HOST, ws_url=WS_URL)
        self.strategy_name = STRATEGY_NAME
        self.instrument = [{"exchange": EXCHANGE, "symbol": SYMBOL}]

        self.position = None        # "BUY" | "SELL" | None
        self.entry_price = 0.0
        self.stoploss_price = 0.0
        self.target_price = 0.0
        self.last_signal_bar_time = None

        self.ltp = None
        self.exit_in_progress = False
        self.order_lock = threading.Lock()
        self.running = True
        self.stop_event = threading.Event()

        print(
            f"[SP BOT] Initialized | Strategy={self.strategy_name} | "
            f"Symbol={EXCHANGE}:{SYMBOL} | TF={CANDLE_TIMEFRAME} | "
            f"Mult={ATR_MULTIPLIER} | Period={ATR_PERIOD} | AutoTrade={AUTO_TRADE}"
        )

    # -------------------------------------------------------------------------
    # WebSocket Live Tick Monitoring (SL / Target)
    # -------------------------------------------------------------------------
    def on_ltp_update(self, data):
        if data.get("type") != "market_data" or data.get("symbol") != SYMBOL:
            return
        try:
            self.ltp = float(data["data"]["ltp"])
        except (KeyError, TypeError, ValueError):
            return

        if not self.position or self.exit_in_progress or not AUTO_TRADE:
            return

        exit_reason = None
        if self.position == "BUY":
            if USE_TRAILING_SL_EXIT and self.stoploss_price > 0 and self.ltp <= self.stoploss_price:
                exit_reason = f"TRAILING SL HIT ({self.ltp} <= {self.stoploss_price:.2f})"
            elif USE_TARGET_EXIT and self.target_price > 0 and self.ltp >= self.target_price:
                exit_reason = f"TARGET HIT ({self.ltp} >= {self.target_price:.2f})"
        elif self.position == "SELL":
            if USE_TRAILING_SL_EXIT and self.stoploss_price > 0 and self.ltp >= self.stoploss_price:
                exit_reason = f"TRAILING SL HIT ({self.ltp} >= {self.stoploss_price:.2f})"
            elif USE_TARGET_EXIT and self.target_price > 0 and self.ltp <= self.target_price:
                exit_reason = f"TARGET HIT ({self.ltp} <= {self.target_price:.2f})"

        if exit_reason:
            self.exit_in_progress = True
            threading.Thread(target=self.place_exit_order, args=(exit_reason,), daemon=True).start()

    def websocket_thread(self):
        try:
            self.client.connect()
            self.client.subscribe_ltp(self.instrument, on_data_received=self.on_ltp_update)
            while not self.stop_event.is_set():
                time.sleep(1)
        except Exception as exc:
            print(f"[SP BOT][WS ERROR] {exc}")
        finally:
            try:
                self.client.unsubscribe_ltp(self.instrument)
                self.client.disconnect()
            except Exception:
                pass

    # -------------------------------------------------------------------------
    # Market Data & Signal Evaluation
    # -------------------------------------------------------------------------
    def fetch_candles(self) -> pd.DataFrame:
        end_dt = datetime.now()
        start_dt = end_dt - timedelta(days=LOOKBACK_DAYS)
        df = self.client.history(
            symbol=SYMBOL,
            exchange=EXCHANGE,
            interval=CANDLE_TIMEFRAME,
            start_date=start_dt.strftime("%Y-%m-%d"),
            end_date=end_dt.strftime("%Y-%m-%d"),
        )
        if df is None or not isinstance(df, pd.DataFrame) or df.empty:
            return pd.DataFrame()
        return df

    def evaluate_latest_closed_bar(self):
        raw_df = self.fetch_candles()
        if raw_df.empty or len(raw_df) < 5:
            return

        sp_df = compute_sp_bot_signals(raw_df, atr_mult=ATR_MULTIPLIER, atr_period=ATR_PERIOD)
        if sp_df.empty or len(sp_df) < 3:
            return

        # Use last closed candle (iloc[-2]) to prevent intra-bar repainting
        closed_bar = sp_df.iloc[-2]
        live_bar = sp_df.iloc[-1]
        bar_time = closed_bar.get("timestamp", sp_df.index[-2])
        sig = closed_bar["signal"]
        tstop_val = float(closed_bar["tstop"])
        close_val = float(closed_bar["close"])
        gap_val = float(live_bar["signal_gap"])

        # Keep trailing stop updated for open position
        if self.position == "BUY" and USE_TRAILING_SL_EXIT:
            self.stoploss_price = max(self.stoploss_price, tstop_val)
        elif self.position == "SELL" and USE_TRAILING_SL_EXIT:
            self.stoploss_price = min(self.stoploss_price, tstop_val) if self.stoploss_price > 0 else tstop_val

        # Print breakout / alert gap warning
        if gap_val <= ALERT_GAP:
            print(f"[SP BOT][ALERT] {SYMBOL} Signal Gap={gap_val} <= {ALERT_GAP} | Live tStop={live_bar['tstop']:.2f}")

        if not sig or bar_time == self.last_signal_bar_time:
            return

        self.last_signal_bar_time = bar_time
        is_buy = sig == "BUY"
        tgt_val = calc_target(close_val, tstop_val, is_buy=is_buy, target_mult=TARGET_MULT)
        print(
            f"[SP BOT][SIGNAL] {sig} on {EXCHANGE}:{SYMBOL} ({CANDLE_TIMEFRAME}) | "
            f"Close={close_val:.2f} | tStop={tstop_val:.2f} | Target={tgt_val:.2f}"
        )

        if not AUTO_TRADE:
            return

        allowed = (
            (sig == "BUY" and TRADE_DIRECTION in ("LONG", "BOTH"))
            or (sig == "SELL" and TRADE_DIRECTION in ("SHORT", "BOTH"))
        )

        # Reverse or exit existing opposite position first
        if self.position and self.position != sig:
            self.place_exit_order(f"REVERSE SIGNAL -> {sig}")

        if allowed and self.position is None:
            self.place_entry_order(sig, close_val, tstop_val, tgt_val)

    # -------------------------------------------------------------------------
    # Order Execution
    # -------------------------------------------------------------------------
    def place_entry_order(self, signal_type: str, ref_price: float, sl_price: float, tgt_price: float):
        with self.order_lock:
            try:
                resp = self.client.placeorder(
                    strategy=self.strategy_name,
                    symbol=SYMBOL,
                    exchange=EXCHANGE,
                    action=signal_type,
                    quantity=QUANTITY,
                    price_type="MARKET",
                    product=PRODUCT,
                )
                print(f"[SP BOT][ORDER] Entry {signal_type} response: {resp}")
                if isinstance(resp, dict) and resp.get("status") == "success":
                    self.position = signal_type
                    self.entry_price = self.ltp or ref_price
                    self.stoploss_price = sl_price
                    self.target_price = tgt_price
            except Exception as exc:
                print(f"[SP BOT][ORDER ERROR] Entry failed: {exc}")

    def place_exit_order(self, reason: str = "Manual"):
        with self.order_lock:
            if not self.position:
                self.exit_in_progress = False
                return
            exit_action = "SELL" if self.position == "BUY" else "BUY"
            try:
                resp = self.client.placeorder(
                    strategy=self.strategy_name,
                    symbol=SYMBOL,
                    exchange=EXCHANGE,
                    action=exit_action,
                    quantity=QUANTITY,
                    price_type="MARKET",
                    product=PRODUCT,
                )
                print(f"[SP BOT][EXIT] {reason} | {exit_action} response: {resp}")
                self.position = None
                self.entry_price = 0.0
                self.stoploss_price = 0.0
                self.target_price = 0.0
            except Exception as exc:
                print(f"[SP BOT][EXIT ERROR] {exc}")
            finally:
                self.exit_in_progress = False

    # -------------------------------------------------------------------------
    # Main Loop & Graceful Shutdown
    # -------------------------------------------------------------------------
    def stop(self, *_args):
        if not self.running:
            return
        print("\n[SP BOT] Shutting down...")
        self.running = False
        self.stop_event.set()
        if self.position and AUTO_TRADE:
            self.place_exit_order("Bot Shutdown")

    def run(self):
        signal.signal(signal.SIGINT, self.stop)
        signal.signal(signal.SIGTERM, self.stop)

        ws_thread = threading.Thread(target=self.websocket_thread, daemon=True)
        ws_thread.start()
        time.sleep(2)

        while self.running:
            try:
                self.evaluate_latest_closed_bar()
            except Exception as exc:
                print(f"[SP BOT][LOOP ERROR] {exc}")
            self.stop_event.wait(SIGNAL_CHECK_INTERVAL)


if __name__ == "__main__":
    bot = SPBotStrategy()
    bot.run()
