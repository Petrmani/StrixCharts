import os
import sys
from pathlib import Path

# The app's own files (web/, README.md): next to server/, or inside the desktop build (PyInstaller unpacks to _MEIPASS)
ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent.parent))
# Downloaded and recorded data: data/ next to Start.bat, or the desktop app's folder in the user profile (the
# installed program folder is read-only)
DATA_DIR = Path(os.environ["ORDERFLOW_DATA_DIR"]) if os.environ.get("ORDERFLOW_DATA_DIR") else ROOT / "data"
DESKTOP = os.environ.get("ORDERFLOW_DESKTOP") == "1"  # started by the desktop app (see desktop/main.js)
OLD_TRADES_DIR = DATA_DIR / "trades"  # m01/m02 format, migrated automatically
TMP_DIR = DATA_DIR / "tmp"
WEB_DIR = ROOT / "web"                # built frontend (shipped, no Node needed)

VERSION = "v1.0"

HOST = "127.0.0.1"
# Set ORDERFLOW_PORT to run a second copy (e.g. an older version) side by side.
PORT = int(os.environ.get("ORDERFLOW_PORT", "8765"))

ARCHIVE_BASE = os.environ.get("ORDERFLOW_ARCHIVE_BASE", "https://data.binance.vision/data/futures/um/daily/aggTrades")

# Live data (the environment variables only exist for tests against a local stand-in for Binance)
BINANCE_REST = os.environ.get("ORDERFLOW_BINANCE_REST", "https://fapi.binance.com")
BINANCE_WS = os.environ.get("ORDERFLOW_BINANCE_WS", "wss://fstream.binance.com/market/ws")
# the order book's depth stream is on Binance's "public" address (the "market" one does not carry it)
BINANCE_DEPTH_WS = os.environ.get("ORDERFLOW_BINANCE_DEPTH_WS", "wss://fstream.binance.com/public/ws")
# Hyperliquid (public info API and websocket; the environment variables only exist for tests against a stand-in)
HL_REST = os.environ.get("ORDERFLOW_HL_REST", "https://api.hyperliquid.xyz")
HL_WS = os.environ.get("ORDERFLOW_HL_WS", "wss://api.hyperliquid.xyz/ws")
# test hooks (losing an order book update on purpose): only when this is set
TEST_HOOKS = os.environ.get("ORDERFLOW_TEST") == "1"
LIVE_WEIGHT_SHARE = 0.95         # Binance counts request weight per minute for the whole connection (other programs
                                 # on it too) and reports it with every answer: stay below this share of the limit
LIVE_FILL_SHARE = 0.90           # background filling stops here, so what the chart waits for never queues behind it
LIVE_ARCHIVE_CHECK_S = int(os.environ.get("ORDERFLOW_ARCHIVE_CHECK_S", "600"))
LIVE_CLOCK_SYNC_S = int(os.environ.get("ORDERFLOW_CLOCK_SYNC_S", "300"))
LIVE_TRADES_DAYS = 2             # Binance only hands out single trades for the last 2 days

# Instruments come from the providers themselves (see instruments.py and providers/); data folders per provider
# and instrument are in paths.py.

# Timeframes in seconds. Candles are built directly from trades, so sub-minute works too.
TIMEFRAMES = {
    "5s": 5, "15s": 15, "30s": 30,
    "1m": 60, "5m": 300, "15m": 900, "30m": 1800,
    "1h": 3600, "4h": 14400, "1d": 86400,
}

MAX_DAYS = 31

# Big orders kept per day for trade bubbles: the largest X% of orders
# (an "order" = all fills on one side in the same millisecond, i.e. one market order sweeping levels).
BIG_ORDER_TOP_PCT = 0.1
