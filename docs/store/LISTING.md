# Chrome Web Store listing

Everything the developer dashboard asks for, ready to paste. Upload
`dist/lockstep-<version>-store.zip` (built by `tools/build.sh`), not the plain
zip: the store refuses a manifest `key`.

## Package

Upload `dist/lockstep-0.2.0-store.zip`.

## Store listing

**Name** (from the manifest): Lockstep: account switcher for Claude

**Summary** (from the manifest, 100 of 132 characters):
Switch claude.ai accounts in one click, and keep the browser on the account cswap gives Claude Code.

**Description:**

```
Lockstep switches claude.ai between your accounts in one click, with no logging out, no email codes and no waiting.

Save each account once: click Add account, sign in as usual, and Lockstep keeps a copy of that sign-in. After that, pick an account from the toolbar and claude.ai reloads on it. Alt+Shift+C moves to the next account.

Made for Claude Code users
Claude Code's browser tools go through the Claude in Chrome extension, which only works when the browser is on the same account as Claude Code. If you move Claude Code between accounts with cswap (claude-swap), Lockstep can follow it: with the optional local cswap bridge installed, the browser switches to whichever account cswap makes active, then restarts Claude in Chrome so it picks up the change. The badge shows when the browser and Claude Code are on different accounts, and one click brings them back together.

Private by design
- Saved sign-ins stay on your computer. Nothing is sent to us or anyone else: there is no server, no analytics and no account.
- An optional passphrase lock encrypts every saved sign-in (AES-GCM, PBKDF2 with 600,000 iterations).
- Backups are always encrypted with a passphrase you choose.
- Cookie values are never logged.

Good to know
- Switch accounts in Lockstep instead of clicking Log out on claude.ai. Logging out ends that sign-in on Anthropic's side, so the copy Lockstep saved stops working too; Lockstep warns you and shows a ! badge if it happens.
- The cswap bridge is optional and installs separately from GitHub. Without it, Lockstep is a one-click account switcher.

Lockstep is open source (MIT): https://github.com/GrayManSam/lockstep
It is an independent project, not made by or affiliated with Anthropic.
```

**Category:** Productivity → Tools

**Language:** English

**Store icon:** `icons/icon128.png`

**Screenshots** (1280×800): `docs/store/screenshot-1.png`, `screenshot-2.png`, `screenshot-3.png`

**Small promo tile** (440×280): `docs/store/promo-small.png`

**Homepage URL:** https://github.com/GrayManSam/lockstep

**Support URL:** https://github.com/GrayManSam/lockstep/issues

## Privacy practices

**Single purpose:**

```
Switch the browser between the user's saved claude.ai accounts, optionally following the account that the cswap command-line tool has active.
```

**Permission justifications:**

| Permission | Justification |
| --- | --- |
| `cookies` | Saving an account means copying its claude.ai sign-in cookies; switching clears the current ones and restores the saved ones. Only claude.ai and anthropic.com cookies are read or written. |
| `storage` | Keeps the saved accounts and settings on this computer (chrome.storage.local, never synced), and the unlock key in memory-only session storage. |
| `tabs` | Reloads open claude.ai tabs after a switch so they show the new account, and opens the claude.ai login page when adding an account. |
| `nativeMessaging` | Talks to the optional cswap bridge, a local program the user installs, to learn which account cswap has active. Only account numbers, emails and organization names cross it, never a cookie or token. |
| `management` | Restarts the Claude in Chrome extension after a switch so it picks up the new sign-in; finds the user's other copy of Lockstep (GitHub or store) so saved accounts can be moved between them; removes this copy at the user's request after such a move. |
| Host permission `claude.ai` | Reads the name and email of the signed-in account from claude.ai to label a saved account. |
| Host permission `anthropic.com` | Part of the claude.ai sign-in lives in anthropic.com cookies, so they are saved and restored with it. |

**Remote code:** No, I am not using remote code.

