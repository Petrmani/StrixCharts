"""Binance USD-M futures: public market data only, no account or keys.

- REST (fapi.binance.com) within Binance's request weight limit, Binance's clock, aggregated trades by time or id,
  1-minute candles, exchangeInfo for the instrument list.
- The free daily archive (data.binance.vision) for history, see archive.py.
- Websockets for live trades and the order book, see live.py and book.py.

The addresses can be pointed at a local stand-in for tests (ORDERFLOW_BINANCE_* environment variables, see config.py).
"""
from __future__ import annotations

import asyncio
import ssl
import time
from decimal import Decimal

import httpx
import truststore

from ..config import ARCHIVE_BASE, BINANCE_REST, BINANCE_WS, BINANCE_DEPTH_WS, LIVE_FILL_SHARE, LIVE_WEIGHT_SHARE

MIN, HOUR = 60_000, 3_600_000


class Partial(Exception):
    """A fetch failed after some pages: `rows` holds what arrived (in id order), `cause` the failure."""

    def __init__(self, rows: list[dict], cause: Exception):
        super().__init__(str(cause))
        self.rows, self.cause = rows, cause


class Blocked(Exception):
    """Binance refuses access from this location (HTTP 451) or has banned the IP for a while (418)."""


BLOCKED_TEXT = ("Binance does not allow access to its futures market data from your location "
                "(it answered \"{code}\"). Live mode needs a connection Binance accepts; history and replay still work.")


async def archive_out(symbol: str, day: str) -> bool:
    """Is the archive of this day on data.binance.vision yet?"""
    try:
        async with httpx.AsyncClient(verify=truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT), timeout=20) as c:
            r = await c.head(f"{ARCHIVE_BASE}/{symbol}/{symbol}-aggTrades-{day}.zip.CHECKSUM")
        return r.status_code == 200
    except httpx.HTTPError:
        return False


# ------------------------------------------------------------------ Binance REST
class Limiter:
    """Binance's request weight limit, shared by every symbol: Binance counts per clock minute for the whole internet
    connection (other programs on it too) and sends its count with every answer (x-mbx-used-weight-1m).

    A request is sent only if that count plus its weight stays within its share of the limit: 95% for what the chart
    is waiting for (starting a symbol, the clock, 1-minute candles, missed trades), 90% for background filling, so
    those never queue behind filling. Nobody waits for the next minute while holding the lock. "Too many requests"
    (429) stops every request for as long as Binance asks.
    """

    def __init__(self):
        self.limit = 2400                # weight per minute, updated from exchangeInfo
        self.lock = asyncio.Lock()       # one request at a time: Binance's count in each answer is then up to date
        self.used = 0                    # Binance's count of weight used in minute `used_minute` (all programs)
        self.used_minute = -1
        self.pause_until = 0.0           # monotonic time: no requests before (Binance said 429)
        self.pauses = 0

    def used_now(self, now_ms: int) -> int:
        return self.used if now_ms // 60_000 == self.used_minute else 0

    def paused_for(self) -> float:
        return max(0.0, self.pause_until - time.monotonic())

    def wait_for(self, weight: int, share: float, now_ms: int) -> float:
        """Seconds to wait before a request of this weight may go (0 = now)."""
        if self.paused_for() > 0:
            return self.paused_for()
        if self.used_now(now_ms) + weight > int(self.limit * share):
            return max(0.05, 60 - (now_ms / 1000) % 60 + 0.25)  # Binance's next minute
        return 0.0


LIMITER = Limiter()


