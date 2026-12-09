<p align="center">
  <img src="docs/assets/banner.svg" alt="Lockstep: a terminal runs cswap switch 5, and the browser follows to account 5" width="760">
</p>

# Lockstep

**Keep your browser's Claude account in step with Claude Code's.**

Lockstep is a Chrome and Brave extension for people with more than one
Claude account. It saves each account's claude.ai login once, then switches
between them in one click, without logging out and back in.

If you use [cswap](https://github.com/realiti4/claude-swap) to move Claude
Code between accounts, Lockstep follows it. When cswap switches, the browser
switches to the same account and Claude in Chrome restarts on it, so Claude
Code's browser tools keep working.

It does the same for **ChatGPT** and **Grok**, each in its own tab. There,
[First Chair](https://github.com/GrayManSam/firstchair) is the CLI side.
When Codex or Grok Build moves to another account, the browser moves with it.

Everything stays on your computer. There's no server, no sign-up and no
remote code.

▶ **[Watch the 50-second demo](https://youtu.be/aKrC2ME1pKU)**

<p align="center">
  <img src="docs/assets/popup.png" alt="The Lockstep popup: Claude Code and the browser both on account 3, a list of saved accounts with their cswap numbers, one flagged as needing a new login, and a cswap account with no browser session yet" width="360">
</p>

> Early software (`0.3.1`. ChatGPT and Grok, First Chair, dead sign-ins caught at the
> switch and the sign-in history are new in 0.3; see the
> [release notes](https://github.com/GrayManSam/lockstep/releases)). Tested on
> Brave for Linux with Claude in Chrome 1.0.110 and cswap 1.2.0. Chrome, Chromium and
> macOS should work the same way but haven't been tested yet. The Windows installer is
> untested.

## Contents

- [Why](#why)
- [Install](#install)
- [Add your accounts](#add-your-accounts)
- [Switch accounts](#switch-accounts)
- [Follow cswap](#follow-cswap)
- [ChatGPT and Grok](#chatgpt-and-grok)
- [Lock and backups](#lock-and-backups)
- [Sign-in history](#sign-in-history)
- [Safety and privacy](#safety-and-privacy)
- [Troubleshooting](#troubleshooting)
- [Where things are kept](#where-things-are-kept)
- [Development](#development)
- [Credits](#credits)

## Why

claude.ai has no account switcher. Changing accounts means logging out,
logging in and waiting for an email code, every time.

It gets worse with Claude Code. Its browser tools go through Anthropic's
Claude in Chrome extension, and that only pairs with Claude Code when both
are signed in to the same account. Claude in Chrome has no account setting
of its own: it uses whatever account claude.ai is logged in to. So when cswap
moves Claude Code to another account, by hand or with `cswap auto`, the
browser tools stop working until you log the browser in to the same account.

Lockstep closes that gap. It keeps a copy of each account's claude.ai session
and swaps the right one in when cswap switches.

## Install

**1. The extension.** Either:

- **[Chrome Web Store](https://chromewebstore.google.com/detail/edkkekeommhnneecpbpmkbegggemifmb)**
  (Chrome and Brave): install it from there. It updates itself.
- **From GitHub**: download this repository (`git clone` or **Code → Download
  ZIP**), open `chrome://extensions` (or `brave://extensions`), turn on
  **Developer mode**, click **Load unpacked** and pick the repository folder.
  This copy doesn't update itself: the popup says when a newer version is out,
  and `git pull` then reload brings it up to date.

Pin Lockstep from the puzzle-piece menu.

The two copies have different IDs, so the browser treats them as separate
extensions and each keeps its own saved accounts. To move from one to the
other, install the new one next to the old: its popup offers **Copy them
here**. That copies every saved account, and the lock if you have one (unlock
with the same passphrase). The old copy then stops syncing and offers to
remove itself. Don't remove the old copy first: removing an extension deletes
its saved accounts.

**2. The cswap bridge** (only if you use cswap). It's a small Python script,
standard library only, that lets the extension read which account cswap has
active:

```sh
bridge/install.sh              # Linux and macOS: Chrome, Chromium and Brave
bridge/install.sh --uninstall
```

```powershell
powershell -ExecutionPolicy Bypass -File bridge\install.ps1   # Windows (untested)
```

The installer copies the bridge into `~/.local/share/lockstep/`
(`~/Library/Application Support/lockstep/` on macOS) and registers it for
Lockstep's two IDs only (the store copy and the GitHub copy), so no other
extension can talk to it. Run it again after
you update Lockstep, then reload the extension.

**3. Turn the lock on.** Open the popup, click ⚙, and set a passphrase. See
[Lock and backups](#lock-and-backups).

## Add your accounts

For each account:

1. Click **⇥ Add account**. Lockstep saves the account you're on, logs the
   browser out of claude.ai *locally*, and opens the login page.
2. Log in to the next account as usual.
3. Lockstep saves the new session by itself a few seconds after the login
   finishes. The badge shows the account's initials.

The name and email come from claude.ai. You can rename an account, change its
color or drag it into a new order on the settings page.

If your browser is signed in to Google, Google's **One Tap** prompt could sign
the login page in to that Google account by itself before you choose the one
you mean. Lockstep keeps One Tap hidden on the login pages (it sets Google's own
`g_state` cooldown cookie, which never moves with an account), so the account
you add is the one you pick. **Continue with Google** still works.

> **Never click "Log out" on claude.ai for an account you've saved.** That
> ends the session on Anthropic's side, and Lockstep's saved copy stops
> working. Use **Add account** instead. It only clears cookies in your browser.

## Switch accounts

- **Click an account** in the popup. Every open claude.ai tab reloads on the
  new account.
- **Alt+Shift+C** moves to the next account in your order. Change the key at
  `chrome://extensions/shortcuts`.
- **The badge** shows the active account's initials in its color. Other
  badges mean something needs you:

  | Badge | Meaning |
  | --- | --- |
  | 🔒 | Claude Code moved to another account, but Lockstep is locked and can't follow. Unlock and it catches up by itself |
  | ≠ | The browser and Claude Code are on different accounts. Open Lockstep and click **Sync browser to Claude Code** |
  | `!` | This account's saved sign-in has ended: someone clicked Log out on claude.ai, or it expired. Lockstep notices a log-out the moment it happens. Sign in again with Add account |
  | `NEW` | A fresh login is waiting to be saved |

claude.ai renews its session cookie from time to time. Lockstep saves each
renewal as it happens and the account you're leaving just before every switch,
so the copy it keeps is always current. **↻ Update current** does the same by
hand.

Right after each switch, Lockstep also asks the site whether the restored
sign-in still works. One that was ended while it sat saved (Log out, a password
change, "log out of all devices") is marked **needs re-login** at once, and stays
marked until you sign in to it again: switching away never saves the dead copy
over it. Cloudflare checks and network errors aren't mistaken for a sign-out.

## Follow cswap

With the bridge installed, the top of the popup shows both sides:

```
Claude Code: acct 3 · Browser: acct 3 ✓
```

How it works:

```
cswap ──status──▶ cswap bridge ──native messaging──▶ Lockstep
                  polls `cswap status --json`         restores that account's session,
                  every 2.5 s; sends only the         restarts Claude in Chrome,
                  number, email and organization      reloads claude.ai tabs
```

Lockstep matches its saved accounts to cswap's by email, plus organization
when both sides know it. A saved account that cswap doesn't know shows **not
in cswap**. A cswap account with no browser session is listed under the
others with **click to add it**.

The bridge uses only cswap's documented `status --json`, `list --json` and
`switch --json`, so cswap needs no changes or plug-ins.

Settings (⚙ → Claude Code sync):

| Setting | Default | What it does |
| --- | --- | --- |
| Connect to the local cswap bridge | on | Shows the sync line and lists cswap's accounts |
| Follow cswap | on | When cswap's active account changes, switch the browser to the same account |
| Restart Claude in Chrome after every switch | on | Turns Claude in Chrome off and on so it picks up the new login |
| Also run `cswap switch` when I switch in the browser | off | One click in the popup moves Claude Code too |
| Claude in Chrome extension ID | `fcoeoabgfenejglbffodgkkbkcdhcgfn` | The Chrome Web Store ID. Brave uses the same one |

**What we measured.** Two round trips (`cswap switch 2`, then `cswap switch 3`)
on Brave for Linux: each time the browser followed, Claude in Chrome
restarted, and Claude Code's browser tools reconnected by themselves. No
`/chrome` → Reconnect was needed. That's why the restart is on by default.

**Limits.**

- Lockstep follows cswap's **default** account only. A terminal started with
  `cswap run N` uses its own account and isn't tracked.
- While the lock is on and locked, Lockstep can't read the saved sessions, so
  it can't follow. The badge turns to 🔒, and Lockstep catches up as soon as
  you unlock. The lock resets whenever the browser restarts or the extension
  reloads.
- Lockstep follows a *change*. If the browser drifts off Claude Code's account
  (after Add account, or a switch by hand), the badge shows ≠ and the popup
  offers **Sync browser to Claude Code**.
- While you're adding an account, following waits (up to 15 minutes) so it
  can't wipe the login you're typing. Sync still works if you click it.
- Switching in the browser doesn't move Claude Code unless you turn on the
  reverse setting above.

## ChatGPT and Grok

Click **ChatGPT** or **Grok** at the top of the popup, then **Turn on**.
Chrome asks you to let Lockstep read that site's sign-ins:

- ChatGPT: chatgpt.com and openai.com. A switch moves only ChatGPT and its
  login page (auth.openai.com). The API dashboard (platform.openai.com) and the
  admin console stay signed in as they were, unless you turn on **Also switch
  the OpenAI API dashboard and admin console** in ⚙.
- Grok: grok.com and x.ai. One Grok account covers Grok chat and Grok Build on
  the web. The x.ai sign-in is shared across x.ai, so console.x.ai follows a
  Grok switch too.

Until you turn one on, Lockstep asks for nothing beyond Claude's sites.
Turning it off in ⚙ hands the site access back and keeps the saved accounts.

<p align="center">
  <img src="docs/assets/popup-chatgpt.png" alt="The ChatGPT tab: Codex and the browser on the same account, saved accounts with their First Chair login and how much of its limit is used, and a First Chair login with no browser session yet" width="360">
</p>

Saving, switching, Add account, the lock and backups work the same as for
Claude. Each service keeps its own list. The popup opens on the tab for the
site you're looking at, and **Alt+Shift+C** cycles that site's accounts.

**Following the CLI.** With the bridge installed (the same `bridge/install.sh`),
Lockstep reads two things:

- The default sign-in of Codex (`~/.codex`) and Grok Build (`~/.grok`). When a
  terminal signs that CLI in to another account, the browser follows within a
  few seconds. Following is on by default, as it is for Claude.
- [First Chair](https://github.com/GrayManSam/firstchair)'s named logins
  (`firstchair auth login codex work`). Each saved browser account shows its
  First Chair login and how much of its limit is used. A First Chair login with
  no browser session yet is listed with **click to add it**.

**Automatic switching.** First Chair can also switch Codex and Grok Build by
itself when an account nears its limit, the way `cswap auto`
does for Claude Code. Every such switch goes through `auth use`, so the browser
follows it like any other, and the [sign-in history](#sign-in-history) says it
was First Chair's automatic switch and why ("work: active over 5h line").

**Switching the CLI.** `firstchair auth use codex work` makes the `work` login
the default sign-in, the way `cswap switch` does for Claude Code. It first
saves the login it replaces back to that login's own profile, because Codex
renews its tokens as it runs. The browser follows. To go the other way, turn
on **Also run `firstchair auth use`** for that service in ⚙. Then a click in
the popup moves the CLI too.

**Limits.**

- A terminal that runs a First Chair login directly (`CODEX_HOME=<its folder>
  codex`) doesn't change the default sign-in, so the browser can't see it.
  This is the same as `cswap run N`. Use `firstchair auth use` instead.
- A Codex or Grok terminal that is already open keeps the account it started
  with until you restart it. Switching still works while it's open: First Chair
  switches, names the terminals left on the old login, and records them. If one
  of them later writes its old login back when it renews it, Lockstep switches
  back on its own and says so in the popup. If it writes it back again within
  five minutes, Lockstep stops and asks you to restart that terminal; it waits
  until you pick an account or press **Switch back**. The bridge also has First
  Chair save each new login into its profile as soon as it changes, so a
  write-back never costs the other account its newest token. Signing back in
  yourself after those terminals have closed is left alone.
- One email can be in several ChatGPT workspaces, and Codex signs in to one of
  them. Lockstep matches First Chair profiles by email and workspace, so give
  each workspace its own profile (`firstchair auth login codex hello-county`,
  `hello-personal`).
- Grok's site doesn't always say which email is signed in. If it doesn't, name
  the account when you save it. Lockstep recognises it by its session after
  that. Following needs the email, so set it in ⚙ → Accounts.

## Lock and backups

**The passphrase lock** encrypts every saved session:

- Your passphrase becomes a key through PBKDF2-SHA-256 with 600,000
  iterations and a random salt. That key encrypts each account's cookies with
  AES-GCM-256 and a fresh random IV.
- The unlocked key lives in the browser's session storage, which is kept in
  memory and cleared when the browser closes, so you unlock once per browser
  session.
- A wrong passphrase fails before anything changes. Changing the passphrase
  re-encrypts everything; turning the lock off decrypts it back.

Without the lock, anyone who can read your browser profile folder can read
the saved sessions. With 3 or more accounts, turn it on.

**Backups** are always encrypted, with a passphrase you choose when you export
(it can differ from the lock's). Names and emails are inside the encrypted
part too. There is no plaintext export. Import merges by email, so you can
restore onto a browser that already has some accounts.

<p align="center">
  <img src="docs/assets/popup-locked.png" alt="The popup while locked: a passphrase field and an Unlock button" width="360">
</p>

## Sign-in history

⚙ → **Sign-in history** lists what happened to your sign-ins, newest first:
switches (and whether you, the shortcut or the command line asked for them),
Add account, each time a site ended a sign-in (with the browser's cause),
logins a site rejected right after a switch, and every move of cswap, Codex or
Grok Build (with who made it: First Chair's automatic switcher, First Chair by
hand, or something outside it).

<p align="center">
  <img src="docs/assets/options-history.png" alt="The sign-in history: a switch to an old trial account the site rejected, Add account for it, a First Chair automatic Codex switch with its reason, and cswap moving Claude Code" width="420">
</p>

It keeps the newest 300 events, in this browser only, with account names,
times and causes: never a cookie value. **Copy** puts it on the clipboard for a
bug report; **Clear** deletes it.

## Safety and privacy

- **Local only.** Saved sessions stay in `chrome.storage.local` on your
  computer. They're never synced to a Google or Brave account and never sent
  anywhere.
- **Two kinds of request.** Lockstep asks the site itself (claude.ai, and
  chatgpt.com or grok.com once you turn them on) who is signed in: to name an
  account you're saving, and right after a switch to check the sign-in still
  works. And it talks to the local bridge. Only account numbers, emails,
  organization and workspace ids, profile names, usage percentages and switch
  results cross the bridge. Never a cookie or a token, in either direction.
- **No cookie values in logs.** Lockstep logs cookie *names* when it saves an
  account, so you can see what claude.ai uses. Values never reach the console.
- **Claude in Chrome's own data is left alone.** Lockstep writes claude.ai's
  cookies, then restarts Claude in Chrome; it never reads or changes that
  extension's storage. Cloudflare's cookies (`cf_clearance`, `__cf_bm`) are
  left alone too; you can add names to that list in the settings.
- **Small permission set:** `cookies`, `storage` and `tabs` to swap sessions
  and reload tabs, `nativeMessaging` for the bridge, `management` only to
  restart Claude in Chrome, and access to claude.ai and anthropic.com.
  chatgpt.com and openai.com, or grok.com and x.ai, are optional: Chrome asks
  for them only when you turn that tab on. No access to other sites, no content
  scripts, no remote code.
- **The only cookie Lockstep sets for itself** is Google's `g_state` on the
  login pages, which keeps One Tap from signing in an account on its own.

The full policy is in [PRIVACY.md](PRIVACY.md).

## Troubleshooting

| What you see | What to do |
| --- | --- |
| "cswap bridge not connected" | Run `bridge/install.sh`, then reload the extension. If it still fails, the error after the colon says why (for example, the host isn't registered for this browser) |
| "The bridge runs, but it cannot find cswap" | Install cswap, or run the installer again from a shell where `cswap` is on your PATH |
| Claude Code's browser tools say "not connected" | Look at the badge. 🔒: unlock Lockstep. ≠: click **Sync browser to Claude Code**. If the popup's sync line shows ✓ and it's still not connected, run `/chrome` in Claude Code and choose Reconnect. If that fails too, open Claude in Chrome's settings, check its account (bottom left) matches Claude Code's, sign out and back in, then restart Claude Code (`claude --resume` keeps the conversation). Claude in Chrome has its own sign-in, which Lockstep doesn't change |
| An account shows **needs re-login** | The site no longer accepts its saved session: it was logged out (Log out, a password change, "log out of all devices"), or it went unused past the site's limit. Lockstep asks the site right after each switch, so a session that died while it sat saved is marked at once. It stays marked until you log in to it again: switching away doesn't save the dead copy over it. Click **Add account**, log in to it again, and it's saved over the old copy. The options page's **Sign-in history** shows when and how each sign-in ended |
| **Add account** signed in the wrong Google account by itself | Google's One Tap prompt did it. Lockstep 0.3 keeps One Tap hidden on the sign-in pages (it sets Google's own `g_state` cookie), so reload the extension and try again. **Continue with Google** still works. Remove the wrong account with its ✕ |
| "No claude.ai session in this browser" | claude.ai is logged out in this browser. A tab can still *look* logged in until it reloads. Click an account to restore it |
| "Locked" | Enter your passphrase. The key is forgotten when the browser closes or the extension reloads |

## Where things are kept

| What | Where |
| --- | --- |
| Saved accounts and settings | The extension's `chrome.storage.local`, in your browser profile |
| Unlocked key | `chrome.storage.session`, in memory only |
| Sign-in history | The extension's `chrome.storage.local` (`lockstep_events`), newest 300 |
| Bridge | `~/.local/share/lockstep/` (macOS: `~/Library/Application Support/lockstep/`, Windows: `%LOCALAPPDATA%\lockstep\`) |
| Bridge registration | The browser's `NativeMessagingHosts/io.github.graymansam.lockstep.json` (Windows: the registry under `HKCU\Software\…\NativeMessagingHosts`) |

## Development

Plain Manifest V3 and vanilla JavaScript: there is no build step. Load the
folder unpacked and reload it after a change.

```sh
node --test tests/*.test.mjs            # the service worker against a fake chrome.* API
python3 -m unittest discover -s tests    # the bridge against a fake cswap
node tools/screenshots.mjs               # README screenshots, made-up accounts only
python3 tools/store-images.py            # Chrome Web Store screenshots, tiles (after the above)
tools/promo-video.sh                     # dist/lockstep-promo.mp4 (renders on a server, encodes here)
tools/build.sh                           # tests, then dist/lockstep-<version>.zip and -store.zip
```

The tests use made-up accounts only. They cover:

- saving a session and restoring it exactly (sameSite, host-only cookies, a
  renewed session cookie)
- never saving a manual login over the wrong account, including a teammate's
  login in the same Team
- flagging expired sessions, catching a revoked one right after a switch, and
  never reviving a dead one by switching away from it
- Google One Tap's cooldown: set on Add account, never shortened, never moved
- the sign-in history: what it records, its cap, and no cookie values in it
- ChatGPT and Grok: split session tokens, workspaces, scope (the API dashboard
  stays signed in), following First Chair, its automatic switches, and
  write-back repair
- the lock: on, off, wrong passphrase, changed passphrase
- encrypted export and import, and refusing damaged or hostile backup files
- following cswap, the reverse switch and its loop guard, a bridge that
  drops mid-request, and a login in progress
- the keyboard shortcut
- that no cookie value reaches the console or crosses the bridge

| File | What it does |
| --- | --- |
| `background.js` | The service worker: save, switch, lock, backup, follow cswap |
| `lib/cookies.js` | Read, clear and restore a site's cookies; Google One Tap's cooldown |
| `lib/services.js` | Claude, ChatGPT and Grok as data: domains, login cookies, pages |
| `lib/ui.js` | Shared popup and settings helpers, history sentences |
| `lib/crypto.js` | PBKDF2 and AES-GCM, WebCrypto only |
| `lib/storage.js` | Saved accounts and settings |
| `lib/bridge.js` | The native messaging port to the bridge |
| `popup.*`, `options.*` | The popup and the settings page |
| `bridge/` | The bridge (cswap and First Chair) and its installers |
| `tools/` | Build, screenshots, store images, promo video |

## Credits

Lockstep started from Smeagolworms4's
[Account Switcher for Claude](https://github.com/Smeagolworms4/claude-switch-account)
(MIT), which worked out how to save and restore claude.ai sessions in an
extension. Lockstep adds the cswap bridge, the lock, encrypted backups, the
settings page, automatic saving and expiry detection, ChatGPT and Grok, and
the sign-in history. [cswap](https://github.com/realiti4/claude-swap) is
realiti4's. [First Chair](https://github.com/GrayManSam/firstchair) is the CLI
side for Codex and Grok Build.

Lockstep is an independent project. It isn't made by or affiliated with
Anthropic, OpenAI or xAI. Claude, Claude Code and Claude in Chrome are
Anthropic's products; ChatGPT and Codex are OpenAI's; Grok and Grok Build are
xAI's.

MIT licensed: see [LICENSE](LICENSE).
