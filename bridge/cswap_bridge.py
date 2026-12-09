#!/usr/bin/env python3
"""cswap bridge: a Chrome/Brave native messaging host for Lockstep.

The browser starts this process when the extension connects. It tells the
extension which account cswap (realiti4/claude-swap) has active, and runs
`cswap switch <email>` when the extension asks. It also reads First Chair
(`firstchair`) and the default Codex and Grok CLI sign-ins, so the ChatGPT and
Grok tabs can follow the CLI.

Only account metadata crosses the bridge: slot numbers, emails, organization
ids and names, profile names, usage percent and status, and switch results.
Tokens and credentials are dropped here, before anything is written to the
browser. Auth files are read only for the email in them.

Protocol (both directions): a 4-byte native-endian length, then UTF-8 JSON.

Host -> extension
  {"type": "hello", "version": "...", "cswapFound": true, "firstchairFound": true}
  {"type": "active", "number": 5, "email": "...", "orgUuid": "...", "orgName": "..."}
  {"type": "accounts", "accounts": [{number, email, orgUuid, orgName, disabled}]}
  {"type": "error", "message": "...", "service": "chatgpt"|"grok" (when it's about one)}
  {"type": "cli", "service": "chatgpt"|"grok", "found": true,
   "active": {"email": "...", "workspace": "..."} | null,
   "profiles": [{"profile": "personal", "email": "..."|null, "workspace": "..."|null,
                 "usedPercent": 38|null, "status": "ready"|null}],
   "reverted": {...} | null, "repaired": {"email", "target", "at"} | null}
      Sent for each service after hello (and after the cswap messages), then
      again whenever it changes. "found" is true when firstchair or the
      service's default CLI home exists. "active" is the default CLI sign-in
      ($CODEX_HOME or ~/.codex for chatgpt, $GROK_HOME or ~/.grok for grok).
      "workspace" is a Codex sign-in's ChatGPT workspace (tokens.account_id,
      what chatgpt.com's _account cookie names); one email can be in several.
      "reverted" is {"email", "target", "profile", "repairable"} when that
      sign-in has gone back to the one `firstchair auth use` replaced (a
      session that was still running wrote its old login back), else null.
      repairable: First Chair recorded that session and it still runs; the
      bridge then switches back itself (once; a second write-back within five
      minutes is held for the user) and reports it as "repaired" (at: seconds).
      firstchair list and usage run at most once a minute, never with --refresh;
      auth sync only when a default sign-in changes, auth current only while one
      looks reverted (and then once a minute).
      "lastSwitch" is First Chair's last switch of the default sign-in
      ({"email", "profile", "at", "source": "auto"|"user"|null, "reason"}) or null,
      read from its .last-use.json.
  {"type": "result", "reqId": 1, "ok": true, ...}

Extension -> host
  {"cmd": "status", "reqId": n}
  {"cmd": "list", "reqId": n}
  {"cmd": "switch", "email": "...", "reqId": n}
  {"cmd": "browser", "email": "..."}   (informational: the browser is now on this account)
  {"cmd": "cli", "service": "chatgpt"|"grok", "reqId": n}
      -> {"type": "result", "reqId": n, "cmd": "cli", "ok": true,
          "service": ..., "active": ..., "profiles": [...]}
         (an unknown service gives ok: false)
  {"cmd": "use", "service": "chatgpt"|"grok", "email": "...",
   "workspace": "..." (optional), "profile": "..." (optional), "reqId": n}
      Makes the First Chair profile with that email (and workspace, or that
      name) the CLI's default sign-in (`firstchair auth use <provider>
      <profile>`), as `switch` does with cswap.
      -> {"type": "result", "reqId": n, "cmd": "use", "ok": true,
          "profile": "...", "already": bool, "stale": n}, then a fresh "cli"
         message. stale: sessions still on the old sign-in until restarted.

Environment: CSWAP_BIN (path to cswap), FIRSTCHAIR_BIN (path to firstchair),
CODEX_HOME, GROK_HOME, XDG_STATE_HOME, CAS_POLL_SECONDS (default 2.5).
"""

from __future__ import annotations

import base64
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
from typing import Any, BinaryIO

