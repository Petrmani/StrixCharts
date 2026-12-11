"""Neutral candles and trades (no network):  python -m tests.normalized_test"""
import polars as pl

from server.normalized import Candle, candles_payload, check_trades
from server.providers.binance_usdm import klines_to_candles

fails = 0


def check(ok: bool, text: str) -> None:
    global fails
    print(("ok   " if ok else "FAIL ") + text)
    fails += not ok


# Binance klines keep every value
kline = [1796774400000, "647.21", "658.95", "641.83", "657.13", "929.25", 1796774459999, "604340.85", 6464, "458.76",
         "297755.00", "0"]
p = candles_payload(klines_to_candles([kline]), 2, 2)
check(p["o"] == [64721] and p["v"] == [92925] and p["bv"] == [45876] and p["qv"] == [604340.85] and p["n"] == [6464],
      f"Binance kline in units: {p}")

# a source without taker split, quote volume or trade count: null, never 0
bare = Candle(t=1796774400000, o="1.5", h="1.6", l="1.4", c="1.55", volume="10", buy_volume=None, quote_volume=None,
              trades=None)
p = candles_payload([bare], 2, 0)
check(p["bv"] is None and p["qv"] is None and p["n"] is None and p["v"] == [10], f"unknown values are null: {p}")

# trades must come in the neutral shape
good = pl.DataFrame({"ts": [1], "price": [1.0], "qty": [2.0], "buyer_maker": [True]},
                    schema={"ts": pl.Int64, "price": pl.Float64, "qty": pl.Float64, "buyer_maker": pl.Boolean})
check(check_trades(good, "test") is good, "neutral trades pass")
try:
    check_trades(good.rename({"buyer_maker": "m"}), "test")
    check(False, "a frame with other columns is refused")
except ValueError:
    check(True, "a frame with other columns is refused")

raise SystemExit(1 if fails else 0)
