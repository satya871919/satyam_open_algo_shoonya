"""Pure-Python / NumPy Black-76 pricing, Greeks, and IV fallback.

Provides drop-in parity with ``opengreeks.black76`` when the compiled Rust
extension (``_opengreeks.pyd``) is missing or blocked by OS policies such as
Windows Application Control.

Conventions match ``opengreeks.black76`` exactly:
- ``flag`` is ``'c'`` for call or ``'p'`` for put.
- ``vega`` is scaled by ``0.01`` (price change per 1% IV move).
- ``theta`` is scaled by ``1 / 365.0`` (per calendar day).
- ``rho`` is scaled by ``0.01`` (price change per 1% rate move).
- ``implied_volatility(price, F, K, r, t, flag)`` matches the argument order
  of ``opengreeks.black76.implied_volatility``.
"""

from __future__ import annotations

import math
import sys
import threading

import numpy as np

from utils.logging import get_logger

logger = get_logger(__name__)

_SQRT_2 = math.sqrt(2.0)
_SQRT_2PI = math.sqrt(2.0 * math.pi)
_INV_SQRT_2PI = 1.0 / _SQRT_2PI
_MIN_VOL = 1e-6
_MAX_VOL = 10.0

_load_lock = threading.Lock()
_cached_black76 = None
_warned_fallback = False


def _norm_cdf(x: float) -> float:
    return 0.5 * math.erfc(-x / _SQRT_2)


def _norm_pdf(x: float) -> float:
    return _INV_SQRT_2PI * math.exp(-0.5 * x * x)


def _d1_d2(F: float, K: float, t: float, sigma: float) -> tuple[float, float]:
    sqrt_t = math.sqrt(t)
    sig_sqrt_t = sigma * sqrt_t
    d1 = (math.log(F / K) + 0.5 * sigma * sigma * t) / sig_sqrt_t
    return d1, d1 - sig_sqrt_t


def black(flag: str, F: float, K: float, t: float, r: float, sigma: float) -> float:
    """Black-76 option price."""
    if F <= 0.0 or K <= 0.0 or t <= 0.0 or sigma <= 0.0:
        disc = math.exp(-r * max(t, 0.0))
        return disc * max(F - K, 0.0) if flag == "c" else disc * max(K - F, 0.0)
    disc = math.exp(-r * t)
    d1, d2 = _d1_d2(F, K, t, sigma)
    if flag == "c":
        return disc * (F * _norm_cdf(d1) - K * _norm_cdf(d2))
    return disc * (K * _norm_cdf(-d2) - F * _norm_cdf(-d1))


def delta(flag: str, F: float, K: float, t: float, r: float, sigma: float) -> float:
    """Black-76 delta."""
    if F <= 0.0 or K <= 0.0 or t <= 0.0 or sigma <= 0.0:
        return 0.0
    disc = math.exp(-r * t)
    d1, _ = _d1_d2(F, K, t, sigma)
    return disc * _norm_cdf(d1) if flag == "c" else -disc * _norm_cdf(-d1)


def gamma(flag: str, F: float, K: float, t: float, r: float, sigma: float) -> float:
    """Black-76 gamma."""
    if F <= 0.0 or K <= 0.0 or t <= 0.0 or sigma <= 0.0:
        return 0.0
    disc = math.exp(-r * t)
    d1, _ = _d1_d2(F, K, t, sigma)
    return disc * _norm_pdf(d1) / (F * sigma * math.sqrt(t))


def vega(flag: str, F: float, K: float, t: float, r: float, sigma: float) -> float:
    """Black-76 vega per 1% change in implied volatility."""
    if F <= 0.0 or K <= 0.0 or t <= 0.0 or sigma <= 0.0:
        return 0.0
    disc = math.exp(-r * t)
    d1, _ = _d1_d2(F, K, t, sigma)
    return disc * F * math.sqrt(t) * _norm_pdf(d1) * 0.01


