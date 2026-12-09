"""Tests for bridge/cswap_bridge.py against a fake cswap. Run: python3 -m unittest discover -s tests"""

from __future__ import annotations

import base64
import json
import os
import struct
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
BRIDGE = ROOT / "bridge" / "cswap_bridge.py"
sys.path.insert(0, str(ROOT / "bridge"))

import cswap_bridge

# Synthetic accounts; the token fields must never reach the browser.
FAKE_CSWAP = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json, os, sys
    state = os.environ["FAKE_STATE"]
    active = int(open(state).read().strip() or "1")
    accounts = [
        {"number": 1, "email": "ada.tester@example.com", "organizationUuid": "org-aaaa",
         "organizationName": "Ada Org", "accessToken": "TOKEN-1", "usage": {"pct": 50}},
        {"number": 2, "email": "bo.sample@example.org", "organizationUuid": "org-bbbb",
         "organizationName": "Bo Org", "refreshToken": "TOKEN-2", "disabled": True},
    ]
    args = sys.argv[1:]
    if args[0] == "status":
        a = dict(accounts[active - 1], active=True)
        print(json.dumps({"schemaVersion": 1, "active": a, "oauthToken": "TOKEN-X"}))
    elif args[0] == "list":
        print(json.dumps({"schemaVersion": 1, "accounts": accounts}))
    elif args[0] == "switch":
        target = args[1]
        for a in accounts:
            if a["email"] == target:
                open(state, "w").write(str(a["number"]))
                print(json.dumps({"switched": True}))
                break
        else:
            print("no such account", file=sys.stderr)
            sys.exit(1)
    """
)


def frame(msg: dict) -> bytes:
    body = json.dumps(msg).encode()
    return struct.pack("=I", len(body)) + body


class FramingTest(unittest.TestCase):
    def test_round_trip(self) -> None:
        import io

        data = cswap_bridge.encode_message({"a": "é"})
        self.assertEqual(cswap_bridge.read_message(io.BytesIO(data)), {"a": "é"})

    def test_eof_and_oversize(self) -> None:
        import io

        self.assertIsNone(cswap_bridge.read_message(io.BytesIO(b"")))
        with self.assertRaises(ValueError):
            cswap_bridge.read_message(io.BytesIO(struct.pack("=I", 10_000_000)))

    def test_whitelist_drops_tokens(self) -> None:
        picked = cswap_bridge.pick_account(
            {"number": 3, "email": "x@example.com", "accessToken": "T", "usage": {}}
        )
        self.assertEqual(set(picked), {"number", "email", "orgUuid", "orgName", "disabled"})
        self.assertIsNone(cswap_bridge.pick_account({"number": True})["number"])

    def test_bad_utf8_is_a_value_error(self) -> None:
        import io

        body = b'{"cmd":"\xff"}'
        with self.assertRaises(ValueError):
            cswap_bridge.read_message(io.BytesIO(struct.pack("=I", len(body)) + body))


class PollErrorTest(unittest.TestCase):
    """A broken cswap is reported once, not every poll; recovery is announced."""

    def test_error_once_then_recovers(self) -> None:
        sent: list[dict] = []
        outputs = [(1, None, "boom"), (1, None, "boom"), (0, None, ""),
                   (0, {"active": {"number": 2, "email": "bo.sample@example.org"}}, "")]
        original_send, original_run = cswap_bridge.send, cswap_bridge.run_cswap
        cswap_bridge.send = lambda m, stream=None: sent.append(m)
        cswap_bridge.run_cswap = lambda *a, **k: outputs.pop(0)
        try:
            bridge = cswap_bridge.Bridge("/fake/cswap", 1)
            for _ in range(4):
                bridge.publish_if_changed()
        finally:
            cswap_bridge.send, cswap_bridge.run_cswap = original_send, original_run
        self.assertEqual([m["type"] for m in sent], ["error", "error", "active"])
        self.assertIn("boom", sent[0]["message"])
        self.assertIn("no JSON", sent[1]["message"])
        self.assertEqual(sent[2]["number"], 2)


class BridgeProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        tmp = Path(self.tmp.name)
        self.state = tmp / "active"
        self.state.write_text("1")
        cswap = tmp / "cswap"
        cswap.write_text(FAKE_CSWAP)
        cswap.chmod(0o755)
        env = {
            "PATH": "/usr/bin:/bin",
            "HOME": str(tmp),  # keep the real ~/.codex, ~/.grok and firstchair out of it
            "FIRSTCHAIR_BIN": "/nonexistent/firstchair",
            "CSWAP_BIN": str(cswap),
            "FAKE_STATE": str(self.state),
            "CAS_POLL_SECONDS": "0.5",
        }
        self.proc = subprocess.Popen(
            [sys.executable, "-I", str(BRIDGE), "chrome-extension://test/"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env=env,
        )
        self.raw: list[bytes] = []

    def tearDown(self) -> None:
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()
        self.proc.stdin.close()
        self.proc.stdout.close()
        self.tmp.cleanup()

    def recv(self) -> dict:
        header = self.proc.stdout.read(4)
        self.assertEqual(len(header), 4, "bridge closed early")
        (n,) = struct.unpack("=I", header)
        body = self.proc.stdout.read(n)
        self.raw.append(body)
        return json.loads(body)

    def recv_until(self, pred, limit: int = 20) -> dict:
        for _ in range(limit):
            msg = self.recv()
            if pred(msg):
                return msg
        self.fail("expected message never arrived")

    def send(self, msg: dict) -> None:
        self.proc.stdin.write(frame(msg))
        self.proc.stdin.flush()

    def test_session(self) -> None:
        hello = self.recv()
        self.assertEqual(hello["type"], "hello")
        self.assertTrue(hello["cswapFound"])

        active = self.recv()
        self.assertEqual(active["type"], "active")
        self.assertEqual(active["number"], 1)
        self.assertEqual(active["email"], "ada.tester@example.com")
        self.assertEqual(active["orgUuid"], "org-aaaa")

        accounts = self.recv()
        self.assertEqual(accounts["type"], "accounts")
        self.assertEqual([a["number"] for a in accounts["accounts"]], [1, 2])
        self.assertTrue(accounts["accounts"][1]["disabled"])

        # cswap switches on its own (as `cswap auto` would): the bridge notices.
        self.state.write_text("2")
        moved = self.recv_until(lambda m: m["type"] == "active")
        self.assertEqual(moved["email"], "bo.sample@example.org")

        # Reverse sync: the extension asks for a switch.
        self.send({"cmd": "switch", "email": "ada.tester@example.com", "reqId": 7})
        result = self.recv_until(lambda m: m.get("reqId") == 7)
        self.assertTrue(result["ok"])
        self.assertEqual(result["active"]["number"], 1)
        self.assertEqual(self.state.read_text(), "1")

        # Unknown account and option injection are refused.
        self.send({"cmd": "switch", "email": "nobody@example.net", "reqId": 8})
        self.assertFalse(self.recv_until(lambda m: m.get("reqId") == 8)["ok"])
        self.send({"cmd": "switch", "email": "--purge", "reqId": 9})
        bad = self.recv_until(lambda m: m.get("reqId") == 9)
        self.assertFalse(bad["ok"])
        self.assertIn("email", bad["error"])

        self.send({"cmd": "list", "reqId": 10})
        listed = self.recv_until(lambda m: m.get("reqId") == 10)
        self.assertEqual(len(listed["accounts"]), 2)

        self.send({"cmd": "bogus", "reqId": 11})
        self.assertFalse(self.recv_until(lambda m: m.get("reqId") == 11)["ok"])

        everything = b"".join(self.raw)
        self.assertNotIn(b"TOKEN", everything, "a token crossed the bridge")
        self.assertNotIn(b"usage", everything)

        # Closing the port ends the host.
        self.proc.stdin.close()
        deadline = time.time() + 5
        while self.proc.poll() is None and time.time() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.proc.returncode, 0)

    def test_missing_cswap(self) -> None:
        self.proc.kill()
        self.proc.wait()
        self.proc.stdin.close()
        self.proc.stdout.close()
        env = {"PATH": "/nonexistent", "HOME": self.tmp.name, "CSWAP_BIN": "/nonexistent/cswap"}
        self.proc = subprocess.Popen(
            [sys.executable, "-I", str(BRIDGE)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env=env,
        )
        hello = self.recv()
        self.assertFalse(hello["cswapFound"])
        self.assertFalse(hello["firstchairFound"])
        self.send({"cmd": "switch", "email": "a@example.com", "reqId": 1})
        self.assertFalse(self.recv_until(lambda m: m.get("reqId") == 1)["ok"])


# --------------------------------------------------------------- First Chair ---

SECRET = "TOKEN-SECRET"


def fake_jwt(payload: dict) -> str:
    def seg(value: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")

    return f"{seg({'alg': 'RS256'})}.{seg(payload)}.{SECRET}-SIGNATURE"


def write_codex(home: Path, payload: dict, workspace: str | None = None) -> None:
    """A Codex auth.json; workspace is tokens.account_id, left out unless given."""
    home.mkdir(parents=True, exist_ok=True)
    tokens = {"id_token": fake_jwt(payload), "access_token": SECRET, "refresh_token": SECRET}
    if workspace:
        tokens["account_id"] = workspace
    (home / "auth.json").write_text(json.dumps({"OPENAI_API_KEY": SECRET, "tokens": tokens}))


def write_grok(home: Path, entries: dict) -> None:
    home.mkdir(parents=True, exist_ok=True)
    (home / "auth.json").write_text(json.dumps(entries))


def grok_entry(email: str | None, created: str) -> dict:
    entry = {"first_name": "Ada", "create_time": created, "key": SECRET, "refresh_token": SECRET}
    if email:
        entry["email"] = email
    return entry


# Prints synthetic First Chair JSON; FAKE_FC_MODE=garbage prints non-JSON.
FAKE_FIRSTCHAIR = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json, os, sys
    args = sys.argv[1:]
    with open(os.environ["FAKE_FC_LOG"], "a") as log:
        log.write(" ".join(args) + "\\n")
    if "--refresh" in args:
        sys.exit(9)
    if os.environ.get("FAKE_FC_MODE") == "garbage":
        print("Traceback: not json")
        sys.exit(0)
    if os.environ.get("FAKE_FC_MODE") == "sync-fails" and args[:2] == ["auth", "sync"]:
        print("sync broke near eyJhbGciOiJub25lIn0.eyJlbWFpbCI6ImFAYi5jIn0.c2lnbmF0dXJl", file=sys.stderr)
        sys.exit(3)
    if args == ["auth", "list"]:
        # As First Chair does: every profile folder, plus cswap's Claude slots.
        root = os.path.join(os.environ["XDG_STATE_HOME"], "firstchair/accounts")
        found = [{"provider": "claude", "profile": "cswap-1"}]
        for provider in ("codex", "grok"):
            folder = os.path.join(root, provider)
            names = sorted(os.listdir(folder)) if os.path.isdir(folder) else []
            found += [{"provider": provider, "profile": n} for n in names if not n.startswith(".")]
        print(json.dumps({"profiles": found}))
    elif args == ["auth", "usage"]:
        print(json.dumps({"window_seconds": 18000, "accounts": [
            {"account": "codex", "status": "ready", "used_percent": 12, "tokens": 5},
            {"account": "codex:personal", "status": "ready", "used_percent": 38,
             "last_error": "TOKEN-SECRET"},
            {"account": "codex:work", "status": "exhausted", "used_percent": 100},
            {"account": "grok:side", "status": "Bad Status!", "used_percent": True},
        ]}))
    elif args[:2] == ["auth", "use"] and args[2] == "codex":
        # As First Chair does: the profile's login becomes the default sign-in.
        src = os.path.join(os.environ["XDG_STATE_HOME"], "firstchair/accounts/codex", args[3], "auth.json")
        dst = os.path.join(os.environ["CODEX_HOME"], "auth.json")
        try:
            with open(dst) as old:
                before = old.read()
        except OSError:
            before = ""
        with open(src) as f, open(dst, "w") as g:
            data = f.read()
            g.write(data)
        # As First Chair does: record the switch, with no session left behind.
        import base64
        def email_of(text):
            try:
                part = json.loads(text)["tokens"]["id_token"].split(".")[1]
                claims = json.loads(base64.urlsafe_b64decode(part + "=="))
                return claims.get("email") or claims.get("https://api.openai.com/profile", {}).get("email")
            except Exception:
                return None
        record = os.path.join(os.environ["XDG_STATE_HOME"], "firstchair/accounts/codex/.last-use.json")
        with open(record, "w") as r:
            stale = [{"pid": 4242, "started": "1"}] if os.environ.get("FAKE_FC_STALE", "0") != "0" else []
            json.dump({"at": 1, "profile": args[3], "email": email_of(data),
                       "previous": {"email": email_of(before)}, "stale": stale}, r)
        pids = json.loads(os.environ.get("FAKE_FC_PIDS", "[]"))
        print(json.dumps({"provider": "codex", "profile": args[3], "runningPids": pids, "callerPids": []}))
    elif args[:2] == ["auth", "sync"]:
        print(json.dumps({"provider": args[2], "saved": []}))
    elif args[:2] == ["auth", "current"]:
        print(json.dumps({"provider": args[2], "staleRunning": int(os.environ.get("FAKE_FC_STALE", "0"))}))
    else:
        sys.exit(2)
    """
)


class CliParsingTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_jwt_payload_email(self) -> None:
        self.assertEqual(cswap_bridge.jwt_email(fake_jwt({"email": "ada.tester@example.com"})),
                         "ada.tester@example.com")
        nested = fake_jwt({"https://api.openai.com/profile": {"email": "bo.sample@example.org"}})
        self.assertEqual(cswap_bridge.jwt_email(nested), "bo.sample@example.org")
        self.assertIsNone(cswap_bridge.jwt_email(fake_jwt({"email": "not an email"})))
        self.assertIsNone(cswap_bridge.jwt_email(fake_jwt({"email": "a@" + "b" * 300})))
        for bad in (None, 5, "", "onlyone", "a.!!!.c", "a.W10.c"):  # W10 is "[]"
            self.assertIsNone(cswap_bridge.jwt_email(bad))

    def test_codex_home(self) -> None:
        home = self.root / "codex"
        self.assertIsNone(cswap_bridge.codex_email(str(home)))  # missing
        write_codex(home, {"email": "ada.tester@example.com"})
        self.assertEqual(cswap_bridge.codex_email(str(home)), "ada.tester@example.com")
        (home / "auth.json").write_text("{not json")
        self.assertIsNone(cswap_bridge.codex_email(str(home)))
        (home / "auth.json").write_text('{"tokens": "x"}')
        self.assertIsNone(cswap_bridge.codex_email(str(home)))
        (home / "auth.json").write_bytes(b"\xff\xfe")
        self.assertIsNone(cswap_bridge.codex_email(str(home)))

    def test_grok_picks_newest_with_email(self) -> None:
        home = self.root / "grok"
        write_grok(home, {
            "https://auth.x.ai::1": grok_entry("old.tester@example.com", "2025-01-01T00:00:00Z"),
            "https://auth.x.ai::2": grok_entry(None, "2027-01-01T00:00:00Z"),
            "https://auth.x.ai::3": grok_entry("ada.tester@example.com", "2026-06-01T00:00:00Z"),
            "https://auth.x.ai::4": "garbage",
        })
        self.assertEqual(cswap_bridge.grok_email(str(home)), "ada.tester@example.com")
        write_grok(home, {"k": grok_entry("bo.sample@example.org", "")})
        self.assertEqual(cswap_bridge.grok_email(str(home)), "bo.sample@example.org")
        for garbage in ("[]", "null", "{", '{"k": {"email": 5}}'):
            (home / "auth.json").write_text(garbage)
            self.assertIsNone(cswap_bridge.grok_email(str(home)))

    def test_list_and_usage_mapping(self) -> None:
        profiles = cswap_bridge.profiles_from_list({"profiles": [
            {"provider": "claude", "profile": "cswap-1"},
            {"provider": "codex", "profile": "personal"},
            {"provider": "codex", "profile": "../escape"},
            {"provider": "grok", "profile": "side"},
            {"provider": ["codex"], "profile": "x"},
            "junk",
        ]})
        self.assertEqual(profiles, {"codex": ["personal"], "grok": ["side"]})
        self.assertEqual(cswap_bridge.profiles_from_list("nope"), {"codex": [], "grok": []})
        usage = cswap_bridge.usage_from_report({"accounts": [
            {"account": "codex:personal", "status": "ready", "used_percent": 38, "tokens": 9},
            {"account": "grok", "status": "x" * 99, "used_percent": "50"},
            {"account": "grok:side", "status": "over_budget", "used_percent": 12.6},
            {"account": "codex:nan", "status": "ready", "used_percent": float("nan")},
            {"status": "ready"},
        ]})
        self.assertEqual(usage, {
            "codex:personal": {"usedPercent": 38, "status": "ready"},
            "grok": {"usedPercent": None, "status": None},
            "grok:side": {"usedPercent": 13, "status": "over_budget"},
            "codex:nan": {"usedPercent": None, "status": "ready"},
        })

    def test_snapshot_from_fake_homes(self) -> None:
        state = self.root / "state"
        write_codex(self.root / "codex", {"email": "ada.tester@example.com"})
        write_codex(state / "firstchair/accounts/codex/personal",
                    {"email": "bo.sample@example.org"})
        env = {"CODEX_HOME": str(self.root / "codex"), "GROK_HOME": str(self.root / "nogrok"),
               "XDG_STATE_HOME": str(state)}
        outputs = {
            ("auth", "list"): {"profiles": [{"provider": "codex", "profile": "personal"},
                                            {"provider": "codex", "profile": "gone"}]},
            ("auth", "usage"): {"accounts": [{"account": "codex:personal", "status": "ready",
                                              "used_percent": 38}]},
        }
        calls: list[tuple] = []

        def fake_run(_bin: str, *args: str, timeout: float = 20) -> object:
            calls.append(args)
            return outputs[args]

        with mock.patch.dict(os.environ, env), \
                mock.patch.object(cswap_bridge, "run_firstchair", fake_run):
            bridge = cswap_bridge.Bridge(None, 1, "/fake/firstchair")
            bridge.refresh_firstchair()
            bridge.refresh_firstchair()  # cached: no second run inside a minute
            chatgpt = bridge.cli_snapshot("chatgpt")
            grok = bridge.cli_snapshot("grok")
        self.assertEqual(len(calls), 2)
        self.assertEqual(chatgpt, {
            "service": "chatgpt", "found": True,
            "active": {"email": "ada.tester@example.com"},
            "profiles": [
                {"profile": "personal", "email": "bo.sample@example.org",
                 "usedPercent": 38, "status": "ready", "workspace": None},
                {"profile": "gone", "email": None, "usedPercent": None, "status": None, "workspace": None},
            ],
            "reverted": None, "repaired": None, "lastSwitch": None,
        })
        self.assertEqual(grok, {"service": "grok", "found": True, "active": None, "profiles": [],
                                "reverted": None, "repaired": None, "lastSwitch": None})

    def test_firstchair_failure_reported_once(self) -> None:
        sent: list[dict] = []

        def broken(*_a: object, **_k: object) -> object:
            raise RuntimeError("firstchair auth list printed no JSON")

        with mock.patch.dict(os.environ, {"CODEX_HOME": str(self.root / "x"),
                                          "GROK_HOME": str(self.root / "y")}), \
                mock.patch.object(cswap_bridge, "run_firstchair", broken), \
                mock.patch.object(cswap_bridge, "send", lambda m, stream=None: sent.append(m)):
            bridge = cswap_bridge.Bridge(None, 1, "/fake/firstchair")
            for _ in range(3):
                bridge.refresh_firstchair(force=True)
            bridge.publish_cli()
            bridge.publish_cli()
        self.assertEqual([m["type"] for m in sent], ["error", "cli", "cli"])
        self.assertTrue(all(m.get("profiles", []) == [] for m in sent))


