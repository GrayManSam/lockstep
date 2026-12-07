# Plan: ChatGPT and Grok in Lockstep (v0.3)

Lockstep switches claude.ai accounts and follows cswap. This plan adds the same
for ChatGPT (Codex) and Grok (Grok Build), one tab per service in the popup.
cswap stays the Claude side. First Chair is the CLI side for Codex and Grok.

## What each service needs

| | Claude | ChatGPT / Codex | Grok / Grok Build |
|---|---|---|---|
| Cookie domains | claude.ai, anthropic.com | chatgpt.com, openai.com | grok.com, x.ai |
| Session cookie | `sessionKey` | `__Secure-next-auth.session-token` (split into `.0`, `.1`) | `sso` (`.grok.com` and `.x.ai`) |
| Workspace cookie | `lastActiveOrg` | `_account` | none |
| Left alone | `cf_clearance`, `__cf_bm` | the same plus `_cfuvid` | the same plus `_cfuvid` |
| Who is signed in | `/api/bootstrap` | `/api/auth/session`, reading only `user.email` and `user.name` | the user's own label, plus email when the site gives one |
| Login page | claude.ai/login | chatgpt.com/auth/login | accounts.x.ai/sign-in |
| CLI side | cswap (active account, switch) | First Chair Codex profiles and `~/.codex` | First Chair Grok profiles and `~/.grok` |
| Host permission | required (as today) | optional, asked for when the tab is turned on | optional, asked for when the tab is turned on |

Grok Build's web sign-in (the WorkOS cookies on grok.com) lives in the same jar,
so one Grok snapshot carries both grok.com chat and Grok Build web.

## Design

1. **Service registry** (`lib/services.js`) holds the table above as data. The
   cookie helpers take a service instead of hard-coding claude.ai.
2. **One stored state.** Claude keeps `accounts` and `activeId` at the top level,
   exactly as now, so older copies, handover and backups keep working. The new
   services live under `state.services.<id>` with the same shape. One lock and one
   passphrase cover all of them. Backups gain a `service` field per account, and
   an account without one is Claude.
3. **Every action takes a service**: save, switch, add account, update current,
   edit, reorder, remove, follow, and the sign-out and expiry detectors. Claude in
   Chrome is restarted only on a Claude switch.
4. **Popup tabs**: Claude, ChatGPT and Grok. Each tab is the current popup scoped
   to that service. The popup opens on the tab that matches the site you are
   looking at. Otherwise it opens on the last tab you used. A service that is
   turned off shows an Enable button, which asks Chrome for that site's
   permission. Store users who only use Claude never see a new permission
   warning.
5. **The badge and Alt+Shift+C** act on the service of the active browser tab
   (Claude otherwise).
6. **Bridge 0.2** (same host, same install): next to cswap it reads First Chair,
   and only names and emails leave it:
   - It lists profiles with `firstchair auth list`.
   - It gets each profile's email from its own auth file: the Codex `id_token`
     payload, or the Grok `auth.json` `email`. Tokens are never sent.
   - It gets usage percent and status from `firstchair auth usage` (no `--refresh`,
     so it uses no quota).
   - It reads the default CLI sign-in (`~/.codex`, `~/.grok`), which is what
     `codex` and `grok` use when run directly. That is the "active" account the
     browser follows, as cswap's active account is for Claude.

   Messages, from the host to the extension:

       {"type":"cli","service":"chatgpt","active":{"email":..},
        "profiles":[{"profile":"personal","email":..,"usedPercent":38,"status":"ready"}]}

   From the extension to the host: `{"cmd":"cli","service":"chatgpt","reqId":n}`.
7. **Follow**: the ChatGPT and Grok tabs follow the CLI's default sign-in when it
   changes (`codex login` or `grok login` as another account). This is off by
   default for the new services until it has been used for a while. There is no
   reverse switch yet. First Chair has no "use this profile" command; see phase 6.

## Phases (each one a commit; versions on the way)

1. Refactor to a service registry and per-service state, with Claude behaviour
   unchanged and all current tests passing. (0.3.0-dev)
2. ChatGPT tab: optional permission, identity, popup tabs, options per service,
   and tests with fake ChatGPT sessions.
3. Bridge 0.2: First Chair and Codex reader, follow for ChatGPT, Python tests
   with fake homes. (Run as a parallel worker.)
4. Grok tab: grok.com and x.ai jar, Grok CLI through First Chair, and tests.
5. Docs, privacy, store listing, screenshots. Version 0.3.0, tag, zips. The store
   upload waits until Google approves 0.2.0.
6. `firstchair auth use <provider> <profile>` in First Chair (0.1.0a4), the
   counterpart of `cswap switch`. It makes a named login the default sign-in,
   and first writes the current default back into the profile it came from,
   because Codex refresh tokens rotate. The bridge's `use` command runs it, so
   clicking an account in Lockstep switches the CLI too (opt-in, per service).
   Switching in a terminal moves the browser, because the default sign-in
   changed.

## Safety rules carried over

- Cookie values are never logged. Session cookies are compared by SHA-256 hash.
- Nothing is sent anywhere except to the service's own site (to label an
  account) and to the local bridge.
