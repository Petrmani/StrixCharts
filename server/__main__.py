"""Start the StrixCharts server:  python -m server  [--no-browser]"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser

import uvicorn

from . import config


def running_here(port: int) -> dict | None:
    """Info about an StrixCharts server on this port, or None if the port is free / not StrixCharts."""
    try:
        with urllib.request.urlopen(f"http://{config.HOST}:{port}/api/health", timeout=1) as r:
            info = json.load(r)
            return info if info.get("app") in ("strixcharts", "orderflow") else None  # (versions before m20 were "orderflow")
    except Exception:
        return None


class QuietDisconnects(logging.Filter):
    """A browser tab closed abruptly makes Windows report "connection forcibly closed" (WinError 10054) with a long
    traceback. It is harmless; keep it out of the black window."""
    def filter(self, record: logging.LogRecord) -> bool:
        e = record.exc_info[1] if record.exc_info else None
        return not isinstance(e, (ConnectionResetError, ConnectionAbortedError))


def port_free(port: int) -> bool:
    """Whether nothing listens on this port yet."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind((config.HOST, port))
            return True
        except OSError:
            return False


def desktop() -> None:
    """Started by the desktop app: exactly the port it chose, no browser, a line it waits for, then serve.
    The app holds our stdin open; when it closes (the app quit or crashed) the server stops too."""
    from .app import app

    def parent_watch():
        try:
            while sys.stdin.buffer.read(1024):
                pass
        finally:
            os._exit(0)

    threading.Thread(target=parent_watch, daemon=True).start()
    logging.getLogger("asyncio").addFilter(QuietDisconnects())
    server = uvicorn.Server(uvicorn.Config(app, host=config.HOST, port=config.PORT, log_level="warning"))

    async def announce():
        while not server.started:
            await asyncio.sleep(0.05)
        print(f"STRIXCHARTS READY {config.PORT}", flush=True)

    async def run():
        await asyncio.gather(server.serve(), announce())

    asyncio.run(run())


def main() -> None:
    if config.DESKTOP:
        return desktop()
    open_browser = "--no-browser" not in sys.argv
    port = config.PORT

    # Another StrixCharts already on this port? If it is THIS folder, just open it.
    # If it is a different copy (e.g. an older version), use the next free port instead.
    for _ in range(10):
        info = running_here(port)
        if info is None:
            if port_free(port):
                break
            print(f"  Port {port} is used by another program; trying {port + 1}.")
            port += 1
            continue
        if info.get("root") == str(config.ROOT):
            url = f"http://localhost:{port}/"
            print(f"StrixCharts {config.VERSION} is already running at {url}")
            if open_browser:
                webbrowser.open(url)
            return
        print(f"  Port {port} is used by another StrixCharts copy ({info.get('version', 'older version')}); trying {port + 1}.")
        port += 1

    url = f"http://localhost:{port}/"
    if open_browser:
        def _open():
            # open the page only once the server answers (the very first start can take a while), at most 60 s
            for _ in range(240):
                if running_here(port):
                    break
                time.sleep(0.25)
            webbrowser.open(url)
        threading.Thread(target=_open, daemon=True).start()

    from .archive import cleanup_raw
    freed = cleanup_raw()
    if freed:
        print(f"  Freed {freed / 1e6:.0f} MB of downloads that were already converted.")

    print(f"\n  StrixCharts {config.VERSION} is running at {url}\n  Keep this window open. Close it to stop the app.\n")
    logging.getLogger("asyncio").addFilter(QuietDisconnects())
    uvicorn.run("server.app:app", host=config.HOST, port=port, log_level="warning")


if __name__ == "__main__":
    main()
