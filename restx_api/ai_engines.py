import re
from flask import jsonify, make_response, request
from flask_restx import Namespace, Resource

from database.auth_db import get_first_available_api_key
from services.ai_engines.kronos_forecast_service import forecast_next_candle
from services.sandbox_service import sandbox_place_order
from utils.logging import get_logger

api = Namespace("ai", description="Kronos AI chart overlay endpoints")
logger = get_logger(__name__)


@api.route("/overlay", strict_slashes=False)
class ChartAIOverlayResource(Resource):
    def get(self):
        """Return Kronos forecast."""
        symbol = (request.args.get("symbol") or "NIFTY").strip().upper()
        exchange = (request.args.get("exchange") or "NSE_INDEX").strip().upper()
        interval = (request.args.get("interval") or "5m").strip()

        try:
            kronos = forecast_next_candle(
                symbol=symbol,
                exchange=exchange,
                interval=interval,
                lookback_days=15,
            )
            return make_response(
                jsonify(
                    {
                        "status": "success",
                        "symbol": symbol,
                        "exchange": exchange,
                        "interval": interval,
                        "kronos": kronos,
                    }
                ),
                200,
            )
        except Exception as exc:
            logger.exception(f"Unexpected error in /api/v1/ai/overlay: {exc}")
            return make_response(
                jsonify({"status": "error", "message": str(exc)}),
                500,
            )


@api.route("/command", strict_slashes=False)
class AICommandResource(Resource):
    def post(self):
        """Execute a voice or text command against Kronos or Sandbox."""
        body = request.get_json(silent=True) or {}
        text = str(body.get("command") or "").strip()
        default_sym = str(body.get("symbol") or "NIFTY").strip().upper()
        default_exch = str(body.get("exchange") or "NSE_INDEX").strip().upper()
        default_tf = str(body.get("interval") or "5m").strip()

        if not text:
            return make_response(jsonify({"status": "error", "message": "Empty command"}), 400)

        lower = text.lower()
        tf_match = re.search(r"\b(1m|3m|5m|15m|30m|1h|60m|1d|d)\b", lower)
        interval = tf_match.group(1) if tf_match else default_tf
        if interval == "d":
            interval = "D"

        # Detect sandbox order command: e.g., "buy 1 RELIANCE sandbox"
        order_match = re.search(
            r"\b(buy|sell)\s+(\d+)\s+([a-zA-Z0-9_-]+)",
            text,
            re.IGNORECASE,
        )
        if order_match and ("sandbox" in lower or "paper" in lower or "order" in lower):
            action = order_match.group(1).upper()
            qty = int(order_match.group(2))
            sym = order_match.group(3).upper()
            exch = "NSE_INDEX" if sym in ("NIFTY", "BANKNIFTY", "FINNIFTY") else "NSE"
            api_key = get_first_available_api_key() or ""
            payload = {
                "apikey": api_key,
                "strategy": "AI_VOICE_SANDBOX",
                "symbol": sym,
                "exchange": exch,
                "action": action,
                "quantity": qty,
                "product": "MIS",
                "pricetype": "MARKET",
                "price": 0.0,
                "trigger_price": 0.0,
                "disclosed_quantity": 0,
            }
            ok, resp, code = sandbox_place_order(
                order_data=payload,
                api_key=api_key,
                original_data=payload,
            )
            return make_response(
                jsonify(
                    {
                        "status": "success" if ok else "error",
                        "kind": "sandbox_order",
                        "summary": f"Sandbox {action} {qty} {sym} ({'Placed' if ok else 'Failed'})",
                        "response": resp,
                    }
                ),
                code if ok else 400,
            )

        # Extract symbol: prefer known indices/stocks, otherwise fall back to active chart symbol
        skip = {
            "HI", "HELLO", "HEY", "BHAI", "SIR", "PLEASE", "PLS",
            "ANALYZE", "ANALYSIS", "ULTRON", "KRONOS", "FORECAST", "PREDICT",
            "NEWS", "CHECK", "SHOW", "TELL", "ME", "OF", "FOR", "ON", "THE", "IN", "TO",
            "MUJHE", "MERI", "MERE", "PAR", "PE", "KA", "KI", "KE", "KO", "MEIN", "SE",
            "BATAO", "BATA", "KARO", "KAR", "DO", "DE", "DIKHAO", "CHAHIYE",
            "AUR", "OUR", "YE", "WO", "KYA", "HAI", "HO", "GAYA",
            "CHART", "TREND", "SCORE", "SMC", "FVG", "FVGS", "ORDER", "ODER",
            "BLOCK", "BLOCKS", "DRAW", "DRO", "LEVEL", "LEVELS", "AND", "OR",
            "1M", "3M", "5M", "15M", "30M", "1H", "60M", "1D", "D",
        }
        known_indices = {"NIFTY", "BANKNIFTY", "SENSEX", "FINNIFTY", "MIDCPNIFTY", "INDIAVIX"}
        raw_tokens = [t.upper() for t in re.findall(r"[A-Za-z0-9_-]+", text)]
        candidates = [t for t in raw_tokens if t not in skip and len(t) >= 2]

        sym = default_sym
        for t in candidates:
            if t in known_indices:
                sym = t
                break
        else:
            # Check against master symbol DB or fallback to first candidate only if valid
            from database.token_db import get_token

            for t in candidates:
                if get_token(t, "NSE") is not None or get_token(t, "NFO") is not None:
                    sym = t
                    break

        exch = (
            "BSE_INDEX"
            if sym == "SENSEX"
            else ("NSE_INDEX" if sym in known_indices else ("NSE" if sym != default_sym else default_exch))
        )

        kronos = forecast_next_candle(sym, exch, interval, 15)

        # Build chart drawing commands when user asks to draw Levels or Clear
        from services.agent import chart_contract as cc

        chart_commands: list[dict] = []
        if "clear" in lower or "hatao" in lower or "remove" in lower:
            chart_commands.append(cc.clear())
        else:
            wants_levels = "level" in lower or "kronos" in lower or "forecast" in lower or "target" in lower
            if wants_levels and kronos.get("status") == "success":
                lvl_shapes: list[dict] = []
                for key, lbl, tone in (
                    ("predicted_high", "Kronos High", "bearish"),
                    ("predicted_close", "Kronos Pred", "neutral"),
                    ("predicted_low", "Kronos Low", "bullish"),
                ):
                    val = kronos.get(key)
                    if val is not None:
                        lv = cc.level(val, label=lbl, tone=tone)
                        if lv:
                            lvl_shapes.append(lv)
                if lvl_shapes:
                    chart_commands.append(cc.draw(cc.GROUP_LEVELS, lvl_shapes))

        drawn_note = f" Drawn {len(chart_commands)} group(s) on chart." if chart_commands else ""
        summary = (
            f"{sym} ({interval}): Kronos {kronos.get('direction', 'N/A')} "
            f"(pred {kronos.get('predicted_close', '-')}).{drawn_note}"
        )
        return make_response(
            jsonify(
                {
                    "status": "success",
                    "kind": "analysis",
                    "symbol": sym,
                    "exchange": exch,
                    "interval": interval,
                    "summary": summary,
                    "chart_commands": chart_commands,
                    "kronos": kronos,
                }
            ),
            200,
        )
