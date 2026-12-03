"""Dynamic HTTP response compression and Server-Timing instrumentation.

Compresses compressible dynamic responses (JSON, text, SVG, JavaScript) with gzip
when the client advertises ``Accept-Encoding: gzip``, and attaches a lightweight
``Server-Timing`` header on API routes so slow backend handlers are immediately
visible in browser DevTools.
"""

from __future__ import annotations

import gzip
import time

from flask import Flask, g, request

_COMPRESSIBLE_MIMETYPES = frozenset(
    {
        "application/json",
        "application/javascript",
        "text/javascript",
        "text/plain",
        "text/csv",
        "text/html",
        "text/css",
        "image/svg+xml",
    }
)

_MIN_COMPRESS_BYTES = 1024
_GZIP_LEVEL = 6


def _accepts_gzip(header: str) -> bool:
    """Return True if the Accept-Encoding header permits gzip."""
    for part in header.split(","):
        token, _, params = part.strip().partition(";")
        if token.strip().lower() != "gzip":
            continue
        for param in params.split(";"):
            key, _, value = param.partition("=")
            if key.strip().lower() == "q":
                try:
                    return float(value.strip()) > 0
                except ValueError:
                    return True
        return True
    return False


def _append_vary_accept_encoding(response) -> None:
    """Ensure ``Accept-Encoding`` is present in the ``Vary`` header."""
    existing = response.headers.get("Vary", "")
    tokens = [t.strip() for t in existing.split(",") if t.strip()]
    if not any(t.lower() == "accept-encoding" for t in tokens):
        tokens.append("Accept-Encoding")
        response.headers["Vary"] = ", ".join(tokens)


def register_response_optimizations(app: Flask) -> None:
    """Register Server-Timing and dynamic gzip compression hooks on ``app``."""

    @app.before_request
    def _start_request_timer():
        if request.path.startswith(("/api/", "/search/api/")):
            g._oa_req_start = time.perf_counter()

    @app.after_request
    def _optimize_response(response):
        # 1. Server-Timing header for API routes
        start = getattr(g, "_oa_req_start", None)
        if start is not None:
            dur_ms = (time.perf_counter() - start) * 1000.0
            existing_timing = response.headers.get("Server-Timing")
            metric = f"app;dur={dur_ms:.1f}"
            response.headers["Server-Timing"] = (
                f"{existing_timing}, {metric}" if existing_timing else metric
            )

        # 2. Gzip dynamic compressible responses >= 1024 bytes
        if (
            response.direct_passthrough
            or response.status_code < 200
            or response.status_code >= 300
            or "Content-Encoding" in response.headers
            or request.method == "HEAD"
        ):
            return response

        mimetype = (response.mimetype or "").lower()
        if mimetype not in _COMPRESSIBLE_MIMETYPES:
            return response

        accept_encoding = request.headers.get("Accept-Encoding", "")
        if not _accepts_gzip(accept_encoding):
            return response

        data = response.get_data()
        if len(data) < _MIN_COMPRESS_BYTES:
            return response

        compressed = gzip.compress(data, compresslevel=_GZIP_LEVEL)
        if len(compressed) >= len(data):
            return response

        response.set_data(compressed)
        response.headers["Content-Encoding"] = "gzip"
        response.headers["Content-Length"] = str(len(compressed))
        _append_vary_accept_encoding(response)
        return response