VERSION = "0.3.0"
MAX_INBOUND = 64 * 1024  # the extension only ever sends small commands
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+$")
MAX_EMAIL = 254
MAX_AUTH_FILE = 1024 * 1024  # auth.json is a few KB; refuse anything absurd
FIRSTCHAIR_INTERVAL = 60.0  # seconds between firstchair runs
# Lockstep service -> First Chair provider, and the provider's home variable.
SERVICES = {"chatgpt": "codex", "grok": "grok"}
HOME_VARIABLE = {"codex": ("CODEX_HOME", "~/.codex"), "grok": ("GROK_HOME", "~/.grok")}
PROFILE_NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,31}")  # as First Chair allows
STATUS_RE = re.compile(r"[a-z_]{1,32}")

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


# -------------------------------------------------------------- first chair ---


def find_firstchair() -> str | None:
    env = os.environ.get("FIRSTCHAIR_BIN")
    if env and os.path.isfile(env):
        return env
    found = shutil.which("firstchair")
    if found:
        return found
    for candidate in (
        os.path.expanduser("~/.local/bin/firstchair"),
        "/opt/homebrew/bin/firstchair",
        "/usr/local/bin/firstchair",
        os.path.expanduser("~/AppData/Roaming/Python/Scripts/firstchair.exe"),
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


def run_firstchair(firstchair: str, *args: str, timeout: float = 20) -> Any:
    """Runs firstchair; returns its parsed JSON, or raises RuntimeError."""
    proc = subprocess.run(
        [firstchair, *args],
        check=False,
        capture_output=True,
        text=True,
        timeout=timeout,
        stdin=subprocess.DEVNULL,
    )
    if proc.returncode != 0:
        tail = proc.stderr.strip()[-300:]
        raise RuntimeError(tail or f"firstchair {' '.join(args)} exited {proc.returncode}")
    try:
        return json.loads(proc.stdout)
    except (ValueError, RecursionError):
        raise RuntimeError(f"firstchair {' '.join(args)} printed no JSON") from None


def clean_email(value: Any) -> str | None:
    if isinstance(value, str) and len(value) <= MAX_EMAIL and EMAIL_RE.match(value):
        return value
    return None


def default_home(provider: str) -> str:
    variable, fallback = HOME_VARIABLE[provider]
    return os.environ.get(variable) or os.path.expanduser(fallback)


def profile_home(provider: str, profile: str) -> str | None:
    if not PROFILE_NAME.fullmatch(profile):
        return None
    state = os.environ.get("XDG_STATE_HOME") or ""
    if not os.path.isabs(state):
        state = os.path.expanduser("~/.local/state")
    return os.path.join(state, "firstchair", "accounts", provider, profile)


def last_use(provider: str) -> dict[str, Any] | None:
    """First Chair's record of its last `auth use` (names and emails only), or None."""
    home = profile_home(provider, "x")
    if not home:
        return None
    data = _read_json(os.path.join(os.path.dirname(home), ".last-use.json"))
    if not isinstance(data, dict):
        return None
    previous = data.get("previous") if isinstance(data.get("previous"), dict) else {}
    profile = data.get("profile")
    at = data.get("at")
    stale = data.get("stale")
    return {
        "at": float(at) if isinstance(at, (int, float)) and not isinstance(at, bool) else None,
        "profile": profile if isinstance(profile, str) and PROFILE_NAME.fullmatch(profile) else None,
        "email": clean_email(data.get("email")),
        "previousEmail": clean_email(previous.get("email")),
        # How many sessions the switch left on the old account; None when
        # First Chair couldn't tell (or predates 0.1.0a4).
        "stale": len(stale) if isinstance(stale, list) else None,
        # Who switched: First Chair's automatic switcher ("auto") or a person
        # ("user"); None when First Chair doesn't say. reason: its short why.
        "source": data.get("source") if data.get("source") in ("auto", "user") else None,
        "reason": clean_reason(data.get("reason")),
    }


def clean_reason(value: Any) -> str | None:
    """A switch reason for the browser: one short line, no token-like text."""
    if not isinstance(value, str):
        return None
    line = " ".join(value.split())[:120]
    line = scrub(line, 120) if line else ""
    return line or None


def last_switch(record: dict[str, Any] | None) -> dict[str, Any] | None:
    """The part of First Chair's last switch the browser may show."""
    if not record or not record.get("email"):
        return None
    return {key: record.get(key) for key in ("email", "profile", "at", "source", "reason")}


# `firstchair auth current` is asked at most this often per provider, since
# the poll runs every few seconds.
STALE_CHECK_SECONDS = 60

# When First Chair couldn't list the sessions a switch left behind, a return to
# the old account within this long is taken for one of them writing it back.
# After it, it's the user's own login.
REVERT_WINDOW_SECONDS = 12 * 3600
# A session that keeps writing its login back is switched back at most this often.
REPAIR_INTERVAL_SECONDS = 300


def went_back(active_email: str | None, record: dict[str, Any] | None) -> bool:
    """The default sign-in holds the account `auth use` replaced, not the one it chose."""
    if not active_email or not record or not record["email"] or not record["previousEmail"]:
        return False
    now = active_email.lower()
    return now == record["previousEmail"].lower() and now != record["email"].lower()


def reverted(
    active_email: str | None, record: dict[str, Any] | None, now: float | None = None,
    stale_running: int | None = None,
) -> dict[str, Any] | None:
    """The default sign-in went back to the one `auth use` replaced: a running session wrote it back.

    With the sessions the switch left on the old account recorded, it's a
    revert only while one of them still runs (stale_running, from First
    Chair), and then it's safe to repair on its own. Without that record, a
    return within REVERT_WINDOW_SECONDS is held for the user to judge.
    """
    if not went_back(active_email, record):
        return None
    assert record is not None and active_email is not None
    found = {"email": active_email, "target": record["email"], "profile": record["profile"]}
    if record.get("stale") == 0:
        return None  # No session was left on the old account: going back was the user's doing.
    if record.get("stale") is not None and stale_running is not None:
        if record["stale"] == 0 or stale_running == 0:
            return None
        return {**found, "repairable": True}
    at = record.get("at")
    if at is None or (now if now is not None else time.time()) - at > REVERT_WINDOW_SECONDS:
        return None
    return {**found, "repairable": False}


def _read_json(path: str) -> Any:
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MAX_AUTH_FILE + 1)
        if len(raw) > MAX_AUTH_FILE:
            return None
        return json.loads(raw.decode("utf-8"))
    except (OSError, ValueError, RecursionError):
        return None


