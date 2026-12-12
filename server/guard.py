"""Who may talk to the local server, and how pages may behave.

- Host: only localhost names (127.0.0.1, localhost, [::1]). A web page on another site cannot reach the server
  through DNS rebinding (its requests would carry that site's name).
- Origin: a request or websocket sent by a page must come from a localhost page. Another site's page cannot read
  live data or change drawings and recording through the visitor's browser.
- Token (desktop app only, ORDERFLOW_TOKEN set): every request must carry the launch's token cookie, which only the
  app's own window has. Other programs on this computer get 403.
- Content-Security-Policy on pages: scripts and connections only from the app itself, nothing embedded, no plugins.
"""
from __future__ import annotations

import hmac
import os
from http.cookies import SimpleCookie
from urllib.parse import urlsplit

LOCAL_NAMES = {"127.0.0.1", "localhost", "[::1]", "::1"}
TOKEN = os.environ.get("ORDERFLOW_TOKEN") or None
COOKIE = "strix_token"

CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
       "font-src 'self' data:; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; object-src 'none'; "
       "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
PAGE_HEADERS = [(b"content-security-policy", CSP.encode()), (b"x-content-type-options", b"nosniff"),
                (b"referrer-policy", b"no-referrer"), (b"x-frame-options", b"DENY")]


def _host_name(value: str) -> str:
    """"localhost:8765" -> "localhost"; "[::1]:8765" -> "[::1]"."""
    if value.startswith("["):
        return value.split("]")[0] + "]"
    return value.rsplit(":", 1)[0] if value.count(":") == 1 else value


def check(headers: dict[str, str], token: str | None = TOKEN) -> str | None:
    """Why this request is refused, or None if it may go on."""
    if _host_name(headers.get("host", "")) not in LOCAL_NAMES:
        return "unknown host"
    origin = headers.get("origin")
    if origin and origin != "null" and (urlsplit(origin).hostname or "") not in {"127.0.0.1", "localhost", "::1"}:
        return "request from another site"
    if token is not None:
        jar = SimpleCookie()
        try:
            jar.load(headers.get("cookie", ""))
        except Exception:
            return "no token"
        got = jar.get(COOKIE)
        if got is None or not hmac.compare_digest(got.value, token):
            return "no token"
    return None


class Guard:
    """ASGI middleware applying check() to every HTTP request and websocket, and the page headers to HTML."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        why = check(headers)
        if why is not None:
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008, "reason": why})
                return
            body = f"Refused: {why}".encode()
            await send({"type": "http.response.start", "status": 403,
                        "headers": [(b"content-type", b"text/plain; charset=utf-8"), (b"content-length", str(len(body)).encode())]})
            await send({"type": "http.response.body", "body": body})
            return
        if scope["type"] == "http":
            async def send_with_headers(msg):
                if msg["type"] == "http.response.start":
                    ctype = dict(msg.get("headers", [])).get(b"content-type", b"")
                    if ctype.startswith(b"text/html"):
                        msg = {**msg, "headers": [*msg.get("headers", []), *PAGE_HEADERS]}
                await send(msg)
            return await self.app(scope, receive, send_with_headers)
        return await self.app(scope, receive, send)
