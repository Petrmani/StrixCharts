"""Hyperliquid's request weight is limited per IP: every client of the app shares one budget (no network):
    python -m tests.hl_budget_test"""
import asyncio
import time

from server.providers import hyperliquid
from server.providers.hyperliquid import Budget

fails = 0


def check(ok: bool, text: str) -> None:
    global fails
    print(("ok   " if ok else "FAIL ") + text)
    fails += not ok


async def main():
    b = Budget(limit=100, share=1.0, window=1.0)  # 100 weight per second, to keep the test short
    t0 = time.monotonic()
    await asyncio.gather(b.take(60), b.take(30))
    check(time.monotonic() - t0 < 0.2 and b.used_now() == 90, f"two clients within the budget go at once ({b.used_now()} used)")
    await b.take(60)  # would make 150: must wait for the first ones to leave the window
    waited = time.monotonic() - t0
    check(0.9 <= waited < 1.6, f"over the budget: waited {waited:.2f} s for the window to move on")
    check(b.used_now() <= 100, f"never more than the budget in a window ({b.used_now()})")
    a1, a2 = hyperliquid.Api("BTC"), hyperliquid.Api("xyz:GOLD")
    await hyperliquid.BUDGET.take(7)
    check(a1.used_now() == a2.used_now() >= 7, f"every instrument's client sees the same count ({a1.used_now()}, {a2.used_now()})")
    await a1.close(); await a2.close()


asyncio.run(main())
raise SystemExit(1 if fails else 0)