**Data usage** (tick these; for each: stored on the user's device only, not sold, not transferred, not used for anything unrelated, not used for credit):

- Personally identifiable information (the account's name and email, shown as its label)
- Authentication information (the saved claude.ai sign-in cookies)

Then tick all three certifications.

**Privacy policy URL:** https://github.com/GrayManSam/lockstep/blob/main/PRIVACY.md

## Distribution

Public, all regions. Free.

## The store ID

The store assigned `edkkekeommhnneecpbpmkbegggemifmb`. It is `STORE_ID` in
`lib/ids.js`, `bridge/install.sh` and `bridge/install.ps1`, so the store copy and
the GitHub copy can hand accounts to each other and the bridge answers both.

## For 0.3.0 (0.2.0 approved and public on 2026-12-09)

**What changes on the listing**

- Name: `Lockstep: account switcher for Claude, ChatGPT and Grok`
- Summary: `Switch Claude, ChatGPT and Grok accounts in one click, and keep the browser on the account your CLI uses (cswap, First Chair).`
- Description: replace it with this (plain text; the store shows line breaks as written):

```
Lockstep switches claude.ai, ChatGPT and Grok between your accounts in one click, with no logging out, no email codes and no waiting.

Save each account once: click Add account, sign in as usual, and Lockstep keeps a copy of that sign-in. After that, pick an account from the toolbar and the site reloads on it. Alt+Shift+C moves to the next account of the site you are on.

ChatGPT and Grok each have their own tab and stay off until you turn them on, which asks Chrome for that site only. If you only use Claude, Lockstep never asks for more.

Made for Claude Code, Codex and Grok Build users
Claude Code's browser tools go through the Claude in Chrome extension, which only works when the browser is on the same account as Claude Code. If you move Claude Code between accounts with cswap (claude-swap), Lockstep can follow it: with the optional local bridge installed, the browser switches to whichever account cswap makes active, then restarts Claude in Chrome so it picks up the change. The ChatGPT and Grok tabs follow Codex and Grok Build the same way, including switches made by First Chair. The badge shows when the browser and the command line are on different accounts, and one click brings them back together.

Knows when a sign-in has ended
Right after each switch, Lockstep checks with the site that the saved sign-in still works. If the site has ended it (Log out, a password change, "log out of all devices"), the account is marked "needs re-login" at once and stays marked until you sign in to it again. The options page keeps a sign-in history (switches, who asked for them, and when a site ended a sign-in) so you can see what happened.

No surprise sign-ins
While you add an account, Google's One Tap prompt is kept off the sign-in page, so it can't sign in your browser's Google account by itself before you choose the one you meant. Continue with Google still works.

Private by design
- Saved sign-ins stay on your computer. Nothing is sent to us or anyone else: there is no server, no analytics and no account.
- An optional passphrase lock encrypts every saved sign-in (AES-GCM, PBKDF2 with 600,000 iterations).
- Backups are always encrypted with a passphrase you choose.
- Cookie values are never logged, and the sign-in history holds only names, times and causes.

Good to know
- Switch accounts in Lockstep instead of clicking Log out on the site. Logging out ends that sign-in on the site's side, so the copy Lockstep saved stops working too; Lockstep warns you and shows a ! badge if it happens.
- The bridge is optional and installs separately from GitHub. Without it, Lockstep is a one-click account switcher.

Lockstep is open source (MIT): https://github.com/GrayManSam/lockstep
It is an independent project, not made by or affiliated with Anthropic, OpenAI or xAI.
```

- Single purpose: replace it with this:

```
Switch the browser between the user's saved accounts on claude.ai, and optionally on ChatGPT and Grok, optionally following the account that the user's command-line tools (cswap, First Chair) have active.
```

- Screenshots: add `docs/assets/popup-chatgpt.png` (padded to 1280×800 with
  `tools/store-images.py`).

**New permission justifications.** These are optional host permissions. The
manifest lists them under `optional_host_permissions`, so installing or
updating asks for nothing new, and existing copies stay on.

| Permission | Justification |
| --- | --- |
| Optional host permission `chatgpt.com` | Asked for only when the user turns on the ChatGPT tab. Saves and restores the chatgpt.com sign-in cookies of each account the user saves. Reads the signed-in account's name and email from chatgpt.com to label it. |
| Optional host permission `openai.com` | Part of the ChatGPT sign-in (auth.openai.com) lives in openai.com cookies, so they are saved and restored with it. |
| Optional host permission `grok.com` | Asked for only when the user turns on the Grok tab. Saves and restores the grok.com sign-in cookies (Grok and Grok Build on the web), and reads the signed-in account to label it. |
| Optional host permission `x.ai` | The Grok sign-in is shared with accounts.x.ai, so those cookies are saved and restored with it. |

**Data usage:** unchanged. Authentication information (session cookies) is
still stored only on the device and never sent anywhere. The privacy policy
(PRIVACY.md) covers the new sites, the on-device sign-in history (names, times
and causes, no cookie values) and the `g_state` cookie that keeps Google's One
Tap prompt from signing in an account by itself.

**Release steps:** merge `multi-service` into `main`, tag `v0.3.0`, then run
`tools/build.sh` and upload `dist/lockstep-0.3.0-store.zip`.

**0.3.1** replaces it before upload: the same features, plus a readable sign-in
history and the new store images. Upload `dist/lockstep-0.3.1-store.zip` instead
of 0.3.0 if 0.3.0 isn't submitted yet. Images: `docs/store/screenshot-1.png` …
`screenshot-5.png` (1280×800), `promo-small.png` (440×280), `marquee.png`
(1400×560). Video: `tools/promo-video.sh` builds `dist/lockstep-promo.mp4`; upload
it to YouTube and paste the link in the store's video field. It's up at
https://youtu.be/aKrC2ME1pKU (thumbnail: `docs/store/youtube-thumbnail.png`).
