"""Where each instrument's data lives. Every provider has its own folder, so datasets never mix:

data/<provider>/days/<symbol>/<YYYY-MM-DD>/   the day store (see store.py)
data/<provider>/live/<symbol>/<YYYY-MM-DD>/   trades fetched live for days without an archive (see live.py)
data/<provider>/raw/<symbol>/                 downloaded archives, deleted once converted (see archive.py)
data/<provider>/drawings/<symbol>.json        the chart's drawings

An instrument key is "<provider>:<symbol>" (see instruments.py). Symbols may contain ":" (Hyperliquid's "xyz:GOLD"),
which Windows does not allow in file names, so it is written as "~" on disk.
"""
from __future__ import annotations

import shutil
from pathlib import Path

from .config import DATA_DIR


def split_key(key: str) -> tuple[str, str]:
    """"binance-usdm:BTCUSDT" -> ("binance-usdm", "BTCUSDT")."""
    provider, _, symbol = key.partition(":")
    if not provider or not symbol:
        raise ValueError(f"Not an instrument key: {key!r}")
    return provider, symbol


def _safe(symbol: str) -> str:
    return symbol.replace(":", "~")


def provider_dir(provider: str) -> Path:
    return DATA_DIR / provider


def days_dir(key: str) -> Path:
    provider, symbol = split_key(key)
    return provider_dir(provider) / "days" / _safe(symbol)


def live_dir(key: str) -> Path:
    provider, symbol = split_key(key)
    return provider_dir(provider) / "live" / _safe(symbol)


def raw_dir(key: str) -> Path:
    provider, symbol = split_key(key)
    return provider_dir(provider) / "raw" / _safe(symbol)


def drawings_file(key: str) -> Path:
    provider, symbol = split_key(key)
    return provider_dir(provider) / "drawings" / f"{_safe(symbol)}.json"


def migrate_legacy(provider: str) -> list[str]:
    """Versions up to v1.0 only knew Binance USD-M and kept data/days, data/live, data/raw and data/drawings without a
    provider level. Move them under data/<provider>/ once (nothing is downloaded again). Returns what was moved."""
    moved = []
    for name in ("days", "live", "raw", "drawings"):
        old = DATA_DIR / name
        if not old.is_dir():
            continue
        new = provider_dir(provider) / name
        new.mkdir(parents=True, exist_ok=True)
        for item in old.iterdir():
            target = new / item.name
            if target.exists():
                continue  # (already there: keep the newer layout's copy)
            shutil.move(str(item), str(target))
            moved.append(f"{name}/{item.name}")
        if not any(old.iterdir()):
            old.rmdir()
    return moved
