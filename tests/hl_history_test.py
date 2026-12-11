"""History of a provider without an archive = what was recorded (no network):  python -m tests.hl_history_test

Two stretches of a past day are recorded the way live mode saves them (live.DayFiles). History must:
  - build the day from them (footprint, candles), with no candles where nothing was recorded (never zero-filled)
  - say how much was recorded
  - rebuild when more was recorded for that day; refuse a day with nothing recorded, in plain words
"""
import tempfile
from datetime import date, datetime, timezone
from pathlib import Path

from server import archive, bars, live, paths, store

KEY, DAY = "hyperliquid:xyz:GOLD", "2026-11-20"
fails = 0


def check(ok: bool, text: str) -> None:
    global fails
    print(("ok   " if ok else "FAIL ") + text)
    fails += not ok


def record(files: live.DayFiles, t0: int, t1: int, first_id: int, price: int) -> int:
    """Trades every 2 s in [t0, t1), as live mode saves them; returns the next id."""
    t = live.Trades()
    a = first_id
    for i, ms in enumerate(range(t0, t1, 2000)):
        t.add(a, ms + 137, price + (i % 7), 1000 + i % 3, i % 2 == 0)  # price units (dp=2), qty units (dq=4)
        a += 1
    files.add(t, t0, t1)
    return a


with tempfile.TemporaryDirectory() as tmp:
    paths.DATA_DIR = Path(tmp)
    d0 = int(datetime(2026, 11, 20, tzinfo=timezone.utc).timestamp() * 1000)
    H = live.HOUR
    f = live.DayFiles(KEY, DAY, 2, 4)
    nxt = record(f, d0 + 9 * H, d0 + 11 * H, 10_000, 370_000)        # 09:00-11:00 recorded
    nxt = record(f, d0 + 14 * H, d0 + 14 * H + 30 * 60_000, nxt + 1_000_000, 371_000)  # 14:00-14:30, a later run

    check(not archive.is_cached(KEY, DAY), "not built yet")
    archive.ensure_day(KEY, DAY, lambda m, p: None)
    meta = store.read_meta(KEY, DAY)
    check(meta.get("source") == "recorded" and meta.get("recorded_ms") == 2.5 * H,
          f"built from recordings: {meta.get('recorded_ms', 0) / H} h recorded")
    c = bars.candles(KEY, date.fromisoformat(DAY), date.fromisoformat(DAY), 3600)
    hours = [(t - d0 // 1000) // 3600 for t in c["t"]]
    check(hours == [9, 10, 14], f"hourly candles only where recorded: hours {hours}")
    check(all(v > 0 for v in c["v"]), "no zero-volume candles filled in")
    fp = bars.footprint(KEY, date.fromisoformat(DAY), date.fromisoformat(DAY), 3600, 0.01, d0 // 1000, d0 // 1000 + 86400)
    check(len(fp.get("t", fp.get("candles", [1]))) > 0, "footprint available for the recorded time")
    s = archive.recorded_summary(KEY, [DAY, "2026-11-21"])
    check(s[DAY]["recorded_ms"] == 2.5 * H and s["2026-11-21"]["recorded_ms"] == 0, f"summary: {s[DAY]['recorded_ms'] / H} h, next day 0")

    # more recorded later for that day: rebuilt
    record(f, d0 + 20 * H, d0 + 21 * H, nxt + 1_000_000, 372_000)
    check(not archive.is_cached(KEY, DAY), "new recordings make the built day stale")
    archive.ensure_day(KEY, DAY, lambda m, p: None)
    c = bars.candles(KEY, date.fromisoformat(DAY), date.fromisoformat(DAY), 3600)
    check([(t - d0 // 1000) // 3600 for t in c["t"]] == [9, 10, 14, 20], "rebuilt with the new hour")

    try:
        archive.ensure_day(KEY, "2026-11-21", lambda m, p: None)
        check(False, "a day with nothing recorded is refused")
    except archive.ArchiveError as e:
        check("Nothing was recorded" in str(e), f"a day with nothing recorded is refused: {e}")

raise SystemExit(1 if fails else 0)
