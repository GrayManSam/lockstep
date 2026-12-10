#!/usr/bin/env python3
"""Antigravity PreToolUse hook: block writes to secret files and destructive force-pushes.

Reads Antigravity camelCase PreToolUse JSON from stdin and writes strict protojson to stdout.
Always exits 0 so valid deny decisions are enforced cleanly.
"""
import json
import os
import re
import sys

SECRET_PATH_RE = re.compile(
    r"(^|/)(?:"
    r"\.env(?:\.(?!example$|sample$|template$)[^/]+)?$"
    r"|.*\.pem$"
    r"|.*\.key$"
    r"|id_(?:rsa|ed25519|ecdsa)$"
    r"|\.credentials\.json$"
    r"|oauth_creds\.json$"
    r"|.*(?:recovery|backup)[-_]?codes.*\.txt$"
    r")",
    re.IGNORECASE,
)

DANGEROUS_CMD_RE = re.compile(
    r"\bgit\s+push\b[^\n]*(?:--force|-f)\b[^\n]*\b(?:main|master)\b",
    re.IGNORECASE,
)


def emit(decision: str, reason: str | None = None) -> None:
    payload: dict[str, str] = {"decision": decision}
    if reason:
        payload["reason"] = reason
    sys.stdout.write(json.dumps(payload) + "\n")


def main() -> int:
    try:
        data = json.load(sys.stdin)
    except Exception:
        emit("allow")
        return 0

    tool_call = data.get("toolCall") or {}
    name = str(tool_call.get("name") or "")
    args = tool_call.get("args") or {}

    if name in ("write_file", "edit_file"):
        path = str(args.get("Path") or args.get("path") or "")
        if path and SECRET_PATH_RE.search(path):
            emit("deny", f"Blocked modification of secret/credential file: {os.path.basename(path)}")
            return 0

    if name == "run_command":
        cmd = str(args.get("CommandLine") or args.get("command") or "")
        if DANGEROUS_CMD_RE.search(cmd):
            emit("deny", "Blocked force-push to main/master branch.")
            return 0

    emit("allow")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
