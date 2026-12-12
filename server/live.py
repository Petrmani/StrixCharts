"""Live mode. The local server is the hub between a provider (Binance, Hyperliquid) and the browser.

The provider's live client (providers/*.py, `live_api`) offers: name, backfill, has_archive, open(symbol) -> decimals,
ws_url(), subscriptions(), parse(message) -> trade rows {a, T, p, q, m, E}, candles(t0, t1), archive_out(day), now(),
offset, sync_clock(), used_now(), budget, limit, paused_for(), pauses, blocked, blocked_text(code), make_book(svc),
close(). With `backfill` (Binance) every trade has a running id and holes are fetched; without it (Hyperliquid) the
trades are numbered here, a run starts on the next whole minute, and a disconnect ends the run: the hole stays
uncovered (the chart shows it as 1-minute candles) and browsers are told to reload.

Binance:

- One LiveService per symbol, started when a browser asks and stopped 10 minutes after the last one leaves.
- Trades stream in from Binance's websocket (aggregated trades, each with a running id).
- The gap between the newest archive and the stream is filled from the REST API, newest first, using at most
  80% of the request weight Binance allows per minute. Unfilled time is covered by 1-minute candles in the browser.
- After a disconnect it reconnects by itself and fetches the missing trades by id: none missing, none twice.
- Everything fetched is saved per hour in data/live/<SYMBOL>/<DAY>/, so a restart only fetches what is missing.
- When the archive of a day appears, the day is switched over to it and its live files are deleted.

Times are milliseconds (Binance's clock) unless a name ends in _s.
"""
from __future__ import annotations

import asyncio
import json
import math
import shutil
import statistics
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import httpx
import polars as pl
import websockets

from . import archive, paths, store
from .config import LIVE_ARCHIVE_CHECK_S, LIVE_CLOCK_SYNC_S, LIVE_TRADES_DAYS
from . import instruments
from .instruments import Instrument
from .normalized import check_trades, units
from .providers import PROVIDERS
from .providers.binance_usdm import Binance, Blocked, Partial, archive_out  # noqa: F401  (tests use live.Binance)

MIN, HOUR, DAY = 60_000, 3_600_000, 86_400_000
IDLE_STOP_S = 600          # stop a symbol's stream this long after the last browser left
MEMORY_KEEP = 15 * MIN     # trades kept in memory for browsers that (re)connect
HOLD_MS = 300              # the last millisecond's trades wait this long for more fills of the same order
BATCH_S = 0.02             # trades go to the browsers at most this often (a fast market would flood them otherwise)


def iso_day(t: int) -> str:
    return datetime.fromtimestamp(t / 1000, timezone.utc).date().isoformat()


def day_start(t: int) -> int:
    return t // DAY * DAY



# ------------------------------------------------------------------ trades in memory
@dataclass
class Trades:
    """Trades in exchange order, prices and quantities in whole units."""
    a: list[int] = field(default_factory=list)
    T: list[int] = field(default_factory=list)
    p: list[int] = field(default_factory=list)
    q: list[int] = field(default_factory=list)
    m: list[bool] = field(default_factory=list)

    def add(self, a, T, p, q, m):
        self.a.append(a); self.T.append(T); self.p.append(p); self.q.append(q); self.m.append(m)

    def __len__(self):
        return len(self.a)

    def frame(self, dp: int, dq: int) -> pl.DataFrame:
        return pl.DataFrame({"id": self.a, "ts": self.T, "pu": self.p, "qu": self.q, "m": self.m},
                            schema={"id": pl.Int64, "ts": pl.Int64, "pu": pl.Int64, "qu": pl.Int64, "m": pl.Boolean})




def to_trades(rows: list[dict], dp: int, dq: int) -> Trades:
    t = Trades()
    for x in rows:
        t.add(x["a"], x["T"], units(x["p"], dp), units(x["q"], dq), bool(x["m"]))
    return t


def trade_frame(df: pl.DataFrame, dp: int, dq: int) -> pl.DataFrame:
    """Stored trades -> the columns store.trade_parts works on (exactly as an archive file would give them)."""
    return check_trades(df.sort("id").select(ts="ts", price=pl.col("pu") / 10**dp, qty=pl.col("qu") / 10**dq,
                                             buyer_maker="m"), "live trades")