def theta(flag: str, F: float, K: float, t: float, r: float, sigma: float) -> float:
    """Black-76 theta per calendar day."""
    if F <= 0.0 or K <= 0.0 or t <= 0.0 or sigma <= 0.0:
        return 0.0
    disc = math.exp(-r * t)
    sqrt_t = math.sqrt(t)
    d1, d2 = _d1_d2(F, K, t, sigma)
    term1 = -disc * F * _norm_pdf(d1) * sigma / (2.0 * sqrt_t)
    if flag == "c":
        annual = term1 + r * disc * (F * _norm_cdf(d1) - K * _norm_cdf(d2))
    else:
        annual = term1 + r * disc * (K * _norm_cdf(-d2) - F * _norm_cdf(-d1))
    return annual / 365.0


def rho(flag: str, F: float, K: float, t: float, r: float, sigma: float) -> float:
    """Black-76 rho per 1% change in interest rate."""
    if F <= 0.0 or K <= 0.0 or t <= 0.0 or sigma <= 0.0:
        return 0.0
    return -t * black(flag, F, K, t, r, sigma) * 0.01


def implied_volatility(
    price: float, F: float, K: float, r: float, t: float, flag: str
) -> float:
    """Solve Black-76 implied volatility via safeguarded Newton-Raphson / bisection."""
    if price <= 0.0 or F <= 0.0 or K <= 0.0 or t <= 0.0:
        raise ValueError("Inputs must be positive for IV calculation")

    disc = math.exp(-r * t)
    intrinsic = disc * max(F - K, 0.0) if flag == "c" else disc * max(K - F, 0.0)
    upper = disc * F if flag == "c" else disc * K

    if price <= intrinsic or price >= upper:
        raise ValueError("Option price is outside arbitrage bounds")

    lo, hi = _MIN_VOL, _MAX_VOL
    p_lo = black(flag, F, K, t, r, lo) - price
    p_hi = black(flag, F, K, t, r, hi) - price
    if p_lo > 0.0 or p_hi < 0.0:
        raise ValueError("Implied volatility is outside solver bracket")

    # Initial guess near Brenner-Subrahmanyam approximation, clamped to bracket
    sigma = max(lo, min(hi, math.sqrt(2.0 * math.pi / t) * (price / max(F * disc, 1e-12))))
    if not math.isfinite(sigma):
        sigma = 0.25

    sqrt_t = math.sqrt(t)
    for _ in range(100):
        diff = black(flag, F, K, t, r, sigma) - price
        if abs(diff) < 1e-10:
            return sigma
        if diff < 0.0:
            lo = sigma
        else:
            hi = sigma
        if hi - lo < 1e-10:
            return 0.5 * (lo + hi)

        d1, _ = _d1_d2(F, K, t, sigma)
        raw_vega = disc * F * sqrt_t * _norm_pdf(d1)
        if raw_vega > 1e-12:
            nxt = sigma - diff / raw_vega
            if lo < nxt < hi:
                sigma = nxt
                continue
        sigma = 0.5 * (lo + hi)

    return 0.5 * (lo + hi)


def _norm_cdf_array(x: np.ndarray) -> np.ndarray:
    return 0.5 * (1.0 + np.vectorize(math.erf, otypes=[float])(x / _SQRT_2))


def black_array(
    flag: str,
    F_arr: np.ndarray,
    K_arr: np.ndarray,
    t_arr: np.ndarray,
    r_scalar: float,
    sigma_arr: np.ndarray,
) -> np.ndarray:
    F = np.asarray(F_arr, dtype=float)
    K = np.asarray(K_arr, dtype=float)
    t = np.asarray(t_arr, dtype=float)
    s = np.asarray(sigma_arr, dtype=float)
    return np.array(
        [black(flag, float(fi), float(ki), float(ti), float(r_scalar), float(si)) for fi, ki, ti, si in zip(F, K, t, s, strict=False)],
        dtype=float,
    )


def implied_volatility_array(
    price_arr: np.ndarray,
    F_arr: np.ndarray,
    K_arr: np.ndarray,
    r_scalar: float,
    t_arr: np.ndarray,
    flag: str,
) -> np.ndarray:
    P = np.asarray(price_arr, dtype=float)
    F = np.asarray(F_arr, dtype=float)
    K = np.asarray(K_arr, dtype=float)
    t = np.asarray(t_arr, dtype=float)
    out = np.full(P.shape, np.nan, dtype=float)
    for idx in range(P.size):
        try:
            out[idx] = implied_volatility(
                float(P[idx]), float(F[idx]), float(K[idx]), float(r_scalar), float(t[idx]), flag
            )
        except Exception:
            out[idx] = np.nan
    return out


