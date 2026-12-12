"""Hyperliquid perpetuals: public market data only, no account, wallet or keys.

- Instruments of every perp dex: the main one ("BTC", "ETH", ...) and the HIP-3 dexes ("xyz:GOLD", "xyz:XYZ100", ...),
  from the info API (perpDexs, metaAndAssetCtxs).
- Live trades from the websocket; the order book (20 levels a side) from the info API once a second.
- 1-minute candles (candleSnapshot): price, volume and trade count, but no buy/sell split and no traded value.

Hyperliquid hands out no past trades (only the last few), so there is nothing to fill a hole with: footprints, big
trades, delta and CVD exist only for time this app was connected (see live.py and the recorder). Everything else shows
as candles with those values "not available".
"""
from __future__ import annotations

import asyncio
import json
import math
import ssl
import threading
import time
from collections import deque
from decimal import Decimal

import httpx
import truststore

from ..config import HL_REST, HL_WS

ID = "hyperliquid"
VENUE = "Hyperliquid"
SHORT = "Hyperliquid"
LIVE_HOST = "api.hyperliquid.xyz"
ARCHIVE_HOST = None                     # no trade archive
MAX_DECIMALS = 6          # perp prices have at most 6 - szDecimals decimals (and 5 significant figures)
WEIGHT_LIMIT = 1200       # info requests per minute and IP, counted by weight
MIN = 60_000


def _dex_venue(dex: dict | None) -> str:
    return VENUE if dex is None else f"{VENUE} HIP-3 · {dex.get('fullName') or dex['name']}"


def tick_for(price: float | None, sz_decimals: int) -> float:
    """The price step at this price: 5 significant figures, at most 6 - szDecimals decimals."""
    floor = 10.0 ** -(MAX_DECIMALS - sz_decimals)
    if not price or price <= 0:
        return floor
    return max(floor, 10.0 ** (math.floor(math.log10(price)) - 4))


def _decimals(step: float) -> int:
    return max(0, -Decimal(repr(step)).normalize().as_tuple().exponent)


class Budget:
    """Hyperliquid's info weight limit is per IP: one count for every client of this app (each instrument's live
    service, the order books, the instrument list), kept here because Hyperliquid does not report it."""

    def __init__(self, limit: int = WEIGHT_LIMIT, share: float = 0.9, window: float = 60.0):
        self.limit, self.budget, self.window = limit, int(limit * share), window
        self.sent: deque[tuple[float, int]] = deque()  # (monotonic time, weight) of the last minute
        self.lock = threading.Lock()                   # (threading: the app's loop and tests' loops share it)

    def used_now(self) -> int:
        with self.lock:
            cut = time.monotonic() - self.window
            while self.sent and self.sent[0][0] < cut:
                self.sent.popleft()
            return sum(w for _, w in self.sent)

    async def take(self, weight: int):
        """Wait until `weight` fits in the budget of the last minute, then count it."""
        while True:
            with self.lock:
                cut = time.monotonic() - self.window
                while self.sent and self.sent[0][0] < cut:
                    self.sent.popleft()
                if sum(w for _, w in self.sent) + weight <= self.budget:
                    self.sent.append((time.monotonic(), weight))
                    return
                wait = self.sent[0][0] + self.window - time.monotonic()
            await asyncio.sleep(max(0.05, wait))


BUDGET = Budget()


