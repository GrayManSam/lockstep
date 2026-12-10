# Engineering instructions — Lockstep (claude-account-switcher)

Shared entry point for every coding agent (Claude Code, Antigravity/Gemini, Codex, Grok).
Agent-specific overlays (`CLAUDE.md`, `GEMINI.md`) only add deltas for that agent.

Before making changes, read this file and `README.md` (if present), and check `git status`.

## Scope & Stack
- **Purpose:** Browser extension + native bridge keeping the browser's Claude account synced with `cswap`.
- **Stack:** JavaScript WebExtension (`manifest.json`, `background.js`, `popup.*`, `options.*`) and native `bridge/`.

## Non-negotiables
- Smallest testable change; verify before handing back.
- Never commit secrets, `.env` files, credentials, or local machine state.
- Never weaken checks or force-push to `main`/`master`.

## Commands
- Check extension manifest & syntax: `node --check background.js options.js`
- Run any repo tests if present before handing back.

## Before handing back
Summary; files changed; checks run with results; open questions or risks.
