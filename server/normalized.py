"""Provider-neutral market data: what every provider's data is turned into before the rest of the app sees it.

Trades (a polars frame, in exchange order) — see TRADE_SCHEMA:
    ts           Int64    trade time, epoch milliseconds
    price        Float64  price
    qty          Float64  base quantity
    buyer_maker  Boolean  True = the aggressor sold (hit the bid), False = the aggressor bought

Candles — see Candle: OHLC and volume always; the buy/sell split, quote volume and trade count only when the provider
gives them. A missing value is None and travels to the browser as null, which the chart shows as "not available",
never as zero (Binance's 1-minute candles have all of them; candles from a provider without a taker split do not).
"""
from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

import polars as pl

TRADE_SCHEMA = {"ts": pl.Int64, "price": pl.Float64, "qty": pl.Float64, "buyer_maker": pl.Boolean}


def check_trades(df: pl.DataFrame, where: str) -> pl.DataFrame:
    """Refuse trades that are not in the neutral shape (a provider adapter bug must not reach the store)."""
    got = dict(df.schema)
    if got != TRADE_SCHEMA:
        raise ValueError(f"{where}: trades have columns {got}, expected {TRADE_SCHEMA}")
    return df


@dataclass(frozen=True)
class Candle:
    t: int                       # open time, epoch ms
    o: str
    h: str
    l: str                       # noqa: E741
    c: str
    volume: str                  # base quantity
    buy_volume: str | None       # taker buy base quantity; None = the provider does not split buys from sells
    quote_volume: str | None     # sum of price x quantity; None = unknown (then VWAP over this time is unknown)
    trades: int | None           # number of trades; None = unknown


def units(v: str, d: int) -> int:
    """A decimal string in whole units of 10^-d (exact; refuses more decimals than d)."""
    x = Decimal(v).scaleb(d)
    if x != x.to_integral_value():
        raise ValueError(f"{v} has more than {d} decimals")
    return int(x)


def candles_payload(candles: list[Candle], dp: int, dq: int) -> dict:
    """Candles in whole price / quantity units for the browser (engine.ts Minutes). Unknown values are null."""
    known = lambda attr: all(getattr(c, attr) is not None for c in candles)  # noqa: E731
    return {
        "dp": dp, "dq": dq,
        "t": [c.t // 1000 for c in candles],
        "o": [units(c.o, dp) for c in candles], "h": [units(c.h, dp) for c in candles],
        "l": [units(c.l, dp) for c in candles], "c": [units(c.c, dp) for c in candles],
        "v": [units(c.volume, dq) for c in candles],
        "bv": [units(c.buy_volume, dq) for c in candles] if known("buy_volume") else None,
        "qv": [float(c.quote_volume) for c in candles] if known("quote_volume") else None,
        "n": [c.trades for c in candles] if known("trades") else None,
    }
