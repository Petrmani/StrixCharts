"""Who may talk to the local server (server/guard.py), no network:  python -m tests.guard_test"""
from server.guard import check

fails = 0


def expect(headers: dict, token, ok: bool, text: str) -> None:
    global fails
    why = check(headers, token)
    good = (why is None) == ok
    print(("ok   " if good else "FAIL ") + f"{text}: {why or 'allowed'}")
    fails += not good


expect({"host": "127.0.0.1:8765"}, None, True, "the app's own page")
expect({"host": "localhost:5173", "origin": "http://localhost:5173"}, None, True, "the dev server (another local port)")
expect({"host": "[::1]:8765"}, None, True, "IPv6 localhost")
expect({"host": "evil.example:8765"}, None, False, "DNS rebinding (another site's name)")
expect({"host": "127.0.0.1:8765", "origin": "https://evil.example"}, None, False, "a request from another site's page")
expect({"host": "127.0.0.1:8765", "origin": "http://127.0.0.1.evil.example"}, None, False, "a look-alike origin")
expect({"host": "127.0.0.1:38765"}, "s3cret", False, "desktop mode without the token cookie")
expect({"host": "127.0.0.1:38765", "cookie": "strix_token=wrong"}, "s3cret", False, "desktop mode with a wrong token")
expect({"host": "127.0.0.1:38765", "cookie": "a=1; strix_token=s3cret"}, "s3cret", True, "desktop mode with the token")
raise SystemExit(1 if fails else 0)