def jwt_email(token: Any) -> str | None:
    """The email claim of a JWT. Only the payload is decoded; nothing is verified."""
    if not isinstance(token, str):
        return None
    parts = token.split(".")
    if len(parts) < 2:
        return None
    segment = parts[1]
    try:
        payload = json.loads(base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4)))
    except (ValueError, RecursionError):  # binascii.Error and bad UTF-8 are ValueErrors
        return None
    if not isinstance(payload, dict):
        return None
    email = clean_email(payload.get("email"))
    profile = payload.get("https://api.openai.com/profile")
    if not email and isinstance(profile, dict):
        email = clean_email(profile.get("email"))
    return email


def codex_email(home: str) -> str | None:
    data = _read_json(os.path.join(home, "auth.json"))
    tokens = data.get("tokens") if isinstance(data, dict) else None
    return jwt_email(tokens.get("id_token")) if isinstance(tokens, dict) else None


def grok_email(home: str) -> str | None:
    """The newest sign-in with an email in Grok's auth.json, keyed by "<issuer>::<id>"."""
    data = _read_json(os.path.join(home, "auth.json"))
    if not isinstance(data, dict):
        return None
    best: tuple[str, str] | None = None
    for entry in data.values():
        if not isinstance(entry, dict):
            continue
        email = clean_email(entry.get("email"))
        if not email:
            continue
        created = entry.get("create_time")
        stamp = str(created) if isinstance(created, (str, int, float)) else ""
        if best is None or stamp > best[0]:
            best = (stamp, email)
    return best[1] if best else None


def provider_service(provider: str) -> str | None:
    return next((service for service, value in SERVICES.items() if value == provider), None)


def home_email(provider: str, home: str) -> str | None:
    return codex_email(home) if provider == "codex" else grok_email(home)


WORKSPACE_RE = re.compile(r"[A-Za-z0-9_-]{1,80}")


def home_workspace(provider: str, home: str) -> str | None:
    """The ChatGPT workspace a Codex sign-in is for (tokens.account_id), the id
    chatgpt.com keeps in its _account cookie. One email can be in several."""
    if provider != "codex":
        return None
    data = _read_json(os.path.join(home, "auth.json"))
    tokens = data.get("tokens") if isinstance(data, dict) else None
    if not isinstance(tokens, dict):
        return None
    # chatgpt.com calls a user's own workspace "personal" (its _account cookie
    # holds that word, not the id), so a personal plan reports the same word.
    if jwt_plan(tokens.get("id_token")) in PERSONAL_PLANS:
        return "personal"
    value = tokens.get("account_id")
    return value if isinstance(value, str) and WORKSPACE_RE.fullmatch(value) else None