def delta_array(
    flag: str,
    F_arr: np.ndarray,
    K_arr: np.ndarray,
    t_arr: np.ndarray,
    r_scalar: float,
    sigma_arr: np.ndarray,
) -> np.ndarray:
    F = np.asarray(F_arr, dtype=float)
    K = np.asarray(K_arr, dtype=float)
    t = np.asarray(t_arr, dtype=float)
    s = np.asarray(sigma_arr, dtype=float)
    return np.array(
        [delta(flag, float(fi), float(ki), float(ti), float(r_scalar), float(si)) for fi, ki, ti, si in zip(F, K, t, s, strict=False)],
        dtype=float,
    )


def gamma_array(
    flag: str,
    F_arr: np.ndarray,
    K_arr: np.ndarray,
    t_arr: np.ndarray,
    r_scalar: float,
    sigma_arr: np.ndarray,
) -> np.ndarray:
    F = np.asarray(F_arr, dtype=float)
    K = np.asarray(K_arr, dtype=float)
    t = np.asarray(t_arr, dtype=float)
    s = np.asarray(sigma_arr, dtype=float)
    return np.array(
        [gamma(flag, float(fi), float(ki), float(ti), float(r_scalar), float(si)) for fi, ki, ti, si in zip(F, K, t, s, strict=False)],
        dtype=float,
    )


def vega_array(
    flag: str,
    F_arr: np.ndarray,
    K_arr: np.ndarray,
    t_arr: np.ndarray,
    r_scalar: float,
    sigma_arr: np.ndarray,
) -> np.ndarray:
    F = np.asarray(F_arr, dtype=float)
    K = np.asarray(K_arr, dtype=float)
    t = np.asarray(t_arr, dtype=float)
    s = np.asarray(sigma_arr, dtype=float)
    return np.array(
        [vega(flag, float(fi), float(ki), float(ti), float(r_scalar), float(si)) for fi, ki, ti, si in zip(F, K, t, s, strict=False)],
        dtype=float,
    )


def theta_array(
    flag: str,
    F_arr: np.ndarray,
    K_arr: np.ndarray,
    t_arr: np.ndarray,
    r_scalar: float,
    sigma_arr: np.ndarray,
) -> np.ndarray:
    F = np.asarray(F_arr, dtype=float)
    K = np.asarray(K_arr, dtype=float)
    t = np.asarray(t_arr, dtype=float)
    s = np.asarray(sigma_arr, dtype=float)
    return np.array(
        [theta(flag, float(fi), float(ki), float(ti), float(r_scalar), float(si)) for fi, ki, ti, si in zip(F, K, t, s, strict=False)],
        dtype=float,
    )


def rho_array(
    flag: str,
    F_arr: np.ndarray,
    K_arr: np.ndarray,
    t_arr: np.ndarray,
    r_scalar: float,
    sigma_arr: np.ndarray,
) -> np.ndarray:
    F = np.asarray(F_arr, dtype=float)
    K = np.asarray(K_arr, dtype=float)
    t = np.asarray(t_arr, dtype=float)
    s = np.asarray(sigma_arr, dtype=float)
    return np.array(
        [rho(flag, float(fi), float(ki), float(ti), float(r_scalar), float(si)) for fi, ki, ti, si in zip(F, K, t, s, strict=False)],
        dtype=float,
    )


def get_black76():
    """Return ``opengreeks.black76`` when available, else this pure-Python fallback."""
    global _cached_black76, _warned_fallback
    if _cached_black76 is not None:
        return _cached_black76
    with _load_lock:
        if _cached_black76 is not None:
            return _cached_black76
        try:
            from opengreeks import black76

            _cached_black76 = black76
            return _cached_black76
        except (ImportError, OSError) as exc:
            if not _warned_fallback:
                _warned_fallback = True
                logger.warning(
                    "opengreeks native module unavailable (%s); using pure-Python Black-76 fallback.",
                    exc,
                )
            _cached_black76 = sys.modules[__name__]
            return _cached_black76
