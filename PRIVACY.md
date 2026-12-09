# Privacy: Lockstep

Adapted from the upstream Claude Switch Account policy.

The extension collects, transmits, sells and shares nothing. There is no server,
no analytics and no third party.

**What it stores, on this computer only:** the cookies of each saved session
(claude.ai and anthropic.com; and, if you turn them on, chatgpt.com and
openai.com, or grok.com and x.ai), plus each profile's name, email, organization
or workspace, and color, in `chrome.storage.local`. Nothing is synced to a Google or Brave
account. With the passphrase lock on, the cookies are encrypted with AES-GCM; the
key is held in memory only until the browser closes.

**Sign-in history, on this computer only:** the last 300 sign-in events (a switch,
Add account, a site ending a sign-in, the CLI moving to another account), each with
its time, the account's name or email, and the cause. It holds no cookie values. It
is never sent anywhere; the options page shows it, and **Clear** deletes it.

**Google's sign-in prompt:** on the sites' sign-in pages Lockstep sets Google's own
`g_state` cookie, which tells Google's One Tap prompt to stay hidden, so that it
can't sign in an account on its own while you add a different one.

**Network requests:** the extension calls the service's own site with the
cookies already in your browser, only to read the name and email of the account
you save. These are claude.ai, chatgpt.com (`/api/auth/session`, whose access
token is read past and never kept) and grok.com. It also reloads that site's
open tabs after a switch. It reads ChatGPT and Grok sign-ins only after you turn
that service on and Chrome grants the site.

**Local bridge (optional):** if you install `bridge/`, the extension talks to a
program on your own computer over native messaging. That program reads which
account cswap has active and can run `cswap switch`. It also reads which
account Codex and Grok Build are signed in to, and First Chair's named logins
and their usage percent, and can run `firstchair auth use`. Only account
numbers, profile names, emails, organization ids/names, usage percents and
switch results cross it; never a cookie or token.

**Update check (GitHub copy only):** a copy loaded from a GitHub checkout reads
`manifest.json` from github.com/GrayManSam/lockstep once a day to see whether a
newer version is out. It sends no cookies and nothing about you. Copies from the
Chrome Web Store never make this request; the store updates them.

**Moving between copies:** the Chrome Web Store copy and the GitHub copy can
hand saved accounts to each other, inside your browser, when you click **Copy
them here**. Only those two extension IDs are answered; no other extension can
ask for your saved sessions.

**Backups** are files you export yourself and are always encrypted with a
passphrase you choose.