# ChatGPT plans that are a person's own account rather than a shared workspace.
PERSONAL_PLANS = {"free", "plus", "pro", "go", "prolite", "promax", "pro_lite", "pro_max"}


def jwt_plan(token: Any) -> str | None:
    """chatgpt_plan_type from a Codex id token. Only the payload is decoded."""
    if not isinstance(token, str) or token.count(".") < 1:
        return None
    segment = token.split(".")[1]
    try:
        payload = json.loads(base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4)))
    except (ValueError, RecursionError):
        return None
    auth = payload.get("https://api.openai.com/auth") if isinstance(payload, dict) else None
    plan = auth.get("chatgpt_plan_type") if isinstance(auth, dict) else None
    return plan.lower() if isinstance(plan, str) else None


def same_login(email: str | None, workspace: str | None, other_email: Any, other_workspace: Any) -> bool:
    """Same email, and the same workspace when both name one."""
    if not email or not isinstance(other_email, str) or email.lower() != other_email.lower():
        return False
    return not (workspace and other_workspace) or workspace == other_workspace


# Token-like text scrubbed from First Chair's error output: JWTs, keys and
# tokens with a known prefix, and any run holding a long mixed-case-and-digit
# segment. Paths and hyphenated names (no such segment) stay readable.
SECRETISH = re.compile(
    r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*"
    r"|\b(?:sk|xai|rt|at|sess|ghp|gho|ghs|pk|key)[-_][A-Za-z0-9_\-.]{16,}"
    r"|\bv1\.[A-Za-z0-9_\-.]{20,}"
    r"|[A-Za-z0-9+/]{32,}={1,2}"
    r"|[A-Za-z0-9_+=/.-]*(?=[A-Za-z0-9_+=]*[a-z])(?=[A-Za-z0-9_+=]*[A-Z])(?=[A-Za-z0-9_+=]*[0-9])"
    r"[A-Za-z0-9_+=]{24,}[A-Za-z0-9_+=/.-]*"
)


def scrub(text: str, limit: int = 300) -> str:
    """Error text safe to hand the browser: no token-like runs, bounded length."""
    return SECRETISH.sub("[…]", text)[-limit:]


def profiles_from_list(data: Any) -> dict[str, list[str]]:
    """Profile names per provider from `firstchair auth list` (claude slots are cswap's)."""
    out: dict[str, list[str]] = {provider: [] for provider in HOME_VARIABLE}
    items = data.get("profiles") if isinstance(data, dict) else None
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        provider, profile = item.get("provider"), item.get("profile")
        if (
            isinstance(provider, str) and provider in out
            and isinstance(profile, str) and PROFILE_NAME.fullmatch(profile)
            and profile not in out[provider]
        ):
            out[provider].append(profile)
    return out


def usage_from_report(data: Any) -> dict[str, dict[str, Any]]:
    """usedPercent and status per account key ("codex", "codex:personal") from `auth usage`."""
    out: dict[str, dict[str, Any]] = {}
    items = data.get("accounts") if isinstance(data, dict) else None
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("account"), str):
            continue
        percent = item.get("used_percent")
        if (
            isinstance(percent, bool)
            or not isinstance(percent, (int, float))
            or not math.isfinite(percent)
        ):
            percent = None
        else:
            percent = round(min(max(percent, 0), 1000))
        status = item.get("status")
        out[item["account"][:80]] = {
            "usedPercent": percent,
            "status": status if isinstance(status, str) and STATUS_RE.fullmatch(status) else None,
        }
    return out


# ------------------------------------------------------------------ bridge ---


