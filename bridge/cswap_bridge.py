#!/usr/bin/env python3
"""cswap bridge: a Chrome/Brave native messaging host for Lockstep.

The browser starts this process when the extension connects. It tells the
extension which account cswap (realiti4/claude-swap) has active, and runs
`cswap switch <email>` when the extension asks.

Only account metadata crosses the bridge: slot numbers, emails, organization
ids and names, and switch results. Tokens, credentials and usage figures are
dropped here, before anything is written to the browser.

Protocol (both directions): a 4-byte native-endian length, then UTF-8 JSON.

Host -> extension
  {"type": "hello", "version": "...", "cswapFound": true}
  {"type": "active", "number": 5, "email": "...", "orgUuid": "...", "orgName": "..."}
  {"type": "accounts", "accounts": [{number, email, orgUuid, orgName, disabled}]}
  {"type": "error", "message": "..."}
  {"type": "result", "reqId": 1, "ok": true, ...}

Extension -> host
  {"cmd": "status", "reqId": n}
  {"cmd": "list", "reqId": n}
  {"cmd": "switch", "email": "...", "reqId": n}
  {"cmd": "browser", "email": "..."}   (informational: the browser is now on this account)

Environment: CSWAP_BIN (path to cswap), CAS_POLL_SECONDS (default 2.5).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
from typing import Any, BinaryIO

VERSION = "0.1.0"
MAX_INBOUND = 64 * 1024  # the extension only ever sends small commands
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+$")

_write_lock = threading.Lock()


# ----------------------------------------------------------------- framing ---


def read_message(stream: BinaryIO) -> dict[str, Any] | None:
    """One message from the browser, or None at end of input."""
    header = stream.read(4)
    if len(header) < 4:
        return None
    (length,) = struct.unpack("=I", header)
    if length > MAX_INBOUND:
        raise ValueError(f"message too large ({length} bytes)")
    body = stream.read(length)
    if len(body) < length:
        return None
    value = json.loads(body.decode("utf-8"))  # UnicodeDecodeError is a ValueError
    return value if isinstance(value, dict) else {}


def encode_message(message: dict[str, Any]) -> bytes:
    body = json.dumps(message, separators=(",", ":")).encode("utf-8")
    return struct.pack("=I", len(body)) + body


def send(message: dict[str, Any], stream: BinaryIO | None = None) -> None:
    out = stream or sys.stdout.buffer
    data = encode_message(message)
    with _write_lock:
        out.write(data)
        out.flush()


# ------------------------------------------------------------------- cswap ---


def find_cswap() -> str | None:
    env = os.environ.get("CSWAP_BIN")
    if env and os.path.isfile(env):
        return env
    found = shutil.which("cswap")
    if found:
        return found
    # Browsers start native hosts with a short PATH; look where uv/pipx put tools.
    for candidate in (
        os.path.expanduser("~/.local/bin/cswap"),
        "/opt/homebrew/bin/cswap",
        "/usr/local/bin/cswap",
        os.path.expanduser("~/AppData/Roaming/Python/Scripts/cswap.exe"),
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


def run_cswap(cswap: str, *args: str, timeout: float = 30) -> tuple[int, Any, str]:
    """Runs cswap with --json; returns (returncode, parsed stdout or None, stderr tail)."""
    proc = subprocess.run(
        [cswap, *args, "--json"],
        check=False,
        capture_output=True,
        text=True,
        timeout=timeout,
        stdin=subprocess.DEVNULL,
    )
    try:
        data = json.loads(proc.stdout) if proc.stdout.strip() else None
    except json.JSONDecodeError:
        data = None
    return proc.returncode, data, proc.stderr.strip()[-300:]


def _str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def pick_account(raw: Any) -> dict[str, Any]:
    """Whitelist: the only account fields that may reach the browser."""
    if not isinstance(raw, dict):
        return {}
    number = raw.get("number")
    return {
        "number": number if isinstance(number, int) and not isinstance(number, bool) else None,
        "email": _str(raw.get("email")),
        "orgUuid": _str(raw.get("organizationUuid")),
        "orgName": _str(raw.get("organizationName")),
        "disabled": bool(raw.get("disabled", False)),
    }


def active_from_status(data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict):
        return None
    active = data.get("active")
    picked = pick_account(active)
    return picked if picked.get("email") else None


def accounts_from_list(data: Any) -> list[dict[str, Any]]:
    if not isinstance(data, dict) or not isinstance(data.get("accounts"), list):
        return []
    return [a for a in (pick_account(x) for x in data["accounts"]) if a.get("email")]


# ------------------------------------------------------------------ bridge ---


class Bridge:
    def __init__(self, cswap: str | None, poll_seconds: float) -> None:
        self.cswap = cswap
        self.poll_seconds = poll_seconds
        self.last_key: tuple[Any, ...] | None = None
        self.browser_email: str | None = None
        self.last_error: str | None = None
        self.stop = threading.Event()

    def status(self) -> dict[str, Any] | None:
        if not self.cswap:
            return None
        code, data, err = run_cswap(self.cswap, "status")
        if code != 0:
            raise RuntimeError(err or f"cswap status exited {code}")
        if data is None:
            raise RuntimeError("cswap status --json printed no JSON; is cswap up to date?")
        return active_from_status(data)

    def publish_if_changed(self, force: bool = False) -> None:
        try:
            active = self.status()
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
            message = f"cswap status failed: {exc}"
            if message != self.last_error:  # once per distinct failure, not every poll
                self.last_error = message
                send({"type": "error", "message": message})
            self.last_key = None
            return
        self.last_error = None
        if not active:
            return
        key = (active["number"], (active["email"] or "").lower(), active["orgUuid"])
        if force or key != self.last_key:
            self.last_key = key
            send({"type": "active", **active})

    def poll_loop(self) -> None:
        while not self.stop.wait(self.poll_seconds):
            self.publish_if_changed()

    def handle(self, msg: dict[str, Any]) -> None:
        cmd = msg.get("cmd")
        req = msg.get("reqId")
        reply: dict[str, Any] = {"type": "result", "reqId": req, "cmd": cmd}
        if cmd == "browser":
            email = msg.get("email")
            self.browser_email = email if isinstance(email, str) else None
            return
        if not self.cswap:
            send({**reply, "ok": False, "error": "cswap not found on this computer."})
            return
        try:
            if cmd == "status":
                send({**reply, "ok": True, "active": self.status(), "browser": self.browser_email})
            elif cmd == "list":
                code, data, err = run_cswap(self.cswap, "list")
                if code != 0:
                    send({**reply, "ok": False, "error": err or f"cswap list exited {code}"})
                else:
                    send({**reply, "ok": True, "accounts": accounts_from_list(data)})
            elif cmd == "switch":
                email = msg.get("email")
                if not isinstance(email, str) or not EMAIL_RE.match(email) or email.startswith("-"):
                    send({**reply, "ok": False, "error": "Not an email address."})
                    return
                code, _data, err = run_cswap(self.cswap, "switch", email, timeout=60)
                if code != 0:
                    send({**reply, "ok": False, "error": err or f"cswap switch exited {code}"})
                    return
                active = self.status()
                send({**reply, "ok": True, "active": active})
                self.publish_if_changed()
            else:
                send({**reply, "ok": False, "error": f"Unknown command: {cmd!r}"})
        except (OSError, subprocess.TimeoutExpired, RuntimeError) as exc:
            send({**reply, "ok": False, "error": str(exc)})

    def run(self, stdin: BinaryIO) -> int:
        send({"type": "hello", "version": VERSION, "cswapFound": bool(self.cswap)})
        if self.cswap:
            self.publish_if_changed(force=True)
            try:
                code, data, _err = run_cswap(self.cswap, "list")
                if code == 0:
                    send({"type": "accounts", "accounts": accounts_from_list(data)})
            except (OSError, subprocess.TimeoutExpired):
                pass
            threading.Thread(target=self.poll_loop, daemon=True).start()

        while True:
            try:
                msg = read_message(stdin)
            except (ValueError, json.JSONDecodeError) as exc:
                send({"type": "error", "message": f"bad message: {exc}"})
                return 1
            if msg is None:  # the browser closed the port
                self.stop.set()
                return 0
            # cswap switch can take a while; keep reading while it runs.
            threading.Thread(target=self.handle, args=(msg,), daemon=True).start()


def main() -> int:
    # The browser passes the caller's origin as argv[1]. The host manifest's
    # allowed_origins already limits callers to our extension, so it is unused.
    try:
        poll = float(os.environ.get("CAS_POLL_SECONDS", "2.5"))
    except ValueError:
        poll = 2.5
    if poll != poll:  # NaN
        poll = 2.5
    bridge = Bridge(find_cswap(), min(max(poll, 0.5), 300.0))
    try:
        return bridge.run(sys.stdin.buffer)
    except BrokenPipeError:
        return 0


if __name__ == "__main__":
    sys.exit(main())
