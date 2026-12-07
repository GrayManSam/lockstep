"""Tests for bridge/cswap_bridge.py against a fake cswap. Run: python3 -m unittest discover -s tests"""

from __future__ import annotations

import json
import struct
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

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
        self.send({"cmd": "switch", "email": "a@example.com", "reqId": 1})
        self.assertFalse(self.recv()["ok"])


if __name__ == "__main__":
    unittest.main()