class Binance:
    """REST access within Binance's request weight limit (see Limiter), plus Binance's clock."""

    def __init__(self):
        self.client = httpx.AsyncClient(
            base_url=BINANCE_REST, timeout=httpx.Timeout(20.0),
            verify=truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT), headers={"User-Agent": "orderflow-app"})
        self.offset = 0.0                # Binance clock minus this computer's clock (ms)
        self.blocked: str | None = None

    @property
    def limit(self) -> int:
        return LIMITER.limit

    @property
    def budget(self) -> int:
        return int(LIMITER.limit * LIVE_WEIGHT_SHARE)

    @property
    def pauses(self) -> int:
        return LIMITER.pauses

    def now(self) -> int:
        return int(time.time() * 1000 + self.offset)

    def used_now(self) -> int:
        """Weight used this minute as far as known (Binance's count from the last answer, if it is this minute's)."""
        return LIMITER.used_now(self.now())

    def paused_for(self) -> float:
        return LIMITER.paused_for()

    async def get(self, path: str, params: dict, weight: int, background: bool = False):
        lim, share = LIMITER, LIVE_FILL_SHARE if background else LIVE_WEIGHT_SHARE
        while True:
            if self.blocked:
                raise Blocked(self.blocked)
            wait = lim.wait_for(weight, share, self.now())
            if wait > 0:
                await asyncio.sleep(wait)
                continue
            async with lim.lock:
                if lim.wait_for(weight, share, self.now()) > 0:
                    continue  # someone else used it meanwhile: wait outside the lock
                r = await self.client.get(path, params=params)
                header = r.headers.get("x-mbx-used-weight-1m")
                lim.used = int(header) if header else lim.used_now(self.now()) + weight
                lim.used_minute = self.now() // 60_000
                if r.status_code == 429:  # too many requests: nothing at all until Binance says
                    lim.pauses += 1
                    lim.pause_until = time.monotonic() + max(1, int(r.headers.get("retry-after", "60") or 60))
                    continue
            break
        if r.status_code in (451, 403):
            self.blocked = BLOCKED_TEXT.format(code=f"{r.status_code} {r.reason_phrase}")
            raise Blocked(self.blocked)
        if r.status_code == 418:
            self.blocked = "Binance has blocked this connection for a while (too many requests). Live mode pauses."
            raise Blocked(self.blocked)
        r.raise_for_status()
        return r.json()

    async def sync_clock(self):
        best = None
        for _ in range(5):
            a = time.time() * 1000
            body = await self.get("/fapi/v1/time", {}, 1)
            b = time.time() * 1000
            if best is None or b - a < best[0]:
                best = (b - a, body["serverTime"] - (a + b) / 2)
        self.offset = best[1]

    async def symbol_info(self, symbol: str) -> tuple[int, int]:
        info = await self.get("/fapi/v1/exchangeInfo", {}, 1)
        for x in info.get("rateLimits", []):
            if x["rateLimitType"] == "REQUEST_WEIGHT" and x["interval"] == "MINUTE":
                LIMITER.limit = int(x["limit"]) // int(x.get("intervalNum", 1))
        for s in info["symbols"]:
            if s["symbol"] == symbol:
                f = {x["filterType"]: x for x in s["filters"]}
                dec = lambda v: max(0, -Decimal(v).normalize().as_tuple().exponent)  # noqa: E731
                return dec(f["PRICE_FILTER"]["tickSize"]), dec(f["LOT_SIZE"]["stepSize"])
        raise ValueError(f"{symbol} is not traded on Binance USDT-M futures")

    async def trades_between(self, t0: int, t1: int, stop_id: int | None = None, background: bool = False,
                             progress=None) -> list[dict]:
        """All aggregated trades with time in [t0, t1) (or, with stop_id, from t0 up to but not including that id).
        `progress(t)` hears how far (trade time) it got after each page."""
        rows = await self.get("/fapi/v1/aggTrades", {"symbol": self.symbol, "startTime": t0,
                                                    "endTime": min(t1, t0 + HOUR) - 1, "limit": 1000}, 20, background)
        out = []
        while rows:
            for x in rows:
                if x["T"] >= t1 or (stop_id is not None and x["a"] >= stop_id):
                    return out
                out.append(x)
            if len(rows) < 1000 and stop_id is None and t1 <= t0 + HOUR:
                return out  # the whole window fitted in this page
            if progress and out:
                progress(out[-1]["T"])
            try:
                rows = await self.get("/fapi/v1/aggTrades", {"symbol": self.symbol, "fromId": out[-1]["a"] + 1, "limit": 1000}, 20, background)
            except Blocked:
                raise
            except Exception as e:  # keep what arrived: the caller saves it and fetches only the rest
                raise Partial(out, e) from e
        return out

    async def trades_ids(self, first: int, stop: int) -> list[dict]:
        """Trades with id in [first, stop)."""
        out: list[dict] = []
        while first < stop:
            rows = await self.get("/fapi/v1/aggTrades", {"symbol": self.symbol, "fromId": first, "limit": 1000}, 20)
            if not rows:
                break
            for x in rows:
                if x["a"] >= stop:
                    return out
                out.append(x)
            first = out[-1]["a"] + 1
        return out

    async def minutes(self, t0: int, t1: int) -> list[list]:
        out: list[list] = []
        while t0 < t1:
            rows = await self.get("/fapi/v1/klines", {"symbol": self.symbol, "interval": "1m", "startTime": t0,
                                                      "endTime": t1 - 1, "limit": 1500}, 10)
            if not rows:
                break
            out += [r for r in rows if r[0] < t1]
            t0 = rows[-1][0] + MIN
        return out

    # ---------------------------------------------------------------- what live mode needs (see live.LiveService)
    name = "Binance"
    backfill = True      # past trades can be fetched (by time and by id): holes are filled, ids run on without gaps
    has_archive = True   # finished days come from data.binance.vision

    async def open(self, symbol: str) -> tuple[int, int]:
        """Clock offset, then price / quantity decimals."""
        await self.sync_clock()
        return await self.symbol_info(symbol)

    def ws_url(self) -> str:
        return trades_ws_url(self.symbol)

    def blocked_text(self, code: str) -> str:
        return BLOCKED_TEXT.format(code=code)

    def subscriptions(self) -> list[str]:
        return []  # (the stream is chosen by the address)

    def parse(self, msg: dict) -> list[dict]:
        """An aggTrade message as trade rows {a, T, p, q, m, E} (a = Binance's running id)."""
        if msg.get("e") != "aggTrade":
            return []
        return [{"a": msg["a"], "T": msg["T"], "p": msg["p"], "q": msg["q"], "m": bool(msg["m"]), "E": msg["E"]}]

    async def candles(self, t0: int, t1: int):
        return klines_to_candles(await self.minutes(t0, t1))

    async def archive_out(self, day: str) -> bool:
        return await archive_out(self.symbol, day)

    async def close(self):
        await self.client.aclose()

    def make_book(self, svc):
        from ..book import DepthBook
        return DepthBook(svc)




