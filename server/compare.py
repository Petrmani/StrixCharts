"""Compare mode: one instrument of each provider, side by side. Each side is fetched from its own exchange on its own
and sent as it is; the browser only lines them up in time for the chart (performance and divergence are computed
where both sides have a candle). Nothing is merged, filled in or carried over from one provider to the other.

Values an exchange does not give are reported as missing with the reason ("na"), never as zero.
"""
from __future__ import annotations

import asyncio
import statistics
import time

from .instruments import Instrument
from .providers import PROVIDERS

TIMEFRAMES = {"1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000}
MAX_BARS = 5000
_cache: dict[tuple, tuple[float, dict]] = {}


def max_span(tf: str) -> int:
    return TIMEFRAMES[tf] * MAX_BARS


async def series(inst: Instrument, tf: str, t0: int, t1: int) -> dict:
    """Candles, funding and open interest of one instrument from its own exchange."""
    key = (inst.key, tf, t0, t1)
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < 30:
        return hit[1]
    p = PROVIDERS[inst.provider]
    candles, fund, oi = await asyncio.gather(p.compare_candles(inst.symbol, tf, t0, t1), p.funding(inst.symbol, t0, t1),
                                             p.open_interest(inst.symbol, tf, t0, t1), return_exceptions=True)
    if isinstance(candles, BaseException):
        raise candles
    known = lambda attr: bool(candles) and all(getattr(c, attr) is not None for c in candles)  # noqa: E731
    out = {
        "symbol": inst.key, "venue": inst.venue, "tf": tf,
        "candles": {
            "t": [c.t // 1000 for c in candles], "o": [float(c.o) for c in candles], "h": [float(c.h) for c in candles],
            "l": [float(c.l) for c in candles], "c": [float(c.c) for c in candles],
            "v": [float(c.volume) for c in candles],
            "bv": [float(c.buy_volume) for c in candles] if known("buy_volume") else None,
            "n": [c.trades for c in candles] if known("trades") else None,
        },
        "funding": _funding(fund, inst),
        "oi": _oi(oi, inst),
    }
    _cache[key] = (time.monotonic(), out)
    if len(_cache) > 64:
        _cache.pop(next(iter(_cache)))
    return out


def _funding(fund, inst: Instrument) -> dict:
    if isinstance(fund, BaseException):
        return {"na": f"{inst.venue} did not answer for funding ({type(fund).__name__})"}
    if not fund:
        return {"na": f"{inst.venue} has no funding payments in this range"}
    gaps = [(b - a) / 3_600_000 for (a, _), (b, _) in zip(fund, fund[1:])]
    interval = max(1.0, round(statistics.median(gaps))) if gaps else 8.0
    # (rates per hour, so an hourly exchange and an 8-hourly one compare)
    return {"t": [t // 1000 for t, _ in fund], "rate_h": [r / interval for _, r in fund], "interval_h": interval}


def _oi(oi, inst: Instrument) -> dict:
    if isinstance(oi, BaseException):
        return {"na": f"{inst.venue} did not answer for open interest ({type(oi).__name__})"}
    rows, note = oi
    if not rows:
        return {"na": note or f"{inst.venue} has no open interest in this range"}
    return {"t": [t // 1000 for t, _ in rows], "usd": [v for _, v in rows], "note": note}
