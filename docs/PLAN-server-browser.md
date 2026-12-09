# Lockstep on the factory server: not needed today, and how it would work

Checked 2026-12-07 on dl380 and in starforge (`account-rotation`).

## What the factory does with browsers

- **Web search and page reads** go through Claude Code's built-in WebSearch and
  WebFetch tools (`src/runners/shared.mjs:21`, `src/runners/claude.mjs:38`), and
  Codex's own web search. Both run on the provider's side: no browser, no
  claude.ai cookie, so the browser's account doesn't matter.
- **Chromium** is driven by the factory itself, never by an agent: screenshots
  of each built product (`src/shots.mjs`, Playwright with
  `/opt/starforge/tools/ms-playwright`) and the pre-QA browser check (pa11y,
  Lighthouse, a product's own browser tests; `src/browsercheck.mjs`). Each run
  uses a throwaway headless profile (`/tmp/playwright_chromiumdev_profile-*`)
  and opens the factory's own local pages. No site login is involved.
- Nothing starts Claude Code with `--chrome`, and Claude in Chrome isn't
  installed for the factory account.

So there is no signed-in browser on the server for Lockstep to switch, and the
Claude account a session leases has no browser counterpart to follow.

## If the factory ever needs a signed-in browser

For example, an agent driving claude.ai or another site with Claude in Chrome.

**Don't switch one shared browser.** The factory runs several sessions on
different Claude accounts at once. A browser's cookie jar holds one claude.ai
login at a time, so switching it for one session would sign out every other
session using it. That is the job Lockstep does on the laptop, where one person
uses one account at a time; it doesn't fit parallel sessions.

**Instead, one browser profile per account slot:**

1. `~/.config/starforge/browsers/<slot>/` holds a Chromium user-data-dir per
   cswap account slot (mode 0700, like `accounts/<n>/`).
2. When the factory leases slot N for a session that wants a browser, it
   starts headless Chromium with `--user-data-dir` set to slot N's folder, the
   same way the Claude runner stages that slot's `.credentials.json`. The lease
   decides the account, so nothing has to switch or follow anything.
3. Each profile gets its own login, made on the server once per account,
   exactly as `deploy/server/relogin-accounts.sh` does for Claude Code. Never
   copy the laptop's cookies or Lockstep's saved sessions: a session used from
   two machines is the sharing that signed accounts out before. claude.ai's
   login sends an email code (or uses Google sign-in), so the first login
   needs a person; a small script can open the login page in that profile
   and wait for the code.
4. If Claude in Chrome is wanted, its extension is loaded into each profile;
   Lockstep itself isn't needed there.

Lockstep could still run headless (Chromium's `--headless=new` runs MV3
extensions, and `--load-extension` works in Chromium and Chrome for Testing,
which is what the server has), but per-slot profiles make it unnecessary.

## Open questions

- Is there a real task that needs an agent in a signed-in browser? Until there
  is, nothing should be built.
- Which sites besides claude.ai would it need, and with which accounts?