class Bridge:
    def __init__(
        self, cswap: str | None, poll_seconds: float, firstchair: str | None = None
    ) -> None:
        self.cswap = cswap
        self.firstchair = firstchair
        self.poll_seconds = poll_seconds
        self.last_key: tuple[Any, ...] | None = None
        self.browser_email: str | None = None
        self.last_error: str | None = None
        self.stop = threading.Event()
        # First Chair: cached output, refreshed at most every FIRSTCHAIR_INTERVAL.
        self._fc_lock = threading.Lock()
        self._fc_at: float | None = None
        self._fc_profiles: dict[str, list[str]] = {p: [] for p in HOME_VARIABLE}
        self._fc_usage: dict[str, dict[str, Any]] = {}
        self._fc_error: str | None = None
        self._cli_sent: dict[str, str] = {}
        # One at a time: the poll thread and command threads all read and switch the CLI.
        self._cli_lock = threading.RLock()
        self._synced: dict[str, tuple[int, int, int]] = {}
        self._sync_failed: dict[str, tuple[tuple[int, int, int], float]] = {}
        self._repaired: dict[str, dict[str, Any]] = {}
        self._repair_tried: dict[str, float] = {}
        # A write-back came again right after a repair: wait for the user.
        self._held: dict[str, bool] = {}
        self._stale_cache: dict[str, tuple[Any, float, int | None]] = {}
        self._reported: dict[str, str] = {}

    # ---- First Chair and the default CLI sign-ins

    def refresh_firstchair(self, force: bool = False) -> None:
        """Runs firstchair if the cache is stale. A failure empties the profiles."""
        if not self.firstchair:
            return
        with self._fc_lock:
            now = time.monotonic()
            if not force and self._fc_at is not None and now - self._fc_at < FIRSTCHAIR_INTERVAL:
                return
            self._fc_at = now
            try:
                profiles = profiles_from_list(run_firstchair(self.firstchair, "auth", "list"))
                usage = usage_from_report(run_firstchair(self.firstchair, "auth", "usage"))
            except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
                self._fc_profiles = {p: [] for p in HOME_VARIABLE}
                self._fc_usage = {}
                message = f"firstchair failed: {scrub(str(exc))}"
                if message != self._fc_error:  # once per distinct failure
                    self._fc_error = message
                    send({"type": "error", "message": message})
                return
            self._fc_error = None
            self._fc_profiles, self._fc_usage = profiles, usage

    def report(self, key: str, message: str | None, service: str | None = None) -> None:
        """Sends a First Chair error once per kind until it clears, not on every poll."""
        if message is None:
            self._reported.pop(key, None)
            return
        if self._reported.get(key) != message:
            self._reported[key] = message
            send({"type": "error", "message": message, **({"service": service} if service else {})})

    def sync_default(self, provider: str) -> bool:
        """Saves the default sign-in's tokens into its First Chair profile when the file changed.

        Providers rotate refresh tokens, so until then the default copy is the
        only live one: a session writing an old account back would lose it.
        Returns False when it tried and failed.
        """
        if not self.firstchair or self._fc_error:
            return True  # Already failing: one error is enough.
        try:
            info = os.stat(os.path.join(default_home(provider), "auth.json"))
        except OSError:
            return True
        # Size and inode too: atomic replacements change the inode even within one mtime tick.
        stamp = (info.st_mtime_ns, info.st_size, info.st_ino)
        if self._synced.get(provider) == stamp:
            return True
        failed = self._sync_failed.get(provider)
        if failed and failed[0] == stamp and time.monotonic() - failed[1] < FIRSTCHAIR_INTERVAL:
            return False  # Same file failed a moment ago: retry once a minute, not every poll.
        try:
            run_firstchair(self.firstchair, "auth", "sync", provider)
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
            self._sync_failed[provider] = (stamp, time.monotonic())
            self.report(f"sync:{provider}", f"firstchair failed: auth sync {provider}: {scrub(str(exc), 200)}",
                        provider_service(provider))
            return False
        self._sync_failed.pop(provider, None)
        self._synced[provider] = stamp
        self.report(f"sync:{provider}", None)
        return True

    def stale_running(self, provider: str, email: str | None, record: dict[str, Any] | None) -> int | None:
        """How many sessions the last switch left on the old account still run, or None.

        Asked only when the default looks reverted, and at most once a minute
        for the same record and login.
        """
        if not self.firstchair or not record or not record.get("stale") or not went_back(email, record):
            return None
        key = (record.get("at"), (email or "").lower())
        cached = self._stale_cache.get(provider)
        if cached and cached[0] == key and time.monotonic() - cached[1] < STALE_CHECK_SECONDS:
            return cached[2]
        try:
            current = run_firstchair(self.firstchair, "auth", "current", provider)
        except (RuntimeError, OSError, subprocess.TimeoutExpired):
            current = None
        value = current.get("staleRunning") if isinstance(current, dict) else None
        count = value if isinstance(value, int) and not isinstance(value, bool) else None
        self._stale_cache[provider] = (key, time.monotonic(), count)
        return count

    def cli_snapshot(self, service: str) -> dict[str, Any]:
        """What the browser may know about one service's CLI sign-ins."""
        provider = SERVICES[service]
        home = default_home(provider)
        email = home_email(provider, home)
        workspace = home_workspace(provider, home) if email else None
        record = last_use(provider)
        with self._fc_lock:
            names = list(self._fc_profiles.get(provider, []))
            usage = dict(self._fc_usage)
        profiles = []
        for name in names:
            path = profile_home(provider, name)
            standing = usage.get(f"{provider}:{name}", {})
            profiles.append({
                "profile": name,
                "email": home_email(provider, path) if path else None,
                "workspace": home_workspace(provider, path) if path else None,
                "usedPercent": standing.get("usedPercent"),
                "status": standing.get("status"),
            })
        return {
            "service": service,
            "found": bool(self.firstchair) or os.path.isdir(home),
            "active": ({"email": email, "workspace": workspace} if workspace else {"email": email}) if email else None,
            "profiles": profiles,
            "reverted": reverted(email, record, stale_running=self.stale_running(provider, email, record)),
            "repaired": self._repaired.get(provider),
            "lastSwitch": last_switch(record),
        }

    def repair(self, service: str, snapshot: dict[str, Any]) -> dict[str, Any]:
        """Puts back a First Chair switch that a session it left on the old account undid.

        Once per write-back. If it's written back again within
        REPAIR_INTERVAL_SECONDS of a repair, that terminal keeps doing it: hold
        and wait for the user (Switch back, a pick in the popup, or auth use).
        """
        provider = SERVICES[service]
        found = snapshot.get("reverted")
        if not found:
            self._held.pop(provider, None)
            return snapshot
        if not found.get("repairable") or not found.get("profile") or not self.firstchair or self._fc_error:
            return snapshot
        if self._held.get(provider):
            return snapshot
        if time.time() - self._repair_tried.get(provider, 0) < REPAIR_INTERVAL_SECONDS:
            self._held[provider] = True
            return snapshot
        self._repair_tried[provider] = time.time()
        try:
            run_firstchair(self.firstchair, "auth", "use", provider, found["profile"], timeout=30)
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
            self._held[provider] = True
            self.report(f"repair:{provider}", f"firstchair failed: auth use {provider}: {scrub(str(exc), 200)}", service)
            return snapshot
        self.report(f"repair:{provider}", None)
        self._repaired[provider] = {"email": found["email"], "target": found["target"], "at": time.time()}
        return self.cli_snapshot(service)

    def publish_cli(self, force: bool = False) -> None:
        self.refresh_firstchair()
        with self._cli_lock:
            for service in SERVICES:
                provider = SERVICES[service]
                synced = self.sync_default(provider)
                snapshot = self.cli_snapshot(service)
                if synced:  # Never overwrite a login whose newest tokens aren't saved yet.
                    snapshot = self.repair(service, snapshot)
                key = json.dumps(snapshot, sort_keys=True)
                if force or key != self._cli_sent.get(service):
                    self._cli_sent[service] = key
                    send({"type": "cli", **snapshot})

    def cli_loop(self) -> None:
        first = True
        while first or not self.stop.wait(self.poll_seconds):
            try:
                self.publish_cli(force=first)
            except Exception as exc:  # noqa: BLE001 -- never let the Claude side die with it
                message = f"cli check failed: {type(exc).__name__}"
                if message != self._fc_error:
                    self._fc_error = message
                    send({"type": "error", "message": message})
            first = False

    def use(self, msg: dict[str, Any], reply: dict[str, Any]) -> None:
        """Switches the CLI's default sign-in to the First Chair profile with this email.

        `workspace` picks between profiles of one email in several ChatGPT
        workspaces; `profile` names one outright (Switch back sends it).
        """
        service = msg.get("service")
        email = clean_email(msg.get("email"))
        workspace = msg.get("workspace") if isinstance(msg.get("workspace"), str) else None
        if workspace and not WORKSPACE_RE.fullmatch(workspace):
            workspace = None
        wanted = msg.get("profile") if isinstance(msg.get("profile"), str) else None
        if not isinstance(service, str) or service not in SERVICES:
            send({**reply, "ok": False, "error": "Unknown service."})
            return
        if not email:
            send({**reply, "ok": False, "error": "Not an email address."})
            return
        if not self.firstchair:
            send({**reply, "ok": False, "error": "firstchair not found on this computer."})
            return
        provider = SERVICES[service]
        try:
            self.refresh_firstchair(force=True)
            if self._fc_error:  # say what failed, not "no login for that email"
                send({**reply, "ok": False, "error": self._fc_error})
                return
            with self._cli_lock:
                # The user chose: drop any hold, repair note or cached revert check.
                self._held.pop(provider, None)
                self._repaired.pop(provider, None)
                self._stale_cache.pop(provider, None)
                self._repair_tried.pop(provider, None)
                snapshot = self.cli_snapshot(service)
                matches = [p for p in snapshot["profiles"]
                           if same_login(email, workspace, p["email"], p.get("workspace"))]
                if wanted:
                    matches = [p for p in matches if p["profile"] == wanted]
                exact = [p for p in matches if workspace and p.get("workspace") == workspace]
                active = snapshot["active"] or {}
                if not exact and not workspace and not wanted and active.get("workspace"):
                    # Unpinned: prefer the workspace Codex is already on, never move it.
                    exact = [p for p in matches if p.get("workspace") == active["workspace"]]
                chosen = exact or matches
                names = [p["profile"] for p in chosen]
                # "Already there" by email, and by workspace only when the request
                # pinned one (a workspace, or a profile that names one).
                pinned = workspace or ((chosen[0].get("workspace") if chosen else None) if wanted else None)
                here = same_login(email, pinned, active.get("email"), active.get("workspace"))
                # Already there, unless a stale session wrote it back and a profile can
                # take it: then switch, so First Chair's record names the user's choice
                # and the bridge doesn't "repair" it away.
                written_back = snapshot["reverted"] is not None
                if here and not (written_back and names):
                    send({**reply, "ok": True, "profile": None, "already": True})
                    return
                if not names:
                    where = f" in workspace {workspace}" if workspace else ""
                    send({**reply, "ok": False, "error": f"No First Chair login for {email}{where}."})
                    return
                result = run_firstchair(self.firstchair, "auth", "use", provider, names[0], timeout=30)
                # Sessions on the old sign-in keep it until restarted; say how many.
                left = set()
                if isinstance(result, dict):
                    for key in ("runningPids", "callerPids"):
                        if isinstance(result.get(key), list):
                            left.update(p for p in result[key] if isinstance(p, int))
                send({**reply, "ok": True, "profile": names[0], "already": here, "stale": len(left)})
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
            send({**reply, "ok": False, "error": scrub(str(exc))})
            return
        self.publish_cli()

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
        if cmd == "cli":
            service = msg.get("service")
            if not isinstance(service, str) or service not in SERVICES:
                send({**reply, "ok": False, "error": "Unknown service."})
                return
            try:
                self.refresh_firstchair()
                # Wait briefly for a poll in progress, but don't let a slow
                # First Chair make the popup's request time out.
                locked = self._cli_lock.acquire(timeout=5)
                try:
                    snapshot = self.cli_snapshot(service)
                finally:
                    if locked:
                        self._cli_lock.release()
                send({**reply, "ok": True, **snapshot})
            except Exception as exc:  # noqa: BLE001
                send({**reply, "ok": False, "error": f"cli check failed: {type(exc).__name__}"})
            return
        if cmd == "use":
            self.use(msg, reply)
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
        send({
            "type": "hello",
            "version": VERSION,
            "cswapFound": bool(self.cswap),
            "firstchairFound": bool(self.firstchair),
        })
        if self.cswap:
            self.publish_if_changed(force=True)
            try:
                code, data, _err = run_cswap(self.cswap, "list")
                if code == 0:
                    send({"type": "accounts", "accounts": accounts_from_list(data)})
            except (OSError, subprocess.TimeoutExpired):
                pass
            threading.Thread(target=self.poll_loop, daemon=True).start()
        # Started after the cswap messages so they keep coming first.
        threading.Thread(target=self.cli_loop, daemon=True).start()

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
    bridge = Bridge(find_cswap(), min(max(poll, 0.5), 300.0), find_firstchair())
    try:
        return bridge.run(sys.stdin.buffer)
    except BrokenPipeError:
        return 0


if __name__ == "__main__":
    sys.exit(main())
