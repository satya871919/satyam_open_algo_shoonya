"""AgentPanel toolkit for Sandbox-only AI paper order placement."""

from __future__ import annotations

from services.agent.tools.base import OpenAlgoToolkit
from services.sandbox_service import sandbox_place_order


class AIEnginesToolkit(OpenAlgoToolkit):
    """Expose sandbox-only AI paper order placement."""

    def __init__(self, context):
        super().__init__(
            context,
            name="ai_engines",
            tools=[
                self.ai_sandbox_order,
            ],
            requires_confirmation_tools=["ai_sandbox_order"],
        )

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