# ------------------------------------------------------------------ the provider
ID = "binance-usdm"
VENUE = "Binance USD-M futures"
SHORT = "Binance"                        # the chart badge
LIVE_HOST = "fstream.binance.com"       # shown in the source line
ARCHIVE_HOST = "data.binance.vision"    # None = no trade archive
CONTRACTS = ("PERPETUAL", "TRADIFI_PERPETUAL")  # (delivery contracts expire: not charted)


def _decimals(v: str) -> int:
    return max(0, -Decimal(v).normalize().as_tuple().exponent)


def archive_url(symbol: str, day: str) -> str:
    """The free daily archive of aggregated trades (a zip with a .CHECKSUM next to it)."""
    return f"{ARCHIVE_BASE}/{symbol}/{symbol}-aggTrades-{day}.zip"


def trades_ws_url(symbol: str) -> str:
    return f"{BINANCE_WS}/{symbol.lower()}@aggTrade"


def depth_ws_url(symbol: str) -> str:
    return f"{BINANCE_DEPTH_WS}/{symbol.lower()}@depth@100ms"


def klines_to_candles(rows: list[list]):
    """Binance klines ([open time, o, h, l, c, volume, close time, quote volume, trades, taker buy base, ...]) as
    neutral candles: Binance gives the taker split, quote volume and trade count, so nothing is unknown."""
    from ..normalized import Candle

    return [Candle(t=r[0], o=r[1], h=r[2], l=r[3], c=r[4], volume=r[5], buy_volume=r[9], quote_volume=r[7],
                   trades=int(r[8])) for r in rows]


def live_api(symbol: str) -> "Binance":
    api = Binance()
    api.symbol = symbol
    return api