class CliProcessTest(unittest.TestCase):
    """The real bridge process, with fake CLI homes and a fake firstchair."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.codex = self.root / "codex"
        self.log = self.root / "fc.log"
        state = self.root / "state"
        write_codex(self.codex, {"email": "ada.tester@example.com"})
        write_codex(state / "firstchair/accounts/codex/personal",
                    {"https://api.openai.com/profile": {"email": "bo.sample@example.org"}})
        write_grok(state / "firstchair/accounts/grok/side",
                   {"https://auth.x.ai::9": grok_entry("cy.example@example.net", "2026-01-01")})
        (state / "firstchair/accounts/codex/work").mkdir(parents=True)
        (state / "firstchair/accounts/codex/work/auth.json").write_text("garbage")
        firstchair = self.root / "firstchair"
        firstchair.write_text(FAKE_FIRSTCHAIR)
        firstchair.chmod(0o755)
        self.env = {
            "PATH": "/usr/bin:/bin",
            "HOME": str(self.root),
            "CSWAP_BIN": "/nonexistent/cswap",
            "FIRSTCHAIR_BIN": str(firstchair),
            "CODEX_HOME": str(self.codex),
            "GROK_HOME": str(self.root / "no-grok"),
            "XDG_STATE_HOME": str(state),
            "FAKE_FC_LOG": str(self.log),
            "CAS_POLL_SECONDS": "0.5",
        }
        self.raw: list[bytes] = []
        self.proc: subprocess.Popen | None = None

    def start(self, **extra: str) -> None:
        self.proc = subprocess.Popen(
            [sys.executable, "-I", str(BRIDGE)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env={**self.env, **extra},
        )

    def tearDown(self) -> None:
        if self.proc:
            if self.proc.poll() is None:
                self.proc.kill()
            self.proc.wait()
            self.proc.stdin.close()
            self.proc.stdout.close()
        self.tmp.cleanup()

    recv = BridgeProcessTest.recv
    recv_until = BridgeProcessTest.recv_until
    send = BridgeProcessTest.send

    def test_cli_session(self) -> None:
        self.start()
        hello = self.recv()
        self.assertEqual(hello["version"], "0.3.0")
        self.assertFalse(hello["cswapFound"])
        self.assertTrue(hello["firstchairFound"])

        chatgpt = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        self.assertTrue(chatgpt["found"])
        self.assertEqual(chatgpt["active"], {"email": "ada.tester@example.com"})
        self.assertEqual(chatgpt["profiles"], [
            {"profile": "personal", "email": "bo.sample@example.org",
             "usedPercent": 38, "status": "ready", "workspace": None},
            {"profile": "work", "email": None, "usedPercent": 100, "status": "exhausted", "workspace": None},
        ])
        grok = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "grok")
        self.assertIsNone(grok["active"])
        self.assertEqual(grok["profiles"], [
            {"profile": "side", "email": "cy.example@example.net",
             "usedPercent": None, "status": None, "workspace": None},
        ])

        # `codex login` as someone else: the bridge notices on its next poll.
        write_codex(self.codex, {"email": "dee.sample@example.com"})
        moved = self.recv_until(lambda m: m["type"] == "cli")
        self.assertEqual(moved["service"], "chatgpt")
        self.assertEqual(moved["active"], {"email": "dee.sample@example.com"})

        self.send({"cmd": "cli", "service": "chatgpt", "reqId": 4})
        result = self.recv_until(lambda m: m.get("reqId") == 4)
        self.assertTrue(result["ok"])
        self.assertEqual(result["cmd"], "cli")
        self.assertEqual(result["service"], "chatgpt")
        self.assertEqual(result["active"], {"email": "dee.sample@example.com"})
        self.assertEqual(len(result["profiles"]), 2)

        for bad in ("claude", "codex", None, ["grok"]):
            self.send({"cmd": "cli", "service": bad, "reqId": 5})
            self.assertFalse(self.recv_until(lambda m: m.get("reqId") == 5)["ok"])

        # cswap commands still answer as before when cswap is missing.
        self.send({"cmd": "status", "reqId": 6})
        self.assertFalse(self.recv_until(lambda m: m.get("reqId") == 6)["ok"])

        everything = b"".join(self.raw)
        self.assertNotIn(SECRET.encode(), everything, "a token crossed the bridge")
        self.assertNotIn(b"TOKEN", everything)
        self.assertNotIn(b"first_name", everything)
        self.assertNotIn(b"tokens", everything)
        calls = self.log.read_text().splitlines()
        # Each change to the default sign-in is synced into its profile once.
        self.assertEqual(calls, ["auth list", "auth usage", "auth sync codex", "auth sync codex"],
                         "firstchair ran too often")

    def test_use_switches_first_chair_and_reports_the_move(self) -> None:
        self.start()
        self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "grok")

        self.send({"cmd": "use", "service": "chatgpt", "email": "BO.sample@example.org", "reqId": 7})
        result = self.recv_until(lambda m: m.get("reqId") == 7)
        self.assertEqual(result, {"type": "result", "reqId": 7, "cmd": "use", "ok": True,
                                  "profile": "personal", "already": False, "stale": 0})
        moved = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        self.assertEqual(moved["active"], {"email": "bo.sample@example.org"})
        self.assertIn("auth use codex personal", self.log.read_text().splitlines())

        self.send({"cmd": "use", "service": "chatgpt", "email": "bo.sample@example.org", "reqId": 8})
        self.assertTrue(self.recv_until(lambda m: m.get("reqId") == 8)["already"])

        for bad, why in (
            ({"service": "chatgpt", "email": "nobody@example.net"}, "No First Chair login"),
            ({"service": "chatgpt", "email": "-rf"}, "Not an email"),
            ({"service": "claude", "email": "bo.sample@example.org"}, "Unknown service"),
        ):
            self.send({"cmd": "use", "reqId": 9, **bad})
            answer = self.recv_until(lambda m: m.get("reqId") == 9)
            self.assertFalse(answer["ok"])
            self.assertIn(why, answer["error"])
        self.assertNotIn(SECRET.encode(), b"".join(self.raw))

    def test_a_running_session_that_writes_its_old_login_back_is_reported(self) -> None:
        record = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/.last-use.json"
        # First Chair switched the default from Ada to Bo (profile personal)...
        record.write_text(json.dumps({"at": time.time() - 60, "profile": "personal", "email": "bo.sample@example.org",
                                      "previous": {"profile": None, "email": "ada.tester@example.com"},
                                      "token": SECRET}))
        # ...and a Codex that was still running put Ada back: the default is Ada again.
        self.start()
        chatgpt = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        # No sessions were recorded (an older First Chair), so it's held for the user, not repaired.
        self.assertEqual(chatgpt["reverted"], {"email": "ada.tester@example.com", "target": "bo.sample@example.org",
                                               "profile": "personal", "repairable": False})
        self.assertIsNone(chatgpt["repaired"])
        # Back on Bo: no longer reverted. Someone else entirely: a deliberate login, not a revert.
        write_codex(self.codex, {"email": "bo.sample@example.org"})
        self.assertIsNone(self.recv_until(lambda m: m["type"] == "cli")["reverted"])
        write_codex(self.codex, {"email": "dee.sample@example.com"})
        self.assertIsNone(self.recv_until(lambda m: m["type"] == "cli")["reverted"])
        self.assertNotIn(SECRET.encode(), b"".join(self.raw))

    def test_first_chairs_last_switch_reaches_the_browser_with_who_made_it(self) -> None:
        record = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/.last-use.json"
        # The automatic switcher moved the default to Ada, recorded through `auth use`.
        record.write_text(json.dumps({"at": time.time() - 30, "profile": "work", "email": "ada.tester@example.com",
                                      "previous": {"profile": "personal", "email": "bo.sample@example.org"},
                                      "source": "auto", "reason": "codex 91% >= 90%  key=" + "Ab9" * 20,
                                      "token": SECRET}))
        self.start()
        chatgpt = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        last = chatgpt["lastSwitch"]
        self.assertEqual(last["email"], "ada.tester@example.com")
        self.assertEqual((last["profile"], last["source"]), ("work", "auto"))
        self.assertTrue(last["reason"].startswith("codex 91% >= 90%"))
        self.assertNotIn("Ab9" * 10, last["reason"], "token-like text never reaches the browser")
        # Ada is where First Chair put her: not a write-back.
        self.assertIsNone(chatgpt["reverted"])
        self.assertNotIn(SECRET.encode(), b"".join(self.raw))

    def test_a_terminal_left_on_the_old_login_is_switched_back(self) -> None:
        record = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/.last-use.json"
        # Switched from Ada to Bo with one Codex terminal left open on Ada; it wrote Ada back.
        record.write_text(json.dumps({"at": time.time() - 9 * 86400, "profile": "personal",
                                      "email": "bo.sample@example.org",
                                      "previous": {"profile": None, "email": "ada.tester@example.com"},
                                      "stale": [{"pid": 4242, "started": "1"}]}))
        self.start(FAKE_FC_STALE="1")
        chatgpt = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        # Days later still counts while that terminal runs, and the bridge put Bo back.
        self.assertIsNone(chatgpt["reverted"])
        self.assertEqual(chatgpt["active"], {"email": "bo.sample@example.org"})
        self.assertEqual(chatgpt["repaired"]["email"], "ada.tester@example.com")
        self.assertEqual(chatgpt["repaired"]["target"], "bo.sample@example.org")
        calls = self.log.read_text().splitlines()
        self.assertEqual(calls.count("auth use codex personal"), 1)
        # Ada's refreshed tokens were synced into her profile before the switch back.
        self.assertLess(calls.index("auth sync codex"), calls.index("auth use codex personal"))

        # Written back again at once: held for the user instead of fighting it.
        write_codex(self.codex, {"email": "ada.tester@example.com"})
        again = self.recv_until(lambda m: m["type"] == "cli" and m["active"] == {"email": "ada.tester@example.com"})
        self.assertTrue(again["reverted"]["repairable"])
        self.assertEqual(self.log.read_text().splitlines().count("auth use codex personal"), 1)

    def test_signing_back_in_after_the_terminals_closed_is_left_alone(self) -> None:
        record = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/.last-use.json"
        record.write_text(json.dumps({"at": time.time() - 60, "profile": "personal", "email": "bo.sample@example.org",
                                      "previous": {"profile": None, "email": "ada.tester@example.com"},
                                      "stale": [{"pid": 4242, "started": "1"}]}))
        self.start(FAKE_FC_STALE="0")
        chatgpt = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        self.assertIsNone(chatgpt["reverted"])
        self.assertEqual(chatgpt["active"], {"email": "ada.tester@example.com"})
        self.assertNotIn("auth use codex personal", self.log.read_text().splitlines())

    def test_use_says_how_many_terminals_keep_the_old_login(self) -> None:
        self.start(FAKE_FC_PIDS="[4242, 4343]")
        self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "grok")
        self.send({"cmd": "use", "service": "chatgpt", "email": "bo.sample@example.org", "reqId": 7})
        self.assertEqual(self.recv_until(lambda m: m.get("reqId") == 7)["stale"], 2)

    def test_picking_the_written_back_account_yourself_is_not_undone(self) -> None:
        write_codex(Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/ada",
                    {"email": "ada.tester@example.com"})
        record = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/.last-use.json"
        record.write_text(json.dumps({"at": time.time(), "profile": "personal", "email": "bo.sample@example.org",
                                      "previous": {"profile": "ada", "email": "ada.tester@example.com"},
                                      "stale": [{"pid": 4242, "started": "1"}]}))
        # Written back, and repaired once already a moment ago: held for the user.
        self.start(FAKE_FC_STALE="1")
        self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        write_codex(self.codex, {"email": "ada.tester@example.com"})
        held = self.recv_until(lambda m: m["type"] == "cli" and m["active"] == {"email": "ada.tester@example.com"})
        self.assertTrue(held["reverted"]["repairable"])
        uses = lambda: self.log.read_text().splitlines().count("auth use codex ada")  # noqa: E731
        # The user picks Ada in the popup: First Chair records it, so it isn't "repaired" away.
        self.send({"cmd": "use", "service": "chatgpt", "email": "ada.tester@example.com", "reqId": 3})
        answer = self.recv_until(lambda m: m.get("reqId") == 3)
        self.assertEqual((answer["ok"], answer["profile"], answer["already"]), (True, "ada", True))
        self.assertEqual(uses(), 1)
        settled = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        self.assertIsNone(settled["reverted"])
        self.assertIsNone(settled["repaired"])
        time.sleep(1.5)  # several polls
        # Only the bridge's own repair at start-up; the user's pick stands.
        self.assertEqual(self.log.read_text().splitlines().count("auth use codex personal"), 1)

    def test_a_revert_check_runs_once_a_minute_not_every_poll(self) -> None:
        record = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/.last-use.json"
        record.write_text(json.dumps({"at": time.time(), "profile": "personal", "email": "bo.sample@example.org",
                                      "previous": {"profile": None, "email": "ada.tester@example.com"},
                                      "stale": [{"pid": 4242, "started": "1"}]}))
        self.start(FAKE_FC_STALE="0")  # The terminals closed; Ada is the user's own sign-in.
        self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "grok")
        time.sleep(2)  # four polls
        self.assertEqual(self.log.read_text().splitlines().count("auth current codex"), 1)

    def test_a_failing_sync_is_retried_slowly_reported_once_and_blocks_repair(self) -> None:
        record = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/.last-use.json"
        record.write_text(json.dumps({"at": time.time(), "profile": "personal", "email": "bo.sample@example.org",
                                      "previous": {"profile": None, "email": "ada.tester@example.com"},
                                      "stale": [{"pid": 4242, "started": "1"}]}))
        self.start(FAKE_FC_MODE="sync-fails", FAKE_FC_STALE="1")
        error = self.recv_until(lambda m: m["type"] == "error")
        self.assertEqual(error["service"], "chatgpt")
        self.assertIn("auth sync codex", error["message"])
        self.assertNotIn("eyJ", error["message"], "token-like text is scrubbed")
        time.sleep(2)
        calls = self.log.read_text().splitlines()
        self.assertEqual(calls.count("auth sync codex"), 1)
        # Ada's newest tokens aren't saved, so Bo isn't put back over them.
        self.assertNotIn("auth use codex personal", calls)
        self.assertEqual(sum(1 for raw in self.raw if b'"type": "error"' in raw or b'"type":"error"' in raw), 1)

    def test_use_picks_the_profile_for_the_right_workspace(self) -> None:
        accounts = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex"
        write_codex(accounts / "hello-county", {"email": "hello@example.com"}, workspace="ws-county")
        write_codex(accounts / "hello-personal", {"email": "hello@example.com"}, workspace="ws-personal")
        write_codex(self.codex, {"email": "hello@example.com"}, workspace="ws-county")
        self.start()
        chatgpt = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        self.assertEqual(chatgpt["active"], {"email": "hello@example.com", "workspace": "ws-county"})
        self.send({"cmd": "use", "service": "chatgpt", "email": "hello@example.com",
                   "workspace": "ws-county", "reqId": 1})
        self.assertTrue(self.recv_until(lambda m: m.get("reqId") == 1)["already"])
        self.send({"cmd": "use", "service": "chatgpt", "email": "hello@example.com",
                   "workspace": "ws-personal", "reqId": 2})
        answer = self.recv_until(lambda m: m.get("reqId") == 2)
        self.assertEqual((answer["profile"], answer["already"]), ("hello-personal", False))
        self.send({"cmd": "use", "service": "chatgpt", "email": "hello@example.com",
                   "workspace": "ws-elsewhere", "reqId": 4})
        self.assertIn("in workspace ws-elsewhere", self.recv_until(lambda m: m.get("reqId") == 4)["error"])
        self.send({"cmd": "use", "service": "chatgpt", "email": "hello@example.com",
                   "workspace": "../etc", "profile": "hello-county", "reqId": 5})
        self.assertEqual(self.recv_until(lambda m: m.get("reqId") == 5)["profile"], "hello-county")

    def test_a_click_without_a_workspace_leaves_codex_where_it_is(self) -> None:
        accounts = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex"
        write_codex(accounts / "bo-one", {"email": "bo.sample@example.org"}, workspace="w1")
        write_codex(accounts / "bo-two", {"email": "bo.sample@example.org"}, workspace="w2")
        write_codex(self.codex, {"email": "bo.sample@example.org"}, workspace="w2")
        self.start()
        self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "grok")
        self.send({"cmd": "use", "service": "chatgpt", "email": "bo.sample@example.org", "reqId": 1})
        self.assertTrue(self.recv_until(lambda m: m.get("reqId") == 1)["already"])
        self.assertNotIn("auth use", " ".join(self.log.read_text().splitlines()))

    def test_picking_the_current_account_without_a_profile_is_already_there(self) -> None:
        record = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex/.last-use.json"
        # A month-old switch from Ada; Ada later signed in with codex login, no profile.
        record.write_text(json.dumps({"at": time.time() - 30 * 86400, "profile": "personal",
                                      "email": "bo.sample@example.org",
                                      "previous": {"profile": None, "email": "ada.tester@example.com"},
                                      "stale": []}))
        self.start()
        self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "grok")
        self.send({"cmd": "use", "service": "chatgpt", "email": "ada.tester@example.com", "reqId": 1})
        answer = self.recv_until(lambda m: m.get("reqId") == 1)
        self.assertEqual((answer["ok"], answer["already"]), (True, True))

    def test_picking_a_written_back_account_keeps_its_workspace(self) -> None:
        accounts = Path(self.env["XDG_STATE_HOME"]) / "firstchair/accounts/codex"
        write_codex(accounts / "ada-one", {"email": "ada.tester@example.com"}, workspace="w1")
        write_codex(accounts / "ada-two", {"email": "ada.tester@example.com"}, workspace="w2")
        record = accounts / ".last-use.json"
        record.write_text(json.dumps({"at": time.time(), "profile": "personal", "email": "bo.sample@example.org",
                                      "previous": {"profile": "ada-two", "email": "ada.tester@example.com"},
                                      "stale": None}))
        write_codex(self.codex, {"email": "ada.tester@example.com"}, workspace="w2")  # written back
        self.start()
        first = self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "chatgpt")
        self.assertIsNotNone(first["reverted"])
        self.send({"cmd": "use", "service": "chatgpt", "email": "ada.tester@example.com", "reqId": 1})
        answer = self.recv_until(lambda m: m.get("reqId") == 1)
        self.assertEqual(answer["profile"], "ada-two")
        self.assertIn("auth use codex ada-two", self.log.read_text().splitlines())
        self.assertNotIn("auth use codex ada-one", self.log.read_text().splitlines())

    def test_a_personal_codex_login_reports_the_personal_workspace(self) -> None:
        home = self.root / "personal-home"
        write_codex(home, {"email": "hello@example.com",
                           "https://api.openai.com/auth": {"chatgpt_plan_type": "plus"}}, workspace="ws-own-id")
        self.assertEqual(cswap_bridge.home_workspace("codex", str(home)), "personal")
        write_codex(home, {"email": "hello@example.com",
                           "https://api.openai.com/auth": {"chatgpt_plan_type": "team"}}, workspace="ws-team")
        self.assertEqual(cswap_bridge.home_workspace("codex", str(home)), "ws-team")
        write_codex(home, {"email": "hello@example.com"}, workspace="ws-no-plan")
        self.assertEqual(cswap_bridge.home_workspace("codex", str(home)), "ws-no-plan")

    def test_revert_rules(self) -> None:
        record = {"at": 1000.0, "profile": "b", "email": "bo@example.org", "previousEmail": "ada@example.com"}
        recorded = {**record, "stale": 1}
        self.assertTrue(cswap_bridge.reverted("ada@example.com", recorded, now=1e9, stale_running=1)["repairable"])
        self.assertIsNone(cswap_bridge.reverted("ada@example.com", recorded, now=1000.0, stale_running=0))
        self.assertIsNone(cswap_bridge.reverted("ada@example.com", {**record, "stale": 0}, now=1000.0, stale_running=0))
        self.assertIsNone(cswap_bridge.reverted("bo@example.org", recorded, now=1000.0, stale_running=1))
        # A clean switch: going back is the user's own doing, whatever First Chair says now.
        self.assertIsNone(cswap_bridge.reverted("ada@example.com", {**record, "stale": 0}, now=1000.0))
        # First Chair couldn't say: the time window decides, and the user does the switching back.
        self.assertFalse(cswap_bridge.reverted("ada@example.com", recorded, now=1000.0)["repairable"])

    def test_an_automatic_switch_back_recorded_by_first_chair_is_not_a_revert(self) -> None:
        # A -> B, then B -> A again, each through `auth use`: the record always names
        # where First Chair put the default, so A is never mistaken for a write-back.
        to_b = {"at": 1000.0, "profile": "b", "email": "bo@example.org", "previousEmail": "ada@example.com",
                "stale": 1, "source": "auto"}
        self.assertIsNotNone(cswap_bridge.reverted("ada@example.com", to_b, now=1100.0, stale_running=1))
        back_to_a = {"at": 1200.0, "profile": "a", "email": "ada@example.com", "previousEmail": "bo@example.org",
                     "stale": 1, "source": "auto"}
        self.assertIsNone(cswap_bridge.reverted("ada@example.com", back_to_a, now=1300.0, stale_running=1))

    def test_switch_fields_are_cleaned(self) -> None:
        self.assertIsNone(cswap_bridge.clean_reason(None))
        self.assertIsNone(cswap_bridge.clean_reason("   "))
        self.assertEqual(cswap_bridge.clean_reason("a\n b"), "a b")
        self.assertLessEqual(len(cswap_bridge.clean_reason("x " * 500)), 120)
        self.assertIsNone(cswap_bridge.last_switch(None))
        self.assertIsNone(cswap_bridge.last_switch({"email": None}))

    def test_a_held_revert_is_not_repaired_until_the_user_acts(self) -> None:
        runs: list[tuple] = []
        bridge = cswap_bridge.Bridge(None, 1, "/fake/firstchair")
        snapshot = {"reverted": {"email": "ada@example.com", "target": "bo@example.org",
                                 "profile": "bo", "repairable": True}}
        with mock.patch.object(cswap_bridge, "run_firstchair", lambda *a, **k: runs.append(a) or {}), \
                mock.patch.object(bridge, "cli_snapshot", lambda service: {"reverted": None}):
            bridge.repair("chatgpt", snapshot)  # first write-back: repaired
            bridge.repair("chatgpt", snapshot)  # again within five minutes: held
            bridge._repair_tried["codex"] -= 3600  # an hour later, still the same terminal
            bridge.repair("chatgpt", snapshot)
            self.assertEqual(len(runs), 1)
            bridge.repair("chatgpt", {"reverted": None})  # settled (the user switched back)
            bridge.repair("chatgpt", snapshot)
            self.assertEqual(len(runs), 2)

    def test_scrub_keeps_token_like_text_out(self) -> None:
        text = "boom: refresh_token=" + "Ab9" * 20 + " in /home/x"
        self.assertNotIn("Ab9" * 10, cswap_bridge.scrub(text))
        self.assertIn("boom", cswap_bridge.scrub(text))
        jwt = "eyJhbGciOiJub25lIn0.eyJlbWFpbCI6ImFAYi5jIn0.c2ln"
        self.assertNotIn("eyJ", cswap_bridge.scrub(f"bad token {jwt} here"))
        for secret in ("sk-proj-" + "Ab3dE5fG7hJ9kL1mN3pQ5rS7", "sk-ant-api03-" + "x" * 40,
                       "xai-" + "Zq8Wv7Ut6Sr5Qp4On3Ml2Kj1", "rt_" + "a" * 30 + "." + "B" * 20,
                       "v1." + "MjAyNi0xMi0wNw" * 3, "abc/DEF+ghi/" + "Jk1Lm2No3Pq4Rs5Tu6Vw7Xy8Z" + "==",
                       "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"):
            self.assertNotIn(secret, cswap_bridge.scrub(f"failed with {secret} today"), secret)
            self.assertIn("failed with", cswap_bridge.scrub(f"failed with {secret} today"))
        # Paths and long names stay readable.
        for keep in ("Permission denied: '/home/someone/.local/state/firstchair/accounts/codex/personal/auth.json'",
                     "profile hello-county-workspace-personal-2026-backup not found"):
            self.assertEqual(cswap_bridge.scrub(keep), keep)

    def test_an_old_switch_is_not_a_revert(self) -> None:
        record = {"at": 1000.0, "profile": "b", "email": "bo@example.org", "previousEmail": "ada@example.com"}
        self.assertIsNotNone(cswap_bridge.reverted("ada@example.com", record, now=1000.0 + 3600))
        # A day later, signing in as Ada again is the user's own choice.
        self.assertIsNone(cswap_bridge.reverted("ada@example.com", record, now=1000.0 + 86400))
        self.assertIsNone(cswap_bridge.reverted("ada@example.com", {**record, "at": None}, now=1000.0))

    def test_use_reports_a_firstchair_failure_as_such(self) -> None:
        self.start(FAKE_FC_MODE="garbage")
        self.recv_until(lambda m: m["type"] == "cli" and m["service"] == "grok")
        self.send({"cmd": "use", "service": "chatgpt", "email": "bo.sample@example.org", "reqId": 3})
        answer = self.recv_until(lambda m: m.get("reqId") == 3)
        self.assertFalse(answer["ok"])
        self.assertIn("firstchair failed", answer["error"])

    def test_firstchair_prints_garbage(self) -> None:
        self.start(FAKE_FC_MODE="garbage")
        self.assertTrue(self.recv()["firstchairFound"])
        error = self.recv()
        self.assertEqual(error["type"], "error")
        self.assertIn("no JSON", error["message"])
        chatgpt = self.recv()
        self.assertEqual(chatgpt["type"], "cli")
        self.assertEqual(chatgpt["active"], {"email": "ada.tester@example.com"})
        self.assertEqual(chatgpt["profiles"], [])
        self.assertEqual(self.recv()["service"], "grok")
        self.send({"cmd": "cli", "service": "grok", "reqId": 1})
        result = self.recv()  # no repeated error, no repeated cli message
        self.assertEqual(result.get("reqId"), 1)
        self.assertTrue(result["ok"])
        self.assertEqual(result["profiles"], [])

    def test_no_firstchair_no_homes(self) -> None:
        self.start(FIRSTCHAIR_BIN="/nonexistent/firstchair", CODEX_HOME=str(self.root / "none"))
        self.assertFalse(self.recv()["firstchairFound"])
        for service in ("chatgpt", "grok"):
            msg = self.recv()
            self.assertEqual(msg, {"type": "cli", "service": service, "found": False,
                                   "active": None, "profiles": [], "reverted": None, "repaired": None, "lastSwitch": None})
        self.send({"cmd": "cli", "service": "grok", "reqId": 2})
        self.assertTrue(self.recv_until(lambda m: m.get("reqId") == 2)["ok"])


if __name__ == "__main__":
    unittest.main()
