"""Live mode for a provider without past trades, against a local stand-in for Hyperliquid (no network):
    python -m tests.hl_standin_test

The stand-in streams trades every 0.2 s (after first sending a snapshot of older trades), stays quiet for a while,
then drops the connection. Minutes are shortened to 5 s so it runs in about half a minute. Checks:
  1. the run starts on the first whole "minute" after subscribing; the older snapshot is left out; ids run on
  2. quiet time while connected counts as covered (it is known that nothing traded)
  3. a dropped connection ends the run: browsers get "restart", the hole stays uncovered, the old run is on disk
  4. candles come without buy/sell split and traded value (None), with the trade count
  5. the order book (asked for once a second) reaches a subscribed browser as a full copy, then as changes
  3b. a stalled connection (open, silent, no pongs) stops coverage at once and is replaced within ~15 s
"""
import asyncio
import json
import os
import socket
import tempfile
import threading
import time
from pathlib import Path

PORT = 8791
os.environ["ORDERFLOW_HL_REST"] = f"http://127.0.0.1:{PORT}"
os.environ["ORDERFLOW_HL_WS"] = f"ws://127.0.0.1:{PORT}/ws"

import uvicorn  # noqa: E402
from fastapi import FastAPI, WebSocket  # noqa: E402

from server import instruments, live, paths  # noqa: E402
from server.instruments import Instrument  # noqa: E402

COIN = "xyz:GOLD"
fails = 0


def check(ok: bool, text: str) -> None:
    global fails
    print(("ok   " if ok else "FAIL ") + text)
    fails += not ok


# ------------------------------------------------------------------ the stand-in
mock = FastAPI()
ctl = {"quiet_until": 0.0, "drop": False, "book": 0, "freeze": 0.0}


@mock.post("/info")
async def info(body: dict):
    if body["type"] == "meta":
        return {"universe": [{"name": COIN, "szDecimals": 4, "maxLeverage": 25}]}
    if body["type"] == "candleSnapshot":
        r = body["req"]
        t = r["startTime"] // 60000 * 60000
        return [{"t": t, "T": t + 59999, "s": COIN, "i": "1m", "o": "3700.1", "c": "3700.5", "h": "3701.0",
                 "l": "3699.9", "v": "1.2345", "n": 17}]
    if body["type"] == "l2Book":
        ctl["book"] += 1
        k = ctl["book"] % 3  # the book changes a little each time
        return {"coin": COIN, "time": int(time.time() * 1000),
                "levels": [[{"px": f"{3700 - i * 0.1:.1f}", "sz": f"{1 + i + k:.4f}", "n": 1} for i in range(20)],
                           [{"px": f"{3700.1 + i * 0.1:.1f}", "sz": f"{2 + i:.4f}", "n": 1} for i in range(20)]]}
    return {}


@mock.websocket("/ws")
async def ws(sock: WebSocket):
    await sock.accept()
    sub = json.loads(await sock.receive_text())
    await sock.send_json({"channel": "subscriptionResponse", "data": sub})
    now = int(time.time() * 1000)
    # a snapshot of "recent" trades from before the connection (may be incomplete: must not count)
    await sock.send_json({"channel": "trades", "data": [
        {"coin": COIN, "side": "B", "px": "3699.0", "sz": "0.5", "time": now - 12000 + i, "hash": "x", "tid": 99 + i}
        for i in range(3)]})
    i = 0
    while not ctl["drop"]:
        await asyncio.sleep(0.2)
        if ctl["freeze"]:
            # a stalled connection: open, but nothing comes through any more, not even pongs (the stand-in's
            # event loop is blocked, so it cannot answer pings either)
            secs, ctl["freeze"] = ctl["freeze"], 0.0
            time.sleep(secs)
            break
        if time.time() < ctl["quiet_until"]:
            continue
        i += 1
        await sock.send_json({"channel": "trades", "data": [
            {"coin": COIN, "side": "A" if i % 2 else "B", "px": "3700.1", "sz": "0.0100", "time": int(time.time() * 1000),
             "hash": "y", "tid": 1000 + i}]})
    ctl["drop"] = False
    await sock.close()


def serve():
    uvicorn.Server(uvicorn.Config(mock, host="127.0.0.1", port=PORT, log_level="warning")).run()


