"""Download Binance USD-M futures aggTrades archives and turn them into the compact day store.

Functions take an instrument key ("binance-usdm:BTCUSDT", see instruments.py). Only Binance USD-M has a free daily
trade archive; for other providers there is no history to download.

Flow per day: download zip (checksum verified) -> read trades -> store.build_day (verified)
-> delete the zip. Days saved by m01/m02 (data/trades/*.parquet) are migrated without re-downloading.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import ssl
import threading
import zipfile
from datetime import date, timedelta
from pathlib import Path
from typing import Callable

import httpx
import polars as pl
import truststore

from . import paths, store
from .normalized import check_trades
from .config import DATA_DIR, OLD_TRADES_DIR, TMP_DIR
from .providers import binance_usdm

Progress = Callable[[str, float | None], None]  # (message, fraction 0..1 or None)

_day_locks: dict[tuple[str, str], threading.Lock] = {}
_locks_guard = threading.Lock()


class ArchiveError(Exception):
    pass


def _lock_for(key: str, day: str) -> threading.Lock:
    with _locks_guard:
        return _day_locks.setdefault((key, day), threading.Lock())


def day_range(start: date, end: date) -> list[date]:
    return [start + timedelta(days=i) for i in range((end - start).days + 1)]


def old_trades_path(key: str, day: str) -> Path:
    """Days saved by m01/m02 (Binance only, before providers existed)."""
    return OLD_TRADES_DIR / paths.split_key(key)[1] / f"{day}.parquet"


def is_cached(key: str, day: str) -> bool:
    if paths.split_key(key)[0] == binance_usdm.ID:
        return store.is_complete(key, day)
    # built from recordings: still the same recordings?
    try:
        return store.is_complete(key, day) and store.read_meta(key, day).get("recorded_runs") == _recorded_runs(key, day)
    except (OSError, ValueError):
        return False


def _recorded_runs(key: str, day: str) -> list[list[int]] | None:
    """Stretches of the day whose every trade was recorded (live mode, see live.DayFiles), or None."""
    f = paths.live_dir(key) / day / "runs.json"
    if not f.exists():
        return None
    return [[r["t0"], r["t1"]] for r in json.loads(f.read_text())["runs"]]


def recorded_summary(key: str, days: list[str]) -> dict:
    """How much of each day was recorded (ms), for providers without an archive."""
    out = {}
    for day in days:
        runs = _recorded_runs(key, day) or []
        out[day] = {"recorded_ms": sum(b - a for a, b in runs), "runs": runs}
    return out


def _build_recorded(key: str, day: str, progress: Progress) -> None:
    """A finished day of a provider without an archive, from what live mode recorded. Time that was not recorded
    has no trades in the store: the chart shows it as a gap, never as zero."""
    from . import live  # (live imports this module)

    symbol = paths.split_key(key)[1]
    runs = _recorded_runs(key, day)
    if not runs:
        raise ArchiveError(f"Nothing was recorded for {symbol} on {day}. Hyperliquid has no trade archive: only time "
                           "StrixCharts was connected (Live, or Record) has trades.")
    saved = json.loads((paths.live_dir(key) / day / "runs.json").read_text())
    files = sorted((paths.live_dir(key) / day).glob("[0-2][0-9].parquet"))
    if not files:
        raise ArchiveError(f"No trades were recorded for {symbol} on {day} (the market was quiet while recording).")
    progress(f"Building {symbol} {day} from its recordings...", None)
    df = pl.concat([pl.read_parquet(f) for f in files]).unique("id", keep="first").sort("id")
    trades = live.trade_frame(df, saved["dp"], saved["dq"])
    store.build_day(key, day, trades, {"source": "recorded", "recorded_runs": runs,
                                       "recorded_ms": sum(b - a for a, b in runs)})
    from . import bars  # (bars imports this module)
    bars.forget(key)  # the day may have been built before from fewer recordings


def _download(key: str, day: str, progress: Progress) -> Path:
    symbol = paths.split_key(key)[1]
    url = binance_usdm.archive_url(symbol, day)
    name = url.rsplit("/", 1)[1]
    dest = paths.raw_dir(key) / name
    if dest.exists():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)

    # truststore = use the Windows certificate store (works behind antivirus / company HTTPS inspection)
    ssl_ctx = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    with httpx.Client(timeout=httpx.Timeout(30.0, read=120.0), follow_redirects=True,
                      verify=ssl_ctx) as client:
        cs = client.get(url + ".CHECKSUM")
        if cs.status_code == 404:
            raise ArchiveError(
                f"No Binance archive for {symbol} on {day}. Archives appear the day after; "
                "very recent dates or dates before the symbol was listed are not available."
            )
        cs.raise_for_status()
        expected = cs.text.split()[0].strip().lower()

        part = dest.with_suffix(".zip.part")
        sha = hashlib.sha256()
        with client.stream("GET", url) as r:
            r.raise_for_status()
            total = int(r.headers.get("Content-Length", 0)) or None
            done = 0
            with open(part, "wb") as f:
                for chunk in r.iter_bytes(1 << 20):
                    f.write(chunk)
                    sha.update(chunk)
                    done += len(chunk)
                    mb = f"{done / 1e6:.0f}" + (f" / {total / 1e6:.0f}" if total else "")
                    progress(f"Downloading {symbol} {day}: {mb} MB", done / total if total else None)

    if sha.hexdigest() != expected:
        part.unlink(missing_ok=True)
        raise ArchiveError(f"Checksum mismatch for {name}; please try again.")
    part.replace(dest)
    return dest


def _read_zip(key: str, day: str, zip_path: Path) -> pl.DataFrame:
    work = TMP_DIR / f"{paths.days_dir(key).parent.parent.name}-{paths.days_dir(key).name}-{day}"  # (no ":" on disk)
    work.mkdir(parents=True, exist_ok=True)
    try:
        with zipfile.ZipFile(zip_path) as zf:
            member = next(n for n in zf.namelist() if n.endswith(".csv"))
            csv_path = work / "trades.csv"
            with zf.open(member) as src, open(csv_path, "wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)

        # Older archives have no header row; newer ones do.
        with open(csv_path, "r", encoding="utf-8") as f:
            has_header = not f.readline()[:1].isdigit()

        cols = ["agg_trade_id", "price", "quantity", "first_trade_id",
                "last_trade_id", "transact_time", "is_buyer_maker"]
        lf = pl.scan_csv(
            csv_path,
            has_header=has_header,
            new_columns=cols,
            schema_overrides={"agg_trade_id": pl.Int64, "price": pl.Float64, "quantity": pl.Float64,
                              "transact_time": pl.Int64, "is_buyer_maker": pl.String},
        )
        ts = pl.col("transact_time")
        df = (
            lf.select(
                id=pl.col("agg_trade_id"),
                # guard: some Binance archives use microseconds
                ts=pl.when(ts > 10**14).then(ts // 1000).otherwise(ts),
                price=pl.col("price"),
                qty=pl.col("quantity"),
                buyer_maker=pl.col("is_buyer_maker").str.to_lowercase() == "true",
            )
            .collect()
            .sort("id")  # exchange order = true trade sequence
            .drop("id")
        )
    finally:
        shutil.rmtree(work, ignore_errors=True)
    if df.height == 0:
        raise ArchiveError(f"Archive for {paths.split_key(key)[1]} {day} is empty.")
    return check_trades(df, f"archive {key} {day}")


def cleanup_raw() -> int:
    """Delete downloaded zips (and m01/m02 files) whose day is already in the new store. Returns bytes freed."""
    freed = 0
    for z in DATA_DIR.glob(f"{binance_usdm.ID}/raw/*/*-aggTrades-*.zip"):
        symbol, day = z.parent.name, z.stem.rsplit("-aggTrades-", 1)[-1]
        if is_cached(f"{binance_usdm.ID}:{symbol}", day):
            freed += z.stat().st_size
            z.unlink(missing_ok=True)
    for f in OLD_TRADES_DIR.glob("*/*.parquet"):
        if is_cached(f"{binance_usdm.ID}:{f.parent.name}", f.stem):
            freed += f.stat().st_size
            f.unlink(missing_ok=True)
    return freed


def ensure_day(key: str, day: str, progress: Progress) -> None:
    """Make sure one day is in the store. Raw inputs are deleted once the day is built and verified."""
    provider, symbol = paths.split_key(key)
    if provider != binance_usdm.ID:
        with _lock_for(key, day):
            if not is_cached(key, day):
                try:
                    _build_recorded(key, day, progress)
                except store.StoreError as e:
                    raise ArchiveError(str(e)) from e
        return
    with _lock_for(key, day):
        if is_cached(key, day):
            return
        old = old_trades_path(key, day)
        try:
            if old.exists():
                progress(f"Upgrading stored data for {symbol} {day}...", None)
                store.build_day(key, day, pl.read_parquet(old))
                old.unlink(missing_ok=True)
            else:
                # (days stored by m03-m07 come through here too: they lack data the replay needs)
                zip_path = _download(key, day, progress)
                progress(f"Processing {symbol} {day}...", None)
                store.build_day(key, day, _read_zip(key, day, zip_path))
                zip_path.unlink(missing_ok=True)
        except store.StoreError as e:
            raise ArchiveError(str(e)) from e
