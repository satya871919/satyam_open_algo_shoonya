"""SP Screener Blueprint — Heikin-Ashi + ATR Trailing Stop (SP BOT) Screener API."""

from __future__ import annotations

from flask import Blueprint, jsonify, request

from limiter import limiter
from utils.logging import get_logger
from utils.session import check_session_validity

logger = get_logger(__name__)

sp_screener_bp = Blueprint("sp_screener_bp", __name__)


@sp_screener_bp.route("/api/sp-screener/scan", methods=["GET"])
@limiter.limit("60/minute")
@check_session_validity
def api_sp_scan():
    from services.sp_screener_service import scan_universe

    universe = request.args.get("universe", "banknifty_stocks")
    tf = request.args.get("tf", "5m")
    force = request.args.get("force", "0") == "1"
    with_quotes = request.args.get("quotes", "1") != "0"
    atr_mult = request.args.get("atr_mult", type=float)
    atr_period = request.args.get("atr_period", type=float)
    target_mult = request.args.get("target_mult", type=float)
    try:
        return jsonify(
            scan_universe(
                universe=universe,
                tf=tf,
                force=force,
                with_quotes=with_quotes,
                atr_mult=atr_mult,
                atr_period=atr_period,
                target_mult=target_mult,
            )
        )
    except Exception as exc:
        logger.exception("SP Screener scan error: %s", exc)
        return jsonify({"error": str(exc)}), 500


@sp_screener_bp.route("/api/sp-screener/alerts/toggle", methods=["POST"])
@limiter.limit("30/minute")
@check_session_validity
def api_sp_alerts_toggle():
    from services.sp_screener_service import alerts_enabled, set_alerts_enabled

    body = request.get_json(silent=True) or {}
    enabled = bool(body.get("enabled", not alerts_enabled()))
    return jsonify({"alerts_enabled": set_alerts_enabled(enabled)})


@sp_screener_bp.route("/api/sp-screener/alerts/test", methods=["POST"])
@limiter.limit("15/minute")
@check_session_validity
def api_sp_alerts_test():
    from services.sp_screener_service import send_test_alert

    return jsonify(send_test_alert())