- The bridge forwards an allow-list of fields only. Tokens and usage internals
  stay on the computer.
- Tests use made-up people only.

## Releasing around the pending store review

Adding websites to an extension's permission list triggers a longer store
review. Chrome also turns an extension off for existing users until they approve
new required access. So:

- **ChatGPT and Grok sites are `optional_host_permissions`.** The update itself
  asks for nothing new. Chrome asks only when someone turns on the ChatGPT or Grok
  tab, and only for that site. Nobody's copy gets turned off, and Claude-only users
  see no change. The listing's permission justifications still have to cover them.
- **`main` stays at 0.2.0**, the version under review, and is tagged `v0.2.0`.
  GitHub copies check `main`'s manifest version, so pushing 0.3.0 there early would
  tell GitHub users to update before the store has the same version.
- **The work happens on the `multi-service` branch.** Fixes that 0.2.0 needs land
  on `main` first and are merged into the branch.
- **Once 0.2.0 is approved**: merge `multi-service` into `main`, bump to 0.3.0,
  tag `v0.3.0`, upload the store zip, and update LISTING.md, the permission
  justifications and the screenshots in the same commit.
- If the review is still open when 0.3.0 is ready, leave it alone. Cancelling it
  to resubmit would restart the wait.

## Edge case: a running session undoes a switch

A Codex or Grok session already running on the default sign-in keeps its account
in memory. When it renews its tokens it may write them back, quietly reverting a
`firstchair auth use`. A browser that follows would then be dragged back as well.

Refusing to switch while such a session runs (the first version of this) made
every switch fail for someone who keeps a Codex and a Grok terminal open all
day. So the design is to switch anyway and make the write-back harmless:

1. **Switch and record (First Chair):** `auth use` looks for provider processes
   on the default home (Linux: `/proc/<pid>/environ`; macOS: `ps -E`, best
   effort), still switches, names them, and records each as `{pid, started}`
   in `<accounts>/<provider>/.last-use.json` with the target and previous
   account (no tokens). `--strict` refuses instead.
2. **Lose nothing (First Chair + bridge):** `auth sync` copies the default
   sign-in into the profile holding its account when it's newer. The bridge
   runs it whenever the default `auth.json` changes, so rotated refresh tokens
   are always saved before anything can overwrite them.
3. **Tell a revert from a choice (First Chair):** `auth current` reports
   `staleRunning`, the recorded sessions still alive with the same start time
   (a reused PID doesn't count), and `reverted` only while one is. Going back
   to the old account after they've closed is the user's own sign-in.
4. **Repair (bridge):** on such a revert the bridge runs `auth use` back to
   the chosen profile by itself, at most once per five minutes per provider,
   and reports `repaired`. A second write-back inside that window is held and
   shown with the terminal's account named, and **Switch back** stays
   available. When First Chair couldn't list sessions (`stale` null), a return
   within 12 hours is held for the user, never repaired automatically.
5. **Hold still (Lockstep):** the extension never follows a reported revert.
   After a switch from the popup it says how many terminals keep the old login.

## Releasing around the pending store review

Adding websites to an extension's permission list triggers a longer store
review. Chrome also turns an extension off for existing users until they approve
new required access. So:

- **ChatGPT and Grok sites are `optional_host_permissions`.** The update itself
  asks for nothing new. Chrome asks only when someone turns on the ChatGPT or Grok
  tab, and only for that site. Nobody's copy gets turned off, and Claude-only users
  see no change. The listing's permission justifications still have to cover them.
- **`main` stays at 0.2.0**, the version under review, and is tagged `v0.2.0`.
  GitHub copies check `main`'s manifest version, so pushing 0.3.0 there early would
  tell GitHub users to update before the store has the same version.
- **The work happens on the `multi-service` branch.** Fixes that 0.2.0 needs land
  on `main` first and are merged into the branch.
- **Once 0.2.0 is approved**: merge `multi-service` into `main`, bump to 0.3.0,
  tag `v0.3.0`, upload the store zip, and update LISTING.md, the permission
  justifications and the screenshots in the same commit.
- If the review is still open when 0.3.0 is ready, leave it alone. Cancelling it
  to resubmit would restart the wait.

## Edge case: a running session undoes a switch

A Codex or Grok session already running on the default sign-in keeps its account
in memory. When it renews its tokens it may write them back, quietly reverting a
`firstchair auth use`. A browser that follows would then be dragged back as well.

1. **Prevent (First Chair):** `auth use` looks for provider processes on the
   default home (Linux: `/proc/<pid>/environ`; macOS: `ps -E`, best effort). It
   refuses without `--force` and names them.
2. **Remember (First Chair):** each switch writes
   `<accounts>/<provider>/.last-use.json` (target, previous, time; no tokens).
   `auth current` reports `reverted` and `running`.
3. **Hold still (Lockstep):** the bridge reports `reverted` when the default goes
   back to the login First Chair replaced. The extension does not follow it, and
   the popup offers **Switch back**. That re-runs `auth use`, whose write-back
   also saves the reverting session's fresher token into its own profile.
