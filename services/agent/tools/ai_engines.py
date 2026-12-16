"""AgentPanel toolkit for Kronos AI forecasting, MWS-Ultron analysis, and Sandbox-only AI orders."""

from __future__ import annotations

from services.agent.tools.base import OpenAlgoToolkit
from services.ai_engines.kronos_forecast_service import forecast_next_candle
from services.ai_engines.ultron_analysis_service import analyze_symbol
from services.sandbox_service import sandbox_place_order


class AIEnginesToolkit(OpenAlgoToolkit):
    """Expose Kronos next-candle forecast, MWS-Ultron analysis, and sandbox-only AI order placement."""

    def __init__(self, context):
        super().__init__(
            context,
            name="ai_engines",
            tools=[
                self.kronos_forecast,
                self.ultron_analysis,
                self.ai_sandbox_order,
            ],
            requires_confirmation_tools=["ai_sandbox_order"],
        )

    def kronos_forecast(
        self,
        symbol: str,
        exchange: str = "NSE",
        interval: str = "5m",
        lookback_days: int = 15,
    ) -> str:
        """Predict next-candle direction and high/low/close range using Kronos on Fyers+Shoonya OHLCV.

        Args:
            symbol: OpenAlgo symbol, for example ``RELIANCE`` or ``NIFTY``.
            exchange: Exchange code. One of NSE, BSE, NFO, BFO, MCX, NSE_INDEX, BSE_INDEX.
            interval: Candle interval. One of 1m, 3m, 5m, 15m, 30m, 1h, D.
            lookback_days: Days of historical candles to feed the model (default 15).

        Returns:
            JSON with predicted_close, predicted_high, predicted_low, direction, and confidence.
        """
        result = forecast_next_candle(
            symbol=symbol,
            exchange=exchange,
            interval=interval,
            lookback_days=lookback_days,
        )
        return self.to_json(result)

    def ultron_analysis(
        self,
        symbol: str,
        exchange: str = "NSE",
        interval: str = "15m",
        lookback_days: int = 30,
        include_news: bool = True,
    ) -> str:
        """Run MWS-Ultron + Smart Money Concepts (SMC) + News + Research analysis for a symbol.

        Args:
            symbol: OpenAlgo symbol, for example ``HDFCBANK`` or ``BANKNIFTY``.
            exchange: Exchange code. One of NSE, BSE, NFO, BFO, MCX, NSE_INDEX, BSE_INDEX.
            interval: Candle interval. One of 5m, 15m, 30m, 1h, D.
            lookback_days: Days of historical candles to analyze (default 30).
            include_news: Whether to include tagged India market news headlines.

        Returns:
            JSON with trend, score (-5 to +5), EMA20/50, RSI, untouched FVGs, and news.
        """
        result = analyze_symbol(
            symbol=symbol,
            exchange=exchange,
            interval=interval,
            lookback_days=lookback_days,
            include_news=include_news,
        )
        return self.to_json(result)

    def ai_sandbox_order(
        self,
        symbol: str,
        exchange: str,
        action: str,
        quantity: int,
        product: str = "MIS",
        pricetype: str = "MARKET",
        price: float = 0.0,
    ) -> str:
        """Place an AI-triggered paper order strictly in Sandbox/Analyzer mode (never live Shoonya).

        Args:
            symbol: OpenAlgo trading symbol, for example ``RELIANCE``.
            exchange: Exchange code. One of NSE, BSE, NFO, BFO, MCX.
            action: Order side. One of BUY or SELL.
            quantity: Order quantity in shares or units.
            product: Product type. One of MIS, CNC, NRML.
            pricetype: Order price type. One of MARKET, LIMIT.
            price: Limit price when pricetype is LIMIT (0.0 for MARKET).

        Returns:
            JSON result from the OpenAlgo Sandbox execution engine.
        """
        payload = {
            "apikey": self.api_key,
            "strategy": "AI_ENGINE_SANDBOX",
            "symbol": symbol.upper(),
            "exchange": exchange.upper(),
            "action": action.upper(),
            "quantity": int(quantity),
            "product": product.upper(),
            "pricetype": pricetype.upper(),
            "price": float(price),
            "trigger_price": 0.0,
            "disclosed_quantity": 0,
        }
        ok, resp, status_code = sandbox_place_order(
            order_data=payload,
            api_key=self.api_key,
            original_data=payload,
        )
        return self.to_json(
            {
                "sandbox_only": True,
                "http_status": status_code,
                "ok": ok,
                "response": resp,
            }
        )
