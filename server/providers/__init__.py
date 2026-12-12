"""Market data providers. Each one lists its own instruments (see instruments.py) and keeps its data in its own folder
(see paths.py); data of different providers is never combined.

A provider module offers:
    ID, VENUE                       its id (the first part of instrument keys) and the name shown to people
    async list_instruments()        every instrument it offers now, as instruments.Instrument
    live_api(symbol)                the client live mode uses (see live.LiveService for what it must offer)
"""
from __future__ import annotations

from types import ModuleType

from . import binance_usdm, hyperliquid

PROVIDERS: dict[str, ModuleType] = {binance_usdm.ID: binance_usdm, hyperliquid.ID: hyperliquid}