class Api:
    """The info API within Hyperliquid's weight limit (shared by every client of the app, see Budget)."""

    name = "Hyperliquid"
    backfill = False     # no past trades: a hole after a disconnect stays a hole (candles only)
    has_archive = False

    def __init__(self, symbol: str | None = None):
        self.symbol = symbol
        self.client = httpx.AsyncClient(base_url=HL_REST, timeout=httpx.Timeout(20.0),
                                        verify=truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT),
                                        headers={"User-Agent": "orderflow-app"})
        self.offset = 0.0            # (no server clock: this computer's clock)
        self.blocked: str | None = None
        self.limit = BUDGET.limit
        self.budget = BUDGET.budget
        self.pauses = 0

    # ---------------------------------------------------------------- limits and clock
    def now(self) -> int:
        return int(time.time() * 1000 + self.offset)

    def used_now(self) -> int:
        return BUDGET.used_now()

    def paused_for(self) -> float:
        return 0.0

    async def sync_clock(self):
        pass

    async def info(self, body: dict, weight: int = 20):
        await BUDGET.take(weight)
        r = await self.client.post("/info", json=body)
        r.raise_for_status()
        return r.json()

    # ---------------------------------------------------------------- what live mode needs (see live.LiveService)
    async def open(self, symbol: str) -> tuple[int, int]:
        """Price / quantity decimals of the coin: quantities have szDecimals, prices at most 6 - szDecimals."""
        dex = symbol.split(":", 1)[0] if ":" in symbol else ""
        meta = await self.info({"type": "meta", "dex": dex})
        for u in meta["universe"]:
            if u["name"] == symbol:
                return MAX_DECIMALS - u["szDecimals"], u["szDecimals"]
        raise ValueError(f"{symbol} is not traded on Hyperliquid")

    def ws_url(self) -> str:
        return HL_WS

    def blocked_text(self, code: str) -> str:
        return (f"Hyperliquid refused the connection (it answered \"{code}\"). Live mode needs a connection "
                "Hyperliquid accepts.")

    def subscriptions(self) -> list[str]:
        return [json.dumps({"method": "subscribe", "subscription": {"type": "trades", "coin": self.symbol}})]

    def parse(self, msg: dict) -> list[dict]:
        """A trades message as trade rows {a, T, p, q, m, E}: a = None (Hyperliquid's ids do not run on; live.py
        numbers the trades itself), m = the aggressor sold (side "A" = it hit the bid)."""
        if msg.get("channel") != "trades":
            return []
        return [{"a": None, "T": x["time"], "p": x["px"], "q": x["sz"], "m": x["side"] == "A", "E": x["time"]}
                for x in msg["data"] if x.get("coin") == self.symbol]

    async def candles(self, t0: int, t1: int):
        """1-minute candles in [t0, t1): no buy/sell split, no traded value (they stay unknown, never zero)."""
        from ..normalized import Candle

        out: list[Candle] = []
        while t0 < t1:
            rows = await self.info({"type": "candleSnapshot", "req": {"coin": self.symbol, "interval": "1m",
                                                                      "startTime": t0, "endTime": t1 - 1}},
                                   20 + 5000 // 60)
            rows = [r for r in rows if t0 <= r["t"] < t1]
            if not rows:
                break
            out += [Candle(t=r["t"], o=r["o"], h=r["h"], l=r["l"], c=r["c"], volume=r["v"], buy_volume=None,
                           quote_volume=None, trades=int(r["n"])) for r in rows]
            t0 = rows[-1]["t"] + MIN
        return out

    async def archive_out(self, day: str) -> bool:
        return False

    async def close(self):
        await self.client.aclose()

    def make_book(self, svc):
        return Book(svc)


# ------------------------------------------------------------------ order book
class Book:
    """Hyperliquid's l2Book: a full copy of the top 20 levels a side, asked for once a second. Browsers get the same messages
    as for Binance's book (a "snap", then numbered "diff"s), the diff being what changed since the last copy. Levels
    that fell out of the top 20 are dropped (Hyperliquid no longer says what rests there)."""

    def __init__(self, svc):
        from ..book import DepthBook

        self.svc = svc
        self._base = DepthBook(svc)   # browsers, snapshots and status: the same as Binance's
        self._base.run = self.run

    def __getattr__(self, name):
        return getattr(self._base, name)

    async def run(self):
        """Ask for the book once a second while a browser shows it. (Hyperliquid's websocket sends l2Book only every
        15-20 s here; the info API answers with the current book, at weight 2: 120 of the 1,200 a minute.)"""
        b = self._base
        backoff = 1.0
        while True:
            if b.idle_since is not None and time.monotonic() - b.idle_since > 30:
                b.ready, b.task = False, None
                return
            t = time.monotonic()
            try:
                data = await self.svc.api.info({"type": "l2Book", "coin": self.svc.symbol}, 2)
                if data:
                    self._copy(data)
                backoff = 1.0
            except asyncio.CancelledError:
                raise
            except Exception as e:
                b.notice = f"Order book not answering ({type(e).__name__}); trying again"
                b.ready = False
                await asyncio.sleep(backoff)
                backoff = min(30.0, backoff * 2)
                continue
            await asyncio.sleep(max(0.0, 1.0 - (time.monotonic() - t)))

    def _copy(self, data: dict):
        b, unit = self._base, self.svc.unit_pair
        bids = dict(unit(x["px"], x["sz"]) for x in data["levels"][0])
        asks = dict(unit(x["px"], x["sz"]) for x in data["levels"][1])
        b.events += 1
        b.u, b.event_ms = b.events, data["time"]
        if not b.ready:
            b.bids, b.asks, b.ready, b.notice = bids, asks, True, ""
            b.seq += 1
            b._send(b.snapshot())
            return
        changes = {"b": _diff(b.bids, bids), "a": _diff(b.asks, asks)}
        b.bids, b.asks = bids, asks
        b.seq += 1
        if b.test_drop == "browser":
            b.test_drop = None
            return
        b._send({"type": "book", "kind": "diff", "seq": b.seq, "prev": b.seq - 1, "u": b.u, "E": b.event_ms,
                 "dp": self.svc.dp, "dq": self.svc.dq, **changes})


def _diff(old: dict[int, int], new: dict[int, int]) -> list[tuple[int, int]]:
    out = [(p, q) for p, q in new.items() if old.get(p) != q]
    out += [(p, 0) for p in old if p not in new]
    return out


def live_api(symbol: str) -> Api:
    return Api(symbol)


# ------------------------------------------------------------------ instruments
async def list_instruments():
    """Every listed perpetual of every dex. Main-dex coins are crypto; HIP-3 markets are perpetuals a builder runs on
    its own oracle (shares, indices, commodities, ...): proxies, not the underlying market."""
    from ..instruments import Instrument, make_key

    api = Api()
    try:
        dexes = await api.info({"type": "perpDexs"})
        out = []
        for dex in dexes:
            try:
                meta, ctxs = await api.info({"type": "metaAndAssetCtxs", "dex": "" if dex is None else dex["name"]})
            except Exception:
                continue  # (one dex not answering must not hide the others)
            collateral = "USDC" if meta.get("collateralToken", 0) == 0 else f"token {meta['collateralToken']}"
            for u, c in zip(meta["universe"], ctxs):
                if u.get("isDelisted"):
                    continue
                price = float(c["markPx"]) if c.get("markPx") else None
                tick = tick_for(price, u["szDecimals"])
                out.append(Instrument(
                    key=make_key(ID, u["name"]), provider=ID, venue=_dex_venue(dex), symbol=u["name"],
                    display=u["name"], kind="crypto" if dex is None else "hip3", underlying="",
                    quote=collateral, tick=tick, precision=_decimals(tick), qty_decimals=u["szDecimals"],
                    is_proxy=dex is not None, status="TRADING", ref_price=price,
                    volume_24h=float(c["dayNtlVlm"]) if c.get("dayNtlVlm") else None, listed_at=None,
                ))
        return out
    finally:
        await api.close()


# ------------------------------------------------------------------ compare mode (exchange candles, funding, OI)
async def compare_candles(symbol: str, tf: str, t0: int, t1: int):
    """Hyperliquid's own candles in [t0, t1): no buy/sell split (CVD unknown), with the trade count."""
    from ..normalized import Candle

    api = Api(symbol)
    out = []
    try:
        while t0 < t1:
            rows = await api.info({"type": "candleSnapshot", "req": {"coin": symbol, "interval": tf, "startTime": t0,
                                                                      "endTime": t1 - 1}}, 20 + 5000 // 60)
            rows = [r for r in rows if t0 <= r["t"] < t1]
            if not rows:
                break
            out += [Candle(t=r["t"], o=r["o"], h=r["h"], l=r["l"], c=r["c"], volume=r["v"], buy_volume=None,
                           quote_volume=None, trades=int(r["n"])) for r in rows]
            if len(rows) < 5000:
                break
            t0 = rows[-1]["t"] + 1
    finally:
        await api.close()
    return out


async def funding(symbol: str, t0: int, t1: int) -> list[tuple[int, float]]:
    """Funding events (time ms, rate per event; Hyperliquid pays every hour) in [t0, t1)."""
    api = Api(symbol)
    out: list[tuple[int, float]] = []
    try:
        while t0 < t1:
            rows = await api.info({"type": "fundingHistory", "coin": symbol, "startTime": t0, "endTime": t1 - 1})
            rows = [r for r in rows if t0 <= r["time"] < t1]
            if not rows:
                break
            out += [(int(r["time"]), float(r["fundingRate"])) for r in rows]
            if len(rows) < 500:
                break
            t0 = rows[-1]["time"] + 1
    finally:
        await api.close()
    return out


async def open_interest(symbol: str, tf: str, t0: int, t1: int) -> tuple[list[tuple[int, float]], str | None]:
    """Hyperliquid gives no open interest history: nothing, and why."""
    return [], "Hyperliquid gives no open interest history (only the current value)"