# ------------------------------------------------------------------ saved trades of days without an archive
class DayFiles:
    """data/<provider>/live/<symbol>/<DAY>/: <HH>.parquet trades + runs.json = which stretches of time are complete.

    A run is a stretch [t0, t1) of which every trade is saved; first/last are its trade ids (None if no trades).
    Runs that touch are merged, after checking that the ids continue without a gap.
    """

    def __init__(self, key: str, day: str, dp: int, dq: int):
        self.dir = paths.live_dir(key) / day
        self.day0 = int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp() * 1000)
        self.dp, self.dq = dp, dq
        self.lock = threading.Lock()
        self.runs: list[dict] = []
        f = self.dir / "runs.json"
        if f.exists():
            saved = json.loads(f.read_text())
            if saved.get("dp") == dp and saved.get("dq") == dq:
                self.runs = saved["runs"]
            else:  # saved in other units (the provider changed the tick or lot size): never mix them. Kept aside,
                # not deleted: for a provider without history they are the only copy
                aside = self.dir.with_name(f"{day}.units-{saved.get('dp')}-{saved.get('dq')}")
                shutil.rmtree(aside, ignore_errors=True)
                self.dir.rename(aside)

    def add(self, t: Trades, t0: int, t1: int):
        """Save trades covering exactly [t0, t1) (within this day)."""
        if t1 <= t0:
            return
        with self.lock:
            self.dir.mkdir(parents=True, exist_ok=True)
            df = t.frame(self.dp, self.dq).filter(pl.col("ts").is_between(t0, t1 - 1))
            for h in range((t0 - self.day0) // HOUR, (t1 - 1 - self.day0) // HOUR + 1):
                part = df.filter((pl.col("ts") - self.day0) // HOUR == h)
                if part.height == 0:
                    continue
                path = self.dir / f"{h:02d}.parquet"
                if path.exists():
                    part = pl.concat([pl.read_parquet(path), part]).unique("id", keep="first")
                tmp = path.with_suffix(".part")
                part.sort("id").write_parquet(tmp, compression="zstd")
                tmp.replace(path)
            ids = df["id"]
            run = {"t0": t0, "t1": t1, "first": int(ids.min()) if len(ids) else None, "last": int(ids.max()) if len(ids) else None}
            self.runs = merge_runs(self.runs + [run])
            tmp = self.dir / "runs.json.part"
            tmp.write_text(json.dumps({"dp": self.dp, "dq": self.dq, "runs": self.runs}))
            tmp.replace(self.dir / "runs.json")

    def covered(self) -> list[tuple[int, int]]:
        return [(r["t0"], r["t1"]) for r in self.runs]

    def read(self, t0: int, t1: int) -> pl.DataFrame:
        frames = []
        for h in range(max(0, (t0 - self.day0) // HOUR), min(23, (t1 - 1 - self.day0) // HOUR) + 1):
            path = self.dir / f"{h:02d}.parquet"
            if path.exists():
                frames.append(pl.scan_parquet(path).filter(pl.col("ts").is_between(t0, t1 - 1)))
        if not frames:
            return Trades().frame(self.dp, self.dq)
        return pl.concat(frames).collect()


def merge_runs(runs: list[dict]) -> list[dict]:
    """Sort and merge touching/overlapping runs; ids must continue across a join."""
    out: list[dict] = []
    for r in sorted(runs, key=lambda x: x["t0"]):
        if out and r["t0"] <= out[-1]["t1"]:
            prev = out[-1]
            if r["t0"] == prev["t1"] and prev["last"] is not None and r["first"] is not None and r["first"] != prev["last"] + 1:
                raise ValueError(f"trade ids jump from {prev['last']} to {r['first']} at {r['t0']}")
            prev["t1"] = max(prev["t1"], r["t1"])
            prev["first"] = r["first"] if prev["first"] is None else prev["first"] if r["first"] is None else min(prev["first"], r["first"])
            prev["last"] = r["last"] if prev["last"] is None else prev["last"] if r["last"] is None else max(prev["last"], r["last"])
        else:
            out.append(dict(r))
    return out


def subtract(span: tuple[int, int], covered: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out, a = [], span[0]
    for c0, c1 in sorted(covered):
        if c1 <= a or c0 >= span[1]:
            continue
        if c0 > a:
            out.append((a, c0))
        a = max(a, c1)
    if a < span[1]:
        out.append((a, span[1]))
    return out


# ------------------------------------------------------------------ one symbol
class LiveService:
    def __init__(self, inst: Instrument):
        self.key = inst.key          # the instrument (data folders, browsers)
        self.symbol = inst.symbol    # the provider's name for it (requests, streams)
        self.api = PROVIDERS[inst.provider].live_api(inst.symbol)
        self.next_id = 0             # without backfill: the number the next trade gets (consecutive within a run)
        self.subscribed_at = 0       # when the trade stream was last subscribed (provider's clock, ms)
        self.alive_at = 0            # without backfill: when the last answered ping was sent (provider's clock, ms)
        self.dp = self.dq = 0
        self.tasks: list[asyncio.Task] = []
        self.clients: set[asyncio.Queue] = set()
        self.last_client = time.monotonic()
        self.ready = asyncio.Event()
        self.error: str | None = None
        # the live run: trades from run_t0 on, all in memory (older ones are also saved to disk)
        self.run_t0 = 0
        self.mem = Trades()
        self.mem_lock = threading.Lock()
        self.saved_to = 0            # trades before this time are on disk
        self.sent_to = 0             # index into mem: trades handed to browsers
        self.held_since = 0.0
        self.published_at = 0.0
        self.connected = False
        self.disconnects = 0
        self.delays: deque[float] = deque(maxlen=300)
        self.last_trade_at = 0.0
        self.files: dict[str, DayFiles] = {}
        self.range_from = 0          # earliest day the browsers look at
        self.fill_hours: float | None = 4.0
        self.starting: asyncio.Task | None = None
        self.book = self.api.make_book(self)  # followed only while a browser shows the ladder
        self.need_from: int | None = None
        self.fill_pos = 0                # how far (trade time) the hour being fetched has got
        self.fill_samples: deque[tuple[float, int]] = deque()  # (monotonic time, market time filled): for the speed
        self.fill_samples_total = 0  # a replay needs every trade from here on (filled whatever fill_hours says)
        self.fill_task: tuple[int, int] | None = None
        self.fill_rate = 0.0         # seconds of market time filled per second
        self.archived: set[str] = set()
        self.notice = ""
        self.fill_notice = ""        # why filling is stuck, if it is

    # ---------------------------------------------------------------- lifecycle
    async def start(self):
        try:
            self.dp, self.dq = await self.api.open(self.symbol)
        except Blocked as e:
            self.error = str(e)
            self.ready.set()
            return
        except Exception as e:  # network trouble
            self.error = f"Cannot reach {self.api.name}: {type(e).__name__}: {e}"
            self.ready.set()
            return
        self.tasks = [asyncio.create_task(c) for c in (self.stream(), self.fill_loop(), self.housekeeping())]

    def unit_pair(self, p: str, q: str) -> tuple[int, int]:
        return units(p, self.dp), units(q, self.dq)

    async def stop(self):
        await self.book.stop()
        for t in self.tasks:
            t.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        await asyncio.to_thread(self.save, True)
        await self.api.close()

    def day_files(self, day: str) -> DayFiles:
        f = self.files.get(day)
        if f is None:
            f = self.files[day] = DayFiles(self.key, day, self.dp, self.dq)
        return f

    def is_archived(self, day: str) -> bool:
        # (a provider without an archive keeps its recordings here: a store day built from them for History mode
        # does not replace them, so live mode still shows the candles of the unrecorded time)
        return day in self.archived or (self.api.has_archive and store.is_complete(self.key, day))

    # ---------------------------------------------------------------- websocket
    async def stream(self):
        url = self.api.ws_url()
        backoff = 1.0
        while True:
            pending: list[dict] = []
            try:
                async with websockets.connect(url, open_timeout=15, ping_interval=20, ping_timeout=20, max_queue=None) as ws:
                    for sub in self.api.subscriptions():
                        await ws.send(sub)
                    self.subscribed_at = self.api.now()  # (without backfill a run starts after this, see _new_run)
                    rows: list[dict] = []
                    while not rows:  # (acknowledgements and other messages come first on some providers)
                        rows = self.api.parse(json.loads(await asyncio.wait_for(ws.recv(), 60)))
                    first = rows[0]
                    pending += rows
                    self._pending = pending
                    receiver = asyncio.create_task(self._receive(ws, pending))
                    keeper = asyncio.create_task(self._keep_alive(ws)) if not self.api.backfill else None
                    try:
                        await self._join(first)          # head of a new run, or the hole after a disconnect
                        self.connected = True
                        self.ready.set()
                        backoff = 1.0
                        await receiver                   # returns when the connection ends
                    finally:
                        receiver.cancel()
                        if keeper:
                            keeper.cancel()
            except asyncio.CancelledError:
                raise
            except websockets.InvalidStatus as e:
                code = e.response.status_code
                if code in (451, 403):
                    self.error = self.api.blocked = self.api.blocked_text(f"{code}")
                    self.ready.set()
                    return
                self.notice = f"{self.api.name} refused the connection ({code}); trying again"
            except Blocked as e:
                self.error = str(e)
                self.ready.set()
                return
            except Exception as e:
                self.notice = f"Connection to {self.api.name} lost ({type(e).__name__}); reconnecting"
            if self.connected:
                self.disconnects += 1
            self.connected = False
            await asyncio.sleep(backoff)
            backoff = min(30.0, backoff * 2)

    async def _keep_alive(self, ws):
        """Without backfill: a ping every 2 s. When its pong is back, every message sent before it has arrived, so the
        time up to the ping is known even when nothing traded (see heard_to). A stalled connection stops this."""
        while True:
            sent = self.api.now()
            pong = await ws.ping()
            try:
                await asyncio.wait_for(pong, 10)
            except asyncio.TimeoutError:
                # stalled: nothing comes back. End the run here (what is known stays known) and reconnect
                self.notice = f"{self.api.name} stopped answering; reconnecting"
                await ws.close()
                return
            self.alive_at = sent
            await asyncio.sleep(2)

    async def _receive(self, ws, pending: list[dict]):
        """Read messages; while a hole is being fetched they wait in `pending`, then they are taken in order."""
        async for msg in ws:
            rows = self.api.parse(json.loads(msg))
            if not rows:
                continue
            self.delays.append(time.time() * 1000 + self.api.offset - rows[-1]["E"])
            if self._pending is not None:
                self._pending += rows
            else:
                self.take(rows)

    async def _join(self, first: dict):
        if not self.api.backfill:
            return await self._new_run(first)
        with self.mem_lock:
            last = self.mem.a[-1] if len(self.mem) else None
        if last is None:
            # a new run: its first minute is completed from the REST API, so the run starts on a whole minute
            t0 = first["T"] // MIN * MIN
            head = await self.api.trades_between(t0, first["T"] + 1, stop_id=first["a"])
            with self.mem_lock:
                self.run_t0 = self.saved_to = t0
            self.take(head)
        elif first["a"] > last + 1:
            hole = await self.api.trades_ids(last + 1, first["a"])
            self.take(hole)
            if (hole[-1]["a"] if hole else last) != first["a"] - 1:
                raise RuntimeError("could not fetch every missing trade")
        pending, self._pending = self._pending, None
        self.take(pending)

    async def _new_run(self, first: dict):
        """Without backfill: a run starts on the first whole minute after the connection (the minute in progress is
        incomplete). If a run was going on, it ends where its saved trades end, and the browsers reload."""
        with self.mem_lock:
            had = bool(len(self.mem) or self.run_t0)
        if had:
            await asyncio.to_thread(self.save, True)
            self.broadcast({"type": "restart", "message": (
                f"The connection to {self.api.name} was lost for a while. {self.api.name} gives no past trades, so "
                "that time shows as 1-minute candles: no footprint, big trades, delta or CVD there.")})
        # the first whole minute after subscribing: earlier trades may be a partial "recent trades" snapshot
        t0 = (max(self.subscribed_at, first["T"]) // MIN + 1) * MIN
        with self.mem_lock:
            self.mem = Trades()
            self.sent_to, self.held_since = 0, 0.0
            self.run_t0 = self.saved_to = t0
            self.next_id = t0 * 1000  # (ids grow across runs and run on within one)
        pending, self._pending = self._pending, None
        self.take(pending)

    def take(self, rows: list[dict]):
        """Append trades in id order (anything already there is skipped). Rows without an id (no backfill) are
        numbered here; those before the run's start are left out."""
        if not rows:
            return
        with self.mem_lock:
            last = self.mem.a[-1] if len(self.mem) else -1
            for x in rows:
                if x["a"] is None:
                    if x["T"] < self.run_t0:
                        continue
                    x = {**x, "a": self.next_id}
                    self.next_id += 1
                if x["a"] <= last:
                    continue
                if last >= 0 and x["a"] != last + 1:
                    raise RuntimeError(f"trade id {last + 1} is missing")
                self.mem.add(x["a"], x["T"], units(x["p"], self.dp), units(x["q"], self.dq), bool(x["m"]))
                last = x["a"]
            self.last_trade_at = time.monotonic()
        if time.monotonic() - self.published_at >= BATCH_S:
            self.publish()

    def publish(self, force: bool = False):
        """Hand new trades to the browsers. The last millisecond waits briefly: an order's fills share one."""
        with self.mem_lock:
            n = len(self.mem)
            if self.sent_to >= n:
                return
            k = n
            if not force:
                last = self.mem.T[-1]
                while k > self.sent_to and self.mem.T[k - 1] == last:
                    k -= 1
                if k == self.sent_to:
                    if not self.held_since:
                        self.held_since = time.monotonic()
                    if time.monotonic() - self.held_since < HOLD_MS / 1000:
                        return
                    k = n
            i0, self.sent_to, self.held_since, self.published_at = self.sent_to, k, 0.0, time.monotonic()
            msg = {"type": "trades", "dp": self.dp, "dq": self.dq, "a0": self.mem.a[i0], "T": self.mem.T[i0:k], "p": self.mem.p[i0:k],
                   "q": self.mem.q[i0:k], "m": "".join("1" if v else "0" for v in self.mem.m[i0:k]),
                   "now": self.mem.T[k - 1] + 1}
        self.broadcast(msg)

    def broadcast(self, msg: dict):
        for q in list(self.clients):
            if q.qsize() > 20000:  # a browser that stopped reading: drop it, it reconnects and catches up
                self.clients.discard(q)
                q.put_nowait(None)
            else:
                q.put_nowait(msg)

    def sent_upto(self) -> tuple[int, int | None]:
        """(time, id): every trade before `time` has been handed out, the last of them has id `id`."""
        with self.mem_lock:
            if self.sent_to == 0:
                return self.run_t0, None
            return self.mem.T[self.sent_to - 1] // 1000 * 1000, None

    def heard_to(self) -> int:
        """Without backfill, while connected: every trade up to the last answered ping (and 2 s ago) has arrived, so quiet time counts as known
        (with backfill the last trade marks it, as before). 0 = nothing beyond the trades."""
        if self.api.backfill or not self.connected or not self.run_t0:
            return 0
        t = min(self.api.now() - 2000, self.alive_at)  # (alive_at: the last ping whose pong came back)
        return t if t > self.run_t0 else 0

    def snapshot(self) -> tuple[int, int | None]:
        """A whole second up to which a browser loads saved data; trades after `last_id` follow on its socket."""
        with self.mem_lock:
            heard = self.heard_to() // 1000 * 1000
            if not self.sent_to:
                if heard:
                    return heard, None
                # (a run waiting for its first whole minute starts in the future: load up to this minute)
                return min(self.run_t0, self.api.now() // MIN * MIN), None
            upto = max(self.mem.T[self.sent_to - 1] // 1000 * 1000, heard)
            k = self.sent_to
            while k > 0 and self.mem.T[k - 1] >= upto:
                k -= 1
            upto = max(upto, self.run_t0)
            return upto, (self.mem.a[k - 1] if k > 0 else None)

    def trades_after(self, after: int | None) -> dict | None:
        with self.mem_lock:
            if not len(self.mem):
                return None
            i = 0 if after is None else after - self.mem.a[0] + 1
            if i < 0:
                raise LookupError("those trades are no longer in memory")
            k = self.sent_to
            if i >= k:
                return None
            return {"type": "trades", "dp": self.dp, "dq": self.dq, "a0": self.mem.a[i], "T": self.mem.T[i:k], "p": self.mem.p[i:k], "q": self.mem.q[i:k],
                    "m": "".join("1" if v else "0" for v in self.mem.m[i:k]), "now": self.mem.T[k - 1] + 1}

    # ---------------------------------------------------------------- saving
    def save(self, all_of_it: bool = False):
        """Write finished minutes of the live run to disk; keep the last 15 minutes in memory too."""
        with self.mem_lock:
            heard = self.heard_to()
            if not len(self.mem) and not heard:
                return
            # whole minutes only, also when stopping: the chart joins stretches on minutes
            upto = max(self.mem.T[-1] if len(self.mem) else 0, heard) // MIN * MIN
            if upto <= self.saved_to:
                return
            lo = self.saved_to
            sel = [i for i in range(len(self.mem)) if lo <= self.mem.T[i] < upto]
            part = Trades([self.mem.a[i] for i in sel], [self.mem.T[i] for i in sel], [self.mem.p[i] for i in sel],
                          [self.mem.q[i] for i in sel], [self.mem.m[i] for i in sel])
        for d0 in range(day_start(lo), upto, DAY):
            a, b = max(lo, d0), min(upto, d0 + DAY)
            day = iso_day(d0)
            if not self.is_archived(day):
                self.day_files(day).add(part, a, b)
        with self.mem_lock:
            self.saved_to = upto
            # forget trades that are saved and older than the memory window
            cut = 0
            while cut < len(self.mem) and self.mem.T[cut] < min(self.saved_to, self.mem.T[-1] - MEMORY_KEEP) and cut < self.sent_to:
                cut += 1
            if cut:
                for col in (self.mem.a, self.mem.T, self.mem.p, self.mem.q, self.mem.m):
                    del col[:cut]
                self.sent_to -= cut

    # ---------------------------------------------------------------- what is known where
    def covered(self, day: str) -> list[tuple[int, int]]:
        """Stretches of a day whose every trade is available (saved, or in memory up to the snapshot)."""
        cov = list(self.day_files(day).covered())
        upto, _ = self.snapshot()
        if upto > self.saved_to:
            cov.append((max(self.saved_to, self.run_t0), upto))
        d0 = int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp() * 1000)
        cov = [(max(a, d0), min(b, d0 + DAY)) for a, b in cov if b > d0 and a < d0 + DAY]
        return [(r["t0"], r["t1"]) for r in merge_runs([{"t0": a, "t1": b, "first": None, "last": None} for a, b in cov])]

    def trades(self, t0: int, t1: int) -> pl.DataFrame:
        """All trades in [t0, t1) of one day, from disk and memory (only ask for covered time)."""
        day = iso_day(t0)
        df = self.day_files(day).read(t0, t1)
        with self.mem_lock:
            sel = [i for i in range(len(self.mem)) if t0 <= self.mem.T[i] < t1]
            mem = Trades([self.mem.a[i] for i in sel], [self.mem.T[i] for i in sel], [self.mem.p[i] for i in sel],
                         [self.mem.q[i] for i in sel], [self.mem.m[i] for i in sel])
        if len(mem):
            df = pl.concat([df, mem.frame(self.dp, self.dq)]).unique("id", keep="first")
        return df.sort("id")

    def fill_window(self) -> tuple[int, int]:
        """What the background fill aims to cover: from (now - hours) or the range start, but at most 2 days back."""
        now = self.api.now()
        lo = max(self.range_from, day_start(now) - (LIVE_TRADES_DAYS - 1) * DAY, now - LIVE_TRADES_DAYS * DAY + 10 * MIN)
        floor = lo
        if self.fill_hours is not None:
            lo = max(lo, now - int(self.fill_hours * HOUR))
        if self.need_from is not None:
            lo = min(lo, max(floor, self.need_from))
        return lo, self.run_t0

    def missing(self) -> list[tuple[int, int]]:
        if not self.api.backfill:
            return []  # nothing can be fetched: what is not covered stays candles only
        lo, hi = self.fill_window()
        lo = lo // MIN * MIN
        out = []
        for d0 in range(day_start(lo), hi, DAY):
            day = iso_day(d0)
            if self.is_archived(day):
                continue
            out += subtract((max(lo, d0), min(hi, d0 + DAY)), self.day_files(day).covered())
        return out

    def gaps(self, t0: int, t1: int) -> list[tuple[int, int]]:
        """Stretches of [t0, t1) of days without an archive whose trades are not all here (yet)."""
        out = []
        for d0 in range(day_start(t0), t1, DAY):
            day = iso_day(d0)
            if not self.is_archived(day):
                out += subtract((max(t0, d0), min(t1, d0 + DAY)), self.covered(day))
        return out

    # ---------------------------------------------------------------- background fill
    async def fill_loop(self):
        await self.ready.wait()
        if not self.api.backfill:
            return
        while True:
            todo = self.missing() if self.connected or self.run_t0 else []
            if not todo:
                self.fill_task = None
                await asyncio.sleep(1)
                continue
            a, b = todo[-1]                      # newest first, one hour (or less) at a time
            a = max(a, (b - 1) // HOUR * HOUR)
            self.fill_task, self.fill_pos = (a, b), a
            t = time.monotonic()
            try:
                rows = await self.api.trades_between(a, b, background=True, progress=self.fill_progress)
            except Blocked as e:
                self.error = str(e)
                return
            except Exception as e:
                cause = e.cause if isinstance(e, Partial) else e
                what = f"error {cause.response.status_code}" if isinstance(cause, httpx.HTTPStatusError) else type(cause).__name__
                self.fill_notice = f"{self.api.name} did not answer ({what}); trying again, nothing fetched so far is lost"
                if isinstance(e, Partial) and e.rows:
                    # save the complete part: every whole minute that arrived
                    cut = e.rows[-1]["T"] // MIN * MIN  # whole minutes (the chart joins pieces on minutes)
                    part = [x for x in e.rows if x["T"] < cut]
                    if cut > a and part:
                        try:
                            await asyncio.to_thread(self.day_files(iso_day(a)).add, to_trades(part, self.dp, self.dq), a, cut)
                            self.broadcast({"type": "covered", "day": iso_day(a), "t0": a, "t1": cut})
                        except ValueError:
                            pass
                await asyncio.sleep(5)
                continue
            self.fill_notice = ""
            day = iso_day(a)
            try:
                await asyncio.to_thread(self.day_files(day).add, to_trades(rows, self.dp, self.dq), a, b)
            except ValueError as e:  # ids do not join up: fetch again next round
                self.notice = f"Filling: {e}; fetching again"
                continue
            self.fill_rate = (b - a) / 1000 / max(0.1, time.monotonic() - t)
            self.broadcast({"type": "covered", "day": day, "t0": a, "t1": b})

    # ---------------------------------------------------------------- clock, saving, archives, idle stop
    async def housekeeping(self):
        last_clock = last_archive = time.monotonic()
        while True:
            await asyncio.sleep(BATCH_S)
            self.publish()
            if not hasattr(self, "_status_at") or time.monotonic() - self._status_at > 1:
                self._status_at = time.monotonic()
                self.broadcast({"type": "status", **self.status()})
                await asyncio.to_thread(self.save)
            if time.monotonic() - last_clock > LIVE_CLOCK_SYNC_S:
                last_clock = time.monotonic()
                try:
                    await self.api.sync_clock()
                except Exception:
                    pass
            if time.monotonic() - last_archive > LIVE_ARCHIVE_CHECK_S:
                last_archive = time.monotonic()
                await self.check_archives()

    async def check_archives(self):
        if not self.api.has_archive:
            return
        today = day_start(self.api.now())
        for d0 in range(max(self.range_from, today - 7 * DAY), today, DAY):
            day = iso_day(d0)
            if self.is_archived(day):
                continue
            try:
                if not await self.api.archive_out(day):
                    continue
                await asyncio.to_thread(archive.ensure_day, self.key, day, lambda m, f: None)
            except Exception as e:
                self.notice = f"Archive of {day} not ready yet ({type(e).__name__})"
                continue
            self.archived.add(day)
            f = self.files.pop(day, None)
            shutil.rmtree((f.dir if f else paths.live_dir(self.key) / day), ignore_errors=True)
            self.broadcast({"type": "archived", "day": day})

    def notice_text(self) -> str:
        if self.api.paused_for() > 0:
            return f"{self.api.name} asked to slow down: no requests for {math.ceil(self.api.paused_for())} s"
        if not self.connected:
            return self.notice
        return self.fill_notice

    def fill_total(self, lo: int, hi: int) -> int:
        """Market time the filling covers in all (days that have an archive do not count)."""
        lo = lo // MIN * MIN
        out = 0
        for d0 in range(day_start(lo), hi, DAY):
            if not self.is_archived(iso_day(d0)):
                out += max(0, min(hi, d0 + DAY) - max(lo, d0))
        return out

    def fill_progress(self, t: int):
        if self.fill_task and self.fill_task[0] <= t < self.fill_task[1]:
            self.fill_pos = t

    def fill_details(self, total: int, left: int, upto: int) -> dict:
        """What the filling is doing right now, for the live bar's panel (times in ms of market time)."""
        task = self.fill_task if left else None
        in_piece = max(0, self.fill_pos - task[0]) if task else 0
        done = max(0, total - left) + in_piece
        now = time.monotonic()
        if total != self.fill_samples_total or (self.fill_samples and done < self.fill_samples[-1][1]):
            self.fill_samples.clear()  # what is being filled changed (Fill last, a replay): measure anew
            self.fill_samples_total = total
        self.fill_samples.append((now, done))
        # (over 90 s: Binance's budget is per minute, so filling runs in bursts at the start of each minute)
        while len(self.fill_samples) > 2 and now - self.fill_samples[0][0] > 90:
            self.fill_samples.popleft()
        t0, d0 = self.fill_samples[0]
        speed = (done - d0) / 1000 / (now - t0) if now - t0 >= 10 and done > d0 else self.fill_rate
        if not left:
            speed = 0.0
        # footprints of the last hour: complete when every trade of the last hour is here
        bnow = self.api.now()
        gaps_last = self.gaps(max(bnow - HOUR, self.range_from or 0), upto) if upto else []
        missing_last = sum(b - a for a, b in gaps_last)
        # an hour is fetched from its start and only counts once all of it is in: until the end of the current piece
        # if it holds part of the last hour, else that piece plus what the last hour still misses
        if task and missing_last:
            rest = task[1] - self.fill_pos
            overlaps = any(a < task[1] and b > task[0] for a, b in gaps_last)
            wait_last = rest if overlaps else rest + missing_last
        else:
            wait_last = missing_last
        return {"done": done, "task": task, "pos": self.fill_pos if task else None,
                "piece": (self.fill_pos - task[0]) / (task[1] - task[0]) if task else None,
                "speed": speed, "eta": (left - in_piece) / 1000 / speed if speed > 0 and left else None,
                "last_hour": {"missing": missing_last,
                              "eta": wait_last / 1000 / speed if speed > 0 and missing_last else None}}

    def status(self) -> dict:
        upto, _ = self.snapshot()
        lo, hi = self.fill_window()
        total = self.fill_total(lo, hi)
        left = sum(b - a for a, b in self.missing())
        details = self.fill_details(total, left, upto)
        return {
            "connected": self.connected, "error": self.error, "notice": self.notice_text(),
            "provider": self.api.name, "backfill": self.api.backfill, "recording": self.key in recording_keys(),
            "offset": self.api.offset, "delay": statistics.median(self.delays) if self.delays else None,
            "upto": upto, "disconnects": self.disconnects,
            "fill": {"hours": self.fill_hours, "from": lo, "to": hi, "total": total, "left": left,
                     "task": self.fill_task, "rate": self.fill_rate, **details},
            "weight": {"used": self.api.used_now(), "budget": self.api.budget, "limit": self.api.limit,
                       "paused": self.api.paused_for(), "pauses": self.api.pauses},
            # every stretch with all its trades (days without an archive): browsers that missed a "covered"
            # message (it came while they were loading or reconnecting) catch up from this
            "covered": self.covered_all(),
            "book": self.book.status(),
        }

    def covered_all(self) -> list[list[int]]:
        if not self.range_from or not self.dp:
            return []
        out = []
        for d0 in range(self.range_from, day_start(self.api.now()) + DAY, DAY):
            day = iso_day(d0)
            if not self.is_archived(day):
                out += [[a, b] for a, b in self.covered(day)]
        return out


# ------------------------------------------------------------------ all symbols
_recording_cache: tuple[float, set[str]] = (0.0, set())


def recording_keys() -> set[str]:
    """Instruments being recorded (see instruments.recording), cached for a second."""
    global _recording_cache
    if time.monotonic() - _recording_cache[0] > 1:
        _recording_cache = (time.monotonic(), set(instruments.recording()))
    return _recording_cache[1]


class Hub:
    def __init__(self):
        self.services: dict[str, LiveService] = {}
        self.lock = asyncio.Lock()
        self.reaper: asyncio.Task | None = None

    async def get(self, inst: Instrument) -> LiveService:
        async with self.lock:  # (held only briefly: starting a symbol must not hold up the others)
            s = self.services.get(inst.key)
            if s is None or (s.error and s.starting.done()):
                old = s
                s = self.services[inst.key] = LiveService(inst)
                s.starting = asyncio.create_task(self._start(s, old))
            if self.reaper is None:
                self.reaper = asyncio.create_task(self.reap())
        await asyncio.shield(s.starting)
        await asyncio.wait_for(s.ready.wait(), 45)
        return s

    @staticmethod
    async def _start(s: LiveService, old: LiveService | None):
        if old is not None:
            await old.stop()
        await s.start()

    async def reap(self):
        while True:
            await asyncio.sleep(30)
            async with self.lock:
                rec = recording_keys()
                for sym, s in list(self.services.items()):
                    if sym in rec:
                        continue  # recorded: kept running without browsers
                    if not s.clients and time.monotonic() - s.last_client > IDLE_STOP_S:
                        await s.stop()
                        del self.services[sym]

    async def start_recording(self):
        """Start every instrument that is to be recorded (at app start, and when recording is switched on)."""
        global _recording_cache
        _recording_cache = (0.0, set())
        for key in recording_keys():
            inst = instruments.resolve(key)
            if inst is not None:
                asyncio.create_task(self.get(inst))  # (errors are kept on the service and shown in the status)

    async def stop_all(self):
        for s in self.services.values():
            await s.stop()
        self.services.clear()


hub = Hub()


def feed_bytes(s: LiveService, t0_s: int, t1_s: int, dp: int, dq: int) -> bytes:
    """A live day's trades in [t0, t1) in the browser's feed format (calculated like an archive day)."""
    df = s.trades(t0_s * 1000, t1_s * 1000)
    if df.height == 0:
        return store.feed_bytes(*_empty(), (s.dp, s.dq), (dp, dq))
    _, sec, grid, orders = store.trade_parts(trade_frame(df, s.dp, s.dq), s.dp, s.dq)
    return store.feed_bytes(sec, grid, orders.rename({"ts_ms": "ts"}), (s.dp, s.dq), (dp, dq))


def _empty():
    sec = pl.DataFrame(schema={k: pl.Int64 for k in ("ts", "o", "h", "l", "c", "dhi", "dlo", "bv", "sv", "n", "no")})
    grid = pl.DataFrame(schema={"ts": pl.Int64, "p": pl.Int64, "b": pl.Int64, "s": pl.Int64})
    big = pl.DataFrame(schema={"ts": pl.Int64, "sell": pl.Boolean, "q": pl.Int64, "n": pl.Int64, "vwap": pl.Float64,
                               "pmin": pl.Int64, "pmax": pl.Int64})
    return sec, grid, big