# ------------------------------------------------------------------ the test
async def main():
    live.MIN = 5_000  # 5-second "minutes"
    inst = Instrument(key=f"hyperliquid:{COIN}", provider="hyperliquid", venue="Hyperliquid HIP-3 · XYZ", symbol=COIN,
                      display=COIN, kind="hip3", underlying="", quote="USDC", tick=0.1, precision=1, qty_decimals=4,
                      is_proxy=True, status="TRADING", ref_price=3700.0, volume_24h=None, listed_at=None)
    s = live.LiveService(inst)
    browser: asyncio.Queue = asyncio.Queue()
    s.clients.add(browser)
    t_start = int(time.time() * 1000)
    await s.start()
    await asyncio.wait_for(s.ready.wait(), 20)
    check(s.dp == 2 and s.dq == 4, f"decimals from szDecimals: price {s.dp}, quantity {s.dq}")
    run1 = s.run_t0
    check(run1 % live.MIN == 0 and run1 > s.subscribed_at >= t_start - 1000,
          f"run starts on the first whole minute after subscribing ({run1 - s.subscribed_at} ms later)")
    await asyncio.sleep(live.MIN / 1000 * 1.6)
    with s.mem_lock:
        ids, ts = list(s.mem.a), list(s.mem.T)
    check(ids and all(b == a + 1 for a, b in zip(ids, ids[1:])), f"{len(ids)} trades, ids run on")
    check(ids and min(ts) >= run1, "the older snapshot is left out")

    # 2) quiet time
    ctl["quiet_until"] = time.time() + 6
    last_trade = max(ts)
    await asyncio.sleep(5)
    upto, _ = s.snapshot()
    check(upto > last_trade + 2000, f"quiet but connected: covered up to {upto - last_trade} ms after the last trade")

    # 3) dropped connection
    await asyncio.sleep(2)
    ctl["drop"] = True
    deadline = time.time() + 20
    while time.time() < deadline and s.run_t0 == run1:
        await asyncio.sleep(0.2)
    run2 = s.run_t0
    msgs = []
    while not browser.empty():
        msgs.append(browser.get_nowait())
    restart = [m for m in msgs if m and m.get("type") == "restart"]
    check(run2 > run1 and bool(restart), f"reconnect starts a new run and tells the browsers: {restart[0]['message'][:60] if restart else None}...")
    day = live.iso_day(run1)
    saved = s.day_files(day).covered()
    check(saved and saved[0][0] == run1 and saved[-1][1] <= run2, f"first run saved: {[(a - run1, b - run1) for a, b in saved]} ms")
    await asyncio.sleep(live.MIN / 1000 * 1.5)
    cov = s.covered(day)
    hole = [(a, b) for (_, a), (b, _) in zip(cov, cov[1:])]
    check(len(cov) >= 2 and hole and hole[0][1] == run2, f"the hole stays uncovered: {[(a - run1, b - run1) for a, b in hole]} ms")

    # 3b) a stalled connection: never drops, sends nothing
    run2 = s.run_t0
    await asyncio.sleep(live.MIN / 1000 * 1.2)
    frozen_at = int(time.time() * 1000)
    ctl["freeze"] = 25.0
    await asyncio.sleep(6)
    upto_a, _ = s.snapshot()
    await asyncio.sleep(4)
    upto_b, _ = s.snapshot()
    check(upto_b == upto_a and upto_a <= frozen_at + 2500,
          f"stalled: coverage stops at {upto_a - frozen_at} ms after the stall and does not grow ({upto_b - upto_a} ms)")
    deadline, said = time.time() + 40, ""
    while time.time() < deadline and s.run_t0 == run2:
        if "stopped answering" in s.notice:
            said = s.notice
        await asyncio.sleep(0.5)
    check(bool(said), f"stalled: the unanswered ping closes the connection (\"{said}\")")
    check(s.run_t0 > run2 and s.run_t0 - frozen_at < 45_000,
          f"stalled: noticed and reconnected, new run {(s.run_t0 - frozen_at) / 1000:.0f} s after the stall")
    cov = s.covered(live.iso_day(frozen_at))
    inside = [(a, b) for a, b in cov if a < frozen_at + 20_000 and b > frozen_at + 3000]
    check(not inside, f"the stalled time is not covered: {[(a - frozen_at, b - frozen_at) for a, b in inside]}")

    # 4) candles
    c = await s.api.candles(run1 // 60000 * 60000, run1 // 60000 * 60000 + 60000)
    check(len(c) == 1 and c[0].buy_volume is None and c[0].quote_volume is None and c[0].trades == 17,
          f"candles: buy {c[0].buy_volume}, traded value {c[0].quote_volume}, trades {c[0].trades}")

    # 5) order book
    q: asyncio.Queue = asyncio.Queue()
    s.book.subscribe(q)
    got = []
    t = time.time()
    while time.time() - t < 4:
        try:
            got.append(await asyncio.wait_for(q.get(), 1.5))
        except asyncio.TimeoutError:
            pass
    kinds = [m["kind"] for m in got]
    snap = next((m for m in got if m["kind"] == "snap"), None)
    check(kinds[:1] == ["snap"] and "diff" in kinds and snap and len(snap["b"]) == 20 and len(snap["a"]) == 20,
          f"book: {kinds}, {len(snap['b']) if snap else 0}/{len(snap['a']) if snap else 0} levels")
    s.book.unsubscribe(q)
    await s.stop()


def run():
    with tempfile.TemporaryDirectory() as tmp:
        paths.DATA_DIR = Path(tmp)
        instruments.DB_FILE = Path(tmp) / "app.sqlite3"
        threading.Thread(target=serve, daemon=True).start()
        for _ in range(50):
            with socket.socket() as so:
                if so.connect_ex(("127.0.0.1", PORT)) == 0:
                    break
            time.sleep(0.1)
        asyncio.run(main())
        instruments.set_recording("hyperliquid:xyz:GOLD", True)
        on = instruments.recording()
        instruments.set_recording("hyperliquid:xyz:GOLD", False)
        check("hyperliquid:xyz:GOLD" in on and not instruments.recording(), "recording list: on, then off")
    raise SystemExit(1 if fails else 0)


run()
