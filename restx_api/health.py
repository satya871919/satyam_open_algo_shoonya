from flask import jsonify, make_response
from flask_restx import Namespace, Resource

from services.hybrid_data_router import get_dual_broker_status
from utils.health_monitor import get_cached_health_status
from utils.logging import get_logger

api = Namespace("health", description="Dual-broker and platform health status")
logger = get_logger(__name__)


@api.route("/", strict_slashes=False)
class Health(Resource):
    def get(self):
        """Return platform health along with Fyers Data and Shoonya Live status."""
        try:
            health = get_cached_health_status()
            dual = get_dual_broker_status()
            payload = {
                "status": health.get("status", "pass"),
                "serviceId": "openalgo",
                "fyers_data": dual["fyers_data"],
                "fyers_quota": dual["fyers_quota"],
                "flattrade_data": dual["flattrade_data"],
                "shoonya_live": dual["shoonya_live"],
                "brokers": {
                    "fyers": dual["fyers"],
                    "flattrade": dual["flattrade"],
                    "shoonya": dual["shoonya"],
                },
            }
            return make_response(jsonify(payload), 200)
        except Exception as exc:
            logger.exception(f"Unexpected error in /api/v1/health: {exc}")
            return make_response(
                jsonify({"status": "fail", "message": str(exc)}),
                500,
            )