async def list_instruments():
    """Every perpetual Binance USD-M lists as trading, from exchangeInfo. Recent prices and 24 h volumes come from
    the 24 h ticker when it answers (they only set defaults, so a failure there is not an error)."""
    from ..instruments import Instrument, make_key

    api = Binance()
    try:
        info = await api.get("/fapi/v1/exchangeInfo", {}, 1)
        try:
            tickers = {t["symbol"]: t for t in await api.get("/fapi/v1/ticker/24hr", {}, 40)}
        except Exception:
            tickers = {}
    finally:
        await api.client.aclose()
    out = []
    for s in info["symbols"]:
        if s.get("contractType", "PERPETUAL") not in CONTRACTS or s.get("status", "TRADING") != "TRADING":
            continue
        f = {x["filterType"]: x for x in s["filters"]}
        tradfi = s.get("contractType") == "TRADIFI_PERPETUAL" or "TradFi" in s.get("underlyingSubType", [])
        t = tickers.get(s["symbol"], {})
        out.append(Instrument(
            key=make_key(ID, s["symbol"]), provider=ID, venue=VENUE, symbol=s["symbol"], display=s["symbol"],
            kind="tradfi" if tradfi else "crypto", underlying=s.get("underlyingType", ""),
            quote=s.get("quoteAsset", ""), tick=float(f["PRICE_FILTER"]["tickSize"]),
            precision=_decimals(f["PRICE_FILTER"]["tickSize"]), qty_decimals=_decimals(f["LOT_SIZE"]["stepSize"]),
            is_proxy=tradfi, status=s.get("status", "TRADING"),
            ref_price=float(t["lastPrice"]) if t.get("lastPrice") else None,
            volume_24h=float(t["quoteVolume"]) if t.get("quoteVolume") else None,
            listed_at=s.get("onboardDate"),
        ))
    return out


# ------------------------------------------------------------------ compare mode (exchange candles, funding, OI)
async def compare_candles(symbol: str, tf: str, t0: int, t1: int):
    """Binance's own klines in [t0, t1): with the taker buy volume, so CVD is known."""
    api = live_api(symbol)
    out, step = [], {"1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000}[tf]
    try:
        while t0 < t1:
            rows = await api.get("/fapi/v1/klines", {"symbol": symbol, "interval": tf, "startTime": t0, "endTime": t1 - 1,
                                                     "limit": 1500}, 10)
            if not rows:
                break
            out += [r for r in rows if r[0] < t1]
            t0 = rows[-1][0] + step
    finally:
        await api.close()
    return klines_to_candles(out)


async def funding(symbol: str, t0: int, t1: int) -> list[tuple[int, float]]:
    """Funding events (time ms, rate per event) in [t0, t1)."""
    api = live_api(symbol)
    out: list[tuple[int, float]] = []
    try:
        while t0 < t1:
            rows = await api.get("/fapi/v1/fundingRate", {"symbol": symbol, "startTime": t0, "endTime": t1 - 1,
                                                          "limit": 1000}, 1)
            if not rows:
                break
            out += [(int(r["fundingTime"]), float(r["fundingRate"])) for r in rows]
            if len(rows) < 1000:
                break
            t0 = int(rows[-1]["fundingTime"]) + 1
    finally:
        await api.close()
    return out


OI_DAYS = 30  # Binance keeps open interest history for the last 30 days only


async def open_interest(symbol: str, tf: str, t0: int, t1: int) -> tuple[list[tuple[int, float]], str | None]:
    """Open interest in USD per period, and why part of [t0, t1) has none (None if all of it is there)."""
    period = {"1m": "5m", "5m": "5m", "15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d"}[tf]
    step = {"5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000}[period]
    floor = int(time.time() * 1000) - OI_DAYS * 86_400_000 + 3_600_000
    note = f"Binance keeps open interest for the last {OI_DAYS} days only" if t0 < floor else None
    a, b = max(t0, floor), t1 - 1
    api = live_api(symbol)
    got: dict[int, float] = {}
    try:
        # (Binance answers with the newest 500 of the window: page backwards from the end)
        while a <= b:
            rows = await api.get("/futures/data/openInterestHist", {"symbol": symbol, "period": period, "startTime": a,
                                                                    "endTime": b, "limit": 500}, 1)
            if not rows:
                break
            for r in rows:
                got[int(r["timestamp"])] = float(r["sumOpenInterestValue"])
            first = min(int(r["timestamp"]) for r in rows)
            if len(rows) < 500 or first <= a:
                break
            b = first - step
    finally:
        await api.close()
    return sorted(got.items()), note
