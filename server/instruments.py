"""The instrument registry: every instrument each provider offers, loaded from the provider itself (never a fixed
list) and kept in SQLite (data/app.sqlite3), so the app still starts with the last known list when a provider does
not answer.

An instrument's key is "<provider>:<symbol>", for example "binance-usdm:BTCUSDT". The API also accepts a bare symbol
when exactly one provider has it (links and bookmarks from before providers existed say symbol=BTCUSDT).
"""
from __future__ import annotations

import sqlite3
import threading
import time
from dataclasses import asdict, dataclass

from .config import DATA_DIR

DB_FILE = DATA_DIR / "app.sqlite3"


@dataclass(frozen=True)
class Instrument:
    key: str                 # "<provider>:<symbol>"
    provider: str            # provider id, e.g. "binance-usdm"
    venue: str               # where it trades, as people name it, e.g. "Binance USD-M futures"
    symbol: str              # the provider's own name, used in its API
    display: str             # what the symbol list shows
    kind: str                # "crypto" or "tradfi"
    underlying: str          # the provider's underlying type, e.g. "COIN", "EQUITY", "COMMODITY" ("" if unknown)
    quote: str               # quote / margin asset, e.g. "USDT"
    tick: float              # price tick size
    precision: int           # price decimals (from the tick)
    qty_decimals: int        # quantity decimals (from the lot step)
    is_proxy: bool           # a perpetual that tracks a traditional asset: not the asset's own market data
    status: str              # the provider's trading status, e.g. "TRADING"
    ref_price: float | None  # a recent price (for sensible defaults such as the ladder grouping); None if unknown
    volume_24h: float | None  # quote volume over the last 24 h; None if unknown
    listed_at: int | None    # listing time, epoch ms; None if unknown

    def public(self) -> dict:
        return asdict(self)


def make_key(provider: str, symbol: str) -> str:
    return f"{provider}:{symbol}"


_COLUMNS = [f for f in Instrument.__dataclass_fields__]
_lock = threading.Lock()
_cache: dict[str, Instrument] | None = None


def _connect() -> sqlite3.Connection:
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB_FILE, timeout=10)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("""CREATE TABLE IF NOT EXISTS instruments (
        key TEXT PRIMARY KEY, provider TEXT NOT NULL, venue TEXT NOT NULL, symbol TEXT NOT NULL, display TEXT NOT NULL,
        kind TEXT NOT NULL, underlying TEXT NOT NULL, quote TEXT NOT NULL, tick REAL NOT NULL, precision INTEGER NOT NULL,
        qty_decimals INTEGER NOT NULL, is_proxy INTEGER NOT NULL, status TEXT NOT NULL, ref_price REAL,
        volume_24h REAL, listed_at INTEGER)""")
    db.execute("""CREATE TABLE IF NOT EXISTS recording (key TEXT PRIMARY KEY, since INTEGER NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS provider_refresh (
        provider TEXT PRIMARY KEY, refreshed_at INTEGER NOT NULL, count INTEGER NOT NULL, error TEXT)""")
    return db


def _load() -> dict[str, Instrument]:
    global _cache
    with _lock:
        if _cache is None:
            with _connect() as db:
                rows = db.execute(f"SELECT {', '.join(_COLUMNS)} FROM instruments").fetchall()
            _cache = {r[0]: _row(r) for r in rows}
        return _cache


def _row(r: tuple) -> Instrument:
    d = dict(zip(_COLUMNS, r))
    d["is_proxy"] = bool(d["is_proxy"])
    return Instrument(**d)


def replace_provider(provider: str, instruments: list[Instrument]) -> None:
    """Store a provider's full list (instruments it no longer offers are dropped)."""
    global _cache
    with _lock, _connect() as db:
        db.execute("DELETE FROM instruments WHERE provider = ?", (provider,))
        db.executemany(f"INSERT INTO instruments ({', '.join(_COLUMNS)}) VALUES ({', '.join('?' * len(_COLUMNS))})",
                       [tuple(getattr(i, c) for c in _COLUMNS) for i in instruments])
        db.execute("INSERT OR REPLACE INTO provider_refresh VALUES (?, ?, ?, NULL)",
                   (provider, int(time.time() * 1000), len(instruments)))
        _cache = None


def record_error(provider: str, error: str) -> None:
    with _lock, _connect() as db:
        db.execute("""INSERT INTO provider_refresh VALUES (?, 0, 0, ?)
                      ON CONFLICT(provider) DO UPDATE SET error = excluded.error""", (provider, error))


def refresh_state() -> dict[str, dict]:
    with _lock, _connect() as db:
        rows = db.execute("SELECT provider, refreshed_at, count, error FROM provider_refresh").fetchall()
    return {p: {"refreshed_at": t or None, "count": n, "error": e} for p, t, n, e in rows}


def recording() -> dict[str, int]:
    """Instruments the app keeps recording while it runs (key -> since, epoch ms), whether or not a chart shows them."""
    with _lock, _connect() as db:
        return dict(db.execute("SELECT key, since FROM recording").fetchall())


def set_recording(key: str, on: bool) -> None:
    with _lock, _connect() as db:
        if on:
            db.execute("INSERT OR IGNORE INTO recording VALUES (?, ?)", (key, int(time.time() * 1000)))
        else:
            db.execute("DELETE FROM recording WHERE key = ?", (key,))


def all_instruments() -> list[Instrument]:
    return sorted(_load().values(), key=lambda i: (i.provider, i.kind, -(i.volume_24h or 0), i.symbol))


def resolve(name: str) -> Instrument | None:
    """An instrument by key, or by bare symbol when exactly one provider has it."""
    found = _load()
    if name in found:
        return found[name]
    matches = [i for i in found.values() if i.symbol == name]
    return matches[0] if len(matches) == 1 else None


def default_key() -> str | None:
    """The instrument a new chart opens with: the one with the most volume (no fixed symbol)."""
    items = list(_load().values())
    if not items:
        return None
    return max(items, key=lambda i: (i.volume_24h or 0, i.kind == "crypto", -len(i.key))).key

