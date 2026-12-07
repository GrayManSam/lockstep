# Privacy: Lockstep

Adapted from the upstream Claude Switch Account policy.

The extension collects, transmits, sells and shares nothing. There is no server,
no analytics and no third party.

**What it stores, on this computer only:** the cookies of each saved claude.ai
session (including `sessionKey`), plus each profile's name, email, organization
and color, in `chrome.storage.local`. Nothing is synced to a Google or Brave
account. With the passphrase lock on, the cookies are encrypted with AES-GCM; the
key is held in memory only until the browser closes.

**Network requests:** the extension calls the claude.ai API with the cookies
already in your browser, only to read the name and email of the account you
save. It also reloads open claude.ai tabs after a switch.

**Local bridge (optional):** if you install `bridge/`, the extension talks to a
program on your own computer over native messaging. That program reads which
account cswap has active and can run `cswap switch`. Only account numbers,
emails, organization ids/names and switch results cross it; never a cookie or
token.

**Backups** are files you export yourself and are always encrypted with a
passphrase you choose.
