/**
 * Lockstep: service worker.
 *
 * Based on Smeagolworms4/claude-switch-account (MIT, see LICENSE). claude.ai
 * keeps you signed in with cookies (sessionKey chief among them). A profile is
 * a snapshot of those cookies; switching clears the jar, restores the target
 * profile, and reloads claude.ai tabs. Nothing is sent anywhere: the only
 * requests the extension makes are to claude.ai itself (to label a profile with
 * its name and email) and to the local cswap bridge over native messaging.
 */

import {
  clearCookies,
  isLoggedIn,
  liveSessionCookie,
  makeExcluder,
  SESSION_COOKIE,
  liveSessionHash,
  logCookieNames,
  ORG_COOKIE,
  orgUuidOf,
  readCookies,
  sessionHashOf,
  writeCookies
} from "./lib/cookies.js";
import {
  checkPassphrase,
  decryptJson,
  deriveKeyBytes,
  encryptJson,
  fromB64,
  importAesKey,
  PBKDF2_ITERATIONS,
  randomBytes,
  toB64
} from "./lib/crypto.js";
import {
  clearSessionKey,
  COLORS,
  DEFAULT_SETTINGS,
  getState,
  isUnlocked,
  LockedError,
  publicState,
  readProfileCookies,
  saveSessionKey,
  setState,
  STORAGE_KEY,
  writeProfileCookies
} from "./lib/storage.js";
import {
  bridgeConnected,
  bridgeStatus,
  connectBridge,
  disconnectBridge,
  patchBridgeStatus,
  postBridge,
  requestBridge,
  setBridgeHandler,
  settleRequest
} from "./lib/bridge.js";
import { LOCKSTEP_IDS, UPDATE_MANIFEST_URL } from "./lib/ids.js";

const CHECK_KEY = "cas_check"; // { id, until }: watch for a /login redirect after a switch
const GUARD_KEY = "cas_guard"; // { email, until }: a cswap switch we asked for ourselves
const ADDING_KEY = "cas_adding"; // { since } while the Add-account flow waits for a login
const ADDING_PAUSE_MS = 15 * 60_000; // an abandoned add stops pausing the follow after this
const HANDED_KEY = "lockstep_handed_over"; // { to, at }: accounts were moved to the other copy
const UPDATE_KEY = "lockstep_update"; // { checkedAt, latest }: GitHub copies only
// Both strings predate the Lockstep name; changing them would break existing locks and backups.
const VERIFIER = "claude-account-switcher";
const BACKUP_FORMAT = "claude-account-switcher-backup";

/* ------------------------------------------------------------ serialize --- */

// One action at a time, so a double click or a bridge event can't interleave
// with a switch that is halfway through swapping cookies.
let queue = Promise.resolve();
function exclusive(fn) {
  const run = queue.then(() => fn());
  queue = run.catch(() => {});
  return run;
}

/* ------------------------------------------------------------- identity --- */

/** Asks claude.ai who the current cookies belong to (upstream's probe). */
async function probeIdentity() {
  // /api/auth/current_account (upstream's first choice) returned 404 on 2026-12-07.
  const endpoints = [
    "https://claude.ai/api/bootstrap",
    "https://claude.ai/api/organizations"
  ];
  const found = { email: null, name: null, org: null };
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) continue;
      const text = await res.text();
      found.email ||= text.match(/"email_address"\s*:\s*"([^"]+)"/)?.[1] || null;
      found.name ||=
        text.match(/"full_name"\s*:\s*"([^"]+)"/)?.[1] ||
        text.match(/"display_name"\s*:\s*"([^"]+)"/)?.[1] ||
        null;
      found.org ||= text.match(/"name"\s*:\s*"([^"]+)"/)?.[1] || null;
      if (found.email && found.name) break;
    } catch {
      /* endpoint unavailable, try the next one */
    }
  }
  if (!found.name && found.email) found.name = found.email.split("@")[0];
  return found;
}

/* -------------------------------------------------------------- helpers --- */

const sameEmail = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();

function findByIdentity(state, email, orgUuid) {
  const byEmail = state.accounts.filter((a) => sameEmail(a.email, email));
  if (byEmail.length <= 1) return byEmail[0] || null;
  return byEmail.find((a) => orgUuid && a.orgUuid === orgUuid) || byEmail[0];
}

function initials(account) {
  const source = account?.label || account?.name || account?.email || "?";
  return source
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");
}

async function liveOrgUuid() {
  const [cookie] = await chrome.cookies.getAll({ domain: "claude.ai", name: ORG_COOKIE });
  return cookie?.value || null;
}

/**
 * Does the live browser session belong to this profile? sessionKey rotates, so
 * a hash mismatch alone proves nothing; a different organization does.
 *
 * confirm: about to overwrite the profile with the live cookies. Two people in
 * one Team share an organization, and an old profile may have none recorded,
 * so then ask claude.ai whose session this is before trusting it.
 */
async function liveSessionBelongsTo(account, { confirm = false } = {}) {
  if (!account || !(await isLoggedIn())) return false;
  if (account.sessionHash && account.sessionHash === (await liveSessionHash())) return true;
  // claude.ai's own answer decides first: switching organization inside claude.ai
  // changes lastActiveOrg, and must not stop the renewed session being saved.
  if (confirm && account.email) {
    const { email } = await probeIdentity();
    if (email) return sameEmail(email, account.email);
  }
  const org = await liveOrgUuid();
  if (account.orgUuid && org && account.orgUuid !== org) return false;
  return true;
}

async function snapshotInto(state, account) {
  const cookies = await readCookies(state.settings.exclude);
  logCookieNames(`captured "${account.label}"`, cookies);
  await writeProfileCookies(state, account, cookies);
  account.sessionHash = await sessionHashOf(cookies);
  account.orgUuid = orgUuidOf(cookies) || account.orgUuid || null;
  account.savedAt = Date.now();
  account.needsRelogin = false;
  delete account.endedAt;
}

async function reloadClaudeTabs() {
  const tabs = await chrome.tabs.query({ url: ["https://claude.ai/*", "https://*.claude.ai/*"] });
  await Promise.all(tabs.map((tab) => chrome.tabs.reload(tab.id).catch(() => {})));
  return tabs.length;
}

async function focusOrOpen(url) {
  // Prefer the claude.ai tab the user is looking at.
  const tabs = await chrome.tabs.query({ url: ["https://claude.ai/*"] });
  const tab = tabs.find((t) => t.active && t.highlighted) || tabs.find((t) => t.active) || tabs[0];
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true, url });
    await chrome.windows.update(tab.windowId, { focused: true });
    return tab.id;
  }
  return (await chrome.tabs.create({ url }))?.id ?? null;
}

/** Toggles Claude in Chrome off and on so it re-reads the claude.ai login. */
async function restartClaudeInChrome(state) {
  const id = state.settings.cicExtensionId;
  const info = await chrome.management.get(id).catch(() => null);
  if (!info) return "Claude in Chrome is not installed in this browser.";
  if (!info.enabled) return "Claude in Chrome is disabled; left it off.";
  await chrome.management.setEnabled(id, false);
  await chrome.management.setEnabled(id, true);
  return "Restarted Claude in Chrome.";
}

/* ---------------------------------------------------------------- badge --- */

async function updateBadge(stateArg) {
  const state = stateArg || (await getState());
  const active = state.accounts.find((a) => a.id === state.activeId);
  const locked = !(await isUnlocked(state));
  const adding = (await chrome.storage.session.get(ADDING_KEY))[ADDING_KEY];

  // Is the browser behind cswap? Only meaningful while following is on.
  const { cswap } = bridgeConnected() ? await bridgeStatus() : {};
  const loggedIn = await isLoggedIn();
  const behind =
    state.settings.followCswap && cswap?.email && !(loggedIn && sameEmail(active?.email, cswap.email))
      ? cswap
      : null;

  let text = active ? initials(active) : "";
  let color = active?.color || "#6b6966";
  const handed = (await chrome.storage.local.get(HANDED_KEY))[HANDED_KEY];
  if (handed) {
    await chrome.action.setBadgeText({ text: "OLD" });
    await chrome.action.setBadgeBackgroundColor({ color: "#6b6966" });
    await chrome.action.setTitle({ title: "Lockstep moved to your other copy. Open this one to remove it." });
    return;
  }
  if (adding && loggedIn) {
    text = "NEW";
    color = "#5fa87c";
  } else if (behind && locked) {
    text = "🔒";
    color = "#c9a227";
  } else if (behind) {
    text = "≠";
    color = "#c9a227";
  } else if (active?.needsRelogin) {
    text = "!";
    color = "#c2687f";
  }

  const title = [
    "Lockstep",
    active ? `Browser: ${active.label}${active.email ? ` (${active.email})` : ""}` : "No saved account active",
    behind ? `Claude Code: acct ${behind.number ?? "?"} (${behind.email})` : null,
    behind && locked ? "Locked: unlock to follow Claude Code" : null,
    behind && !locked ? "Not in sync: open Lockstep to sync" : null,
    !behind && locked ? "Locked" : null,
    active?.needsRelogin ? "Signed out: use Add account to sign in again" : null
  ]
    .filter(Boolean)
    .join("\n");

  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  if (chrome.action.setBadgeTextColor) {
    await chrome.action.setBadgeTextColor({ color: "#1f1e1d" }).catch(() => {});
  }
  await chrome.action.setTitle({ title });
}

/* ------------------------------------------------------- active account --- */

/**
 * Works out which profile the browser is really on, even after a manual login,
 * and records it. Returns { loggedIn, liveUnsaved }.
 */
async function detectActive(state) {
  const live = await liveSessionCookie();
  if (!live) return { loggedIn: false, liveUnsaved: false };

  const hash = await liveSessionHash();
  const org = await liveOrgUuid();
  let match = state.accounts.find((a) => a.sessionHash && a.sessionHash === hash);
  if (!match && org) {
    const byOrg = state.accounts.filter((a) => a.orgUuid === org);
    if (byOrg.length === 1) match = byOrg[0];
  }

  const active = state.accounts.find((a) => a.id === state.activeId);
  let liveUnsaved = false;
  if (match) {
    if (match.id !== state.activeId) {
      state.activeId = match.id;
      await setState(state);
    }
  } else if (active && (await liveSessionBelongsTo(active))) {
    // Same account, sessionKey has simply rotated since the last snapshot.
  } else {
    liveUnsaved = true;
    if (state.activeId) {
      state.activeId = null;
      await setState(state);
    }
  }
  return { loggedIn: true, liveUnsaved };
}

async function viewModel(extra = {}) {
  const state = await getState();
  const detected = await detectActive(state);
  await updateBadge(state);
  return {
    state: publicState(state),
    ...detected,
    unlocked: await isUnlocked(state),
    bridge: { ...(await bridgeStatus()), connected: bridgeConnected() },
    adding: Boolean((await chrome.storage.session.get(ADDING_KEY))[ADDING_KEY]),
    handedOver: (await chrome.storage.local.get(HANDED_KEY))[HANDED_KEY] || null,
    update: await availableUpdate(),
    ...extra
  };
}

/* -------------------------------------------------------------- actions --- */

/** Saves the live session as a new profile (or refreshes the one with the same email). */
async function addCurrentAccount(label) {
  if (!(await isLoggedIn())) throw new Error("No claude.ai session in this browser. Log in first.");
  const state = await getState();
  if (!(await isUnlocked(state))) throw new LockedError();

  const identity = await probeIdentity();
  const org = await liveOrgUuid();
  let account = identity.email ? findByIdentity(state, identity.email, org) : null;
  if (account && account.orgUuid && org && account.orgUuid !== org) account = null;

  if (!account) {
    account = {
      id: crypto.randomUUID(),
      label: label || identity.name || identity.email || `Account ${state.accounts.length + 1}`,
      color: COLORS[state.accounts.length % COLORS.length],
      createdAt: Date.now()
    };
    state.accounts.push(account);
  } else if (label) {
    account.label = label;
  }
  account.name = identity.name || account.name || null;
  account.email = identity.email || account.email || null;
  account.org = identity.org || account.org || null;
  await snapshotInto(state, account);

  state.activeId = account.id;
  await setState(state);
  await chrome.storage.session.remove(ADDING_KEY);
  if ((await bridgeStatus()).follow?.startsWith("Paused")) await patchBridgeStatus({ follow: null });
  return viewModel({ note: `Saved "${account.label}".` });
}

/**
 * The switch itself. source: "user" (popup/options), "shortcut", or "cswap"
 * (bridge event). Only user/shortcut switches are mirrored to cswap.
 */
async function switchTo(id, source = "user") {
  const state = await getState();
  const target = state.accounts.find((a) => a.id === id);
  if (!target) throw new Error("That account no longer exists.");

  // Decrypt first: a wrong or missing key must fail before the jar is touched.
  const targetCookies = await readProfileCookies(state, target);

  // sessionKey rotates, so save the account we are leaving, but only if the
  // live session really is that account (a manual login must not overwrite it).
  const current = state.accounts.find((a) => a.id === state.activeId);
  if (current && current.id !== id && (await liveSessionBelongsTo(current, { confirm: true }))) {
    await snapshotInto(state, current);
  }

  lastSwitch = { from: current?.id || null, to: id, at: Date.now() };
  await clearCookies(state.settings.exclude);
  const failed = await writeCookies(targetCookies, state.settings.exclude);
  logCookieNames(`restored "${target.label}"`, targetCookies);

  state.activeId = id;
  // A sign-in claude.ai ended stays dead even though its cookie restores fine.
  target.needsRelogin = Boolean(target.endedAt) || !(await isLoggedIn());
  await setState(state);
  await chrome.storage.session.remove(ADDING_KEY);
  await chrome.storage.session.set({ [CHECK_KEY]: { id, until: Date.now() + 20_000 } });
  await updateBadge(state);
  await reloadClaudeTabs();

  const notes = [`Switched to ${target.label}.`];
  if (failed.length) notes.push(`Could not restore: ${failed.join(", ")}.`);
  if (target.needsRelogin) notes.push("Its session has expired: use Add account to log in again.");

  if (state.settings.restartCic) {
    try {
      notes.push(await restartClaudeInChrome(state));
    } catch (err) {
      notes.push(`Claude in Chrome restart failed: ${err?.message || err}`);
    }
  }

  if (source !== "cswap" && state.settings.reverseSync && target.email && bridgeConnected()) {
    await chrome.storage.session.set({
      [GUARD_KEY]: { email: target.email, until: Date.now() + 30_000 }
    });
    try {
      const res = await requestBridge({ cmd: "switch", email: target.email });
      notes.push(res.ok ? `cswap switched to ${target.email}.` : `cswap: ${res.error || "switch failed"}`);
    } catch (err) {
      notes.push(`cswap: ${err.message}`);
    }
  }
  postBridge({ cmd: "browser", email: target.email || null });

  return viewModel({ note: notes.join(" ") });
}

/** Add account: keep the current one safe, clear the jar, open the login page. */
async function startAddAccount() {
  const state = await getState();
  const current = state.accounts.find((a) => a.id === state.activeId);
  if (current && (await liveSessionBelongsTo(current, { confirm: true }))) {
    if (!(await isUnlocked(state))) throw new LockedError();
    await snapshotInto(state, current);
  }
  await clearCookies(state.settings.exclude);
  state.activeId = null;
  await setState(state);
  // The login page we are about to open is not an expired session.
  await chrome.storage.session.remove(CHECK_KEY);
  await chrome.storage.session.set({ [ADDING_KEY]: { since: Date.now() } });
  await updateBadge(state);
  // Every other claude.ai tab still shows the old, now signed-out account:
  // reload them so none of them looks logged in while it isn't.
  const loginTab = await focusOrOpen("https://claude.ai/login");
  const others = await chrome.tabs.query({ url: ["https://claude.ai/*", "https://*.claude.ai/*"] });
  await Promise.all(
    others.filter((t) => t.id !== loginTab).map((t) => chrome.tabs.reload(t.id).catch(() => {}))
  );
  return viewModel({
    note: "Log in to the new account in the claude.ai tab, then open this popup and save it."
  });
}

async function refreshActive() {
  const state = await getState();
  const current = state.accounts.find((a) => a.id === state.activeId);
  if (!current) throw new Error("No saved account is active.");
  if (!(await isLoggedIn())) throw new Error("Nothing to save: claude.ai is logged out.");
  if (!(await liveSessionBelongsTo(current, { confirm: true }))) {
    throw new Error(`The browser is not on "${current.label}" right now.`);
  }
  await snapshotInto(state, current);
  const identity = await probeIdentity();
  if (identity.email) current.email = identity.email;
  if (identity.name) current.name = identity.name;
  if (identity.org) current.org = identity.org;
  await setState(state);
  return viewModel({ note: `Updated "${current.label}".` });
}

async function cycleNext() {
  const state = await getState();
  if (state.accounts.length < 2) return viewModel();
  const index = state.accounts.findIndex((a) => a.id === state.activeId);
  const next = state.accounts[(index + 1) % state.accounts.length];
  return switchTo(next.id, "shortcut");
}

async function editAccount({ id, label, color, email }) {
  const state = await getState();
  const account = state.accounts.find((a) => a.id === id);
  if (!account) throw new Error("That account no longer exists.");
  if (typeof label === "string" && label.trim()) account.label = label.trim().slice(0, 60);
  if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) account.color = color;
  if (typeof email === "string") account.email = email.trim() || null;
  await setState(state);
  return viewModel();
}

async function reorder(ids) {
  const state = await getState();
  const byId = new Map(state.accounts.map((a) => [a.id, a]));
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  for (const a of state.accounts) if (!ordered.includes(a)) ordered.push(a);
  state.accounts = ordered;
  await setState(state);
  return viewModel();
}

async function removeAccount(id) {
  const state = await getState();
  state.accounts = state.accounts.filter((a) => a.id !== id);
  if (state.activeId === id) state.activeId = null;
  await setState(state);
  return viewModel();
}

async function setSettings(patch) {
  const state = await getState();
  const s = { ...state.settings };
  if (Array.isArray(patch.exclude)) {
    const exclude = patch.exclude.map((n) => String(n).trim()).filter(Boolean).slice(0, 50);
    const excluded = makeExcluder(exclude);
    for (const name of [SESSION_COOKIE, ORG_COOKIE]) {
      if (excluded(name)) throw new Error(`${name} can't be excluded: switching depends on it.`);
    }
    s.exclude = exclude;
  }
  for (const key of ["bridgeEnabled", "followCswap", "restartCic", "reverseSync"]) {
    if (typeof patch[key] === "boolean") s[key] = patch[key];
  }
  if (typeof patch.cicExtensionId === "string") {
    const id = patch.cicExtensionId.trim();
    if (!/^[a-p]{32}$/.test(id)) throw new Error("An extension ID is 32 letters a–p.");
    s.cicExtensionId = id;
  }
  state.settings = s;
  await setState(state);
  if (s.bridgeEnabled) connectBridge();
  else disconnectBridge();
  return viewModel();
}

/* ----------------------------------------------------------------- lock --- */

async function keyFromPassphrase(lock, passphrase) {
  const raw = await deriveKeyBytes(passphrase, fromB64(lock.salt), lock.iterations);
  const key = await importAesKey(raw);
  try {
    if ((await decryptJson(key, lock.verifier)) !== VERIFIER) throw new Error();
  } catch {
    throw new Error("Wrong passphrase.");
  }
  return { raw, key };
}

async function newLock(passphrase) {
  checkPassphrase(passphrase);
  const salt = randomBytes(16);
  const raw = await deriveKeyBytes(passphrase, salt, PBKDF2_ITERATIONS);
  const key = await importAesKey(raw);
  const lock = {
    salt: toB64(salt),
    iterations: PBKDF2_ITERATIONS,
    verifier: await encryptJson(key, VERIFIER)
  };
  return { lock, raw, key };
}

/** Decrypts every profile with the current key, in memory only. */
async function allPlainCookies(state) {
  const out = new Map();
  for (const a of state.accounts) out.set(a.id, await readProfileCookies(state, a));
  return out;
}

async function enableLock(passphrase) {
  const state = await getState();
  if (state.lock) throw new Error("The lock is already on.");
  const plain = await allPlainCookies(state);
  const { lock, raw } = await newLock(passphrase);
  state.lock = lock;
  await saveSessionKey(raw);
  for (const a of state.accounts) await writeProfileCookies(state, a, plain.get(a.id));
  await setState(state);
  return viewModel({ note: "Lock on. Saved sessions are encrypted." });
}

async function changePassphrase(oldPass, newPass) {
  const state = await getState();
  if (!state.lock) throw new Error("The lock is off.");
  const { raw: oldRaw } = await keyFromPassphrase(state.lock, oldPass);
  await saveSessionKey(oldRaw);
  const plain = await allPlainCookies(state);
  const { lock, raw } = await newLock(newPass);
  state.lock = lock;
  await saveSessionKey(raw);
  for (const a of state.accounts) await writeProfileCookies(state, a, plain.get(a.id));
  await setState(state);
  return viewModel({ note: "Passphrase changed." });
}

async function disableLock(passphrase) {
  const state = await getState();
  if (!state.lock) throw new Error("The lock is off.");
  const { raw } = await keyFromPassphrase(state.lock, passphrase);
  await saveSessionKey(raw);
  const plain = await allPlainCookies(state);
  state.lock = null;
  for (const a of state.accounts) await writeProfileCookies(state, a, plain.get(a.id));
  await setState(state);
  await clearSessionKey();
  return viewModel({ note: "Lock off. Sessions are stored unencrypted on this computer." });
}

async function unlock(passphrase) {
  const state = await getState();
  if (!state.lock) return viewModel();
  const { raw } = await keyFromPassphrase(state.lock, passphrase);
  await saveSessionKey(raw);
  queueMicrotask(() => exclusive(() => followCswap()).catch(() => {}));
  return viewModel({ note: "Unlocked until the browser closes." });
}

async function lockNow() {
  await clearSessionKey();
  return viewModel({ note: "Locked." });
}

/* --------------------------------------------------------------- backup --- */

/** Returns the backup file's text. Always encrypted: plaintext export is refused. */
async function exportBackup(passphrase) {
  checkPassphrase(passphrase);
  const state = await getState();
  if (!(await isUnlocked(state))) throw new LockedError();
  const accounts = [];
  for (const a of state.accounts) {
    const { enc, cookies, ...meta } = a;
    accounts.push({ ...meta, cookies: await readProfileCookies(state, a) });
  }
  const salt = randomBytes(16);
  const key = await importAesKey(await deriveKeyBytes(passphrase, salt, PBKDF2_ITERATIONS));
  const box = await encryptJson(key, { accounts, exportedAt: Date.now() });
  return {
    file: JSON.stringify({
      format: BACKUP_FORMAT,
      version: 1,
      kdf: { name: "PBKDF2", hash: "SHA-256", iterations: PBKDF2_ITERATIONS, salt: toB64(salt) },
      cipher: "AES-GCM-256",
      ...box
    }),
    count: accounts.length
  };
}

const str = (v, max = 200) => (typeof v === "string" && v ? v.slice(0, max) : null);

/** Only the profile fields Lockstep itself writes, each with the type it expects. */
function cleanImportedMeta(raw) {
  const meta = {
    id: str(raw.id, 64),
    label: str(raw.label, 60) || str(raw.email) || "Imported account",
    name: str(raw.name),
    email: str(raw.email),
    org: str(raw.org),
    orgUuid: str(raw.orgUuid, 64),
    color: /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : COLORS[0],
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    savedAt: Number.isFinite(raw.savedAt) ? raw.savedAt : null,
    sessionHash: /^[0-9a-f]{64}$/.test(raw.sessionHash) ? raw.sessionHash : null,
    needsRelogin: Boolean(raw.needsRelogin)
  };
  return meta;
}

async function importBackup(text, passphrase) {
  let file;
  try {
    file = JSON.parse(text);
  } catch {
    throw new Error("That file is not a backup from this extension.");
  }
  if (file?.format !== BACKUP_FORMAT || !file.kdf || !file.iv || !file.ct) {
    throw new Error("That file is not a backup from this extension.");
  }
  const { iterations, salt } = file.kdf;
  // deriveKeyBytes refuses too few iterations; too many would hang the browser for hours.
  if (!Number.isInteger(iterations) || iterations > 10_000_000 || typeof salt !== "string") {
    throw new Error("That backup's key settings are damaged.");
  }
  const key = await importAesKey(
    await deriveKeyBytes(String(passphrase ?? ""), fromB64(salt), iterations)
  );
  let payload;
  try {
    payload = await decryptJson(key, file);
  } catch {
    throw new Error("Wrong passphrase, or the file is damaged.");
  }

  const state = await getState();
  if (!(await isUnlocked(state))) throw new LockedError();
  let added = 0;
  let updated = 0;
  const incomingAccounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
  for (const incoming of incomingAccounts) {
    if (!incoming || typeof incoming !== "object") continue;
    const meta = cleanImportedMeta(incoming);
    const { cookies } = incoming;
    let account =
      (meta.email && findByIdentity(state, meta.email, meta.orgUuid)) ||
      state.accounts.find((a) => a.id === meta.id);
    if (account) {
      updated++;
      Object.assign(account, { ...meta, id: account.id });
    } else {
      added++;
      account = { ...meta, id: crypto.randomUUID() };
      state.accounts.push(account);
    }
    await writeProfileCookies(state, account, Array.isArray(cookies) ? cookies : []);
  }
  await setState(state);
  return viewModel({ note: `Imported: ${added} new, ${updated} updated.` });
}

/* --------------------------------------------------------- cswap bridge --- */

const pickAccount = (a) => ({
  number: Number.isInteger(a?.number) ? a.number : null,
  email: typeof a?.email === "string" ? a.email : null,
  orgUuid: typeof a?.orgUuid === "string" ? a.orgUuid : null,
  orgName: typeof a?.orgName === "string" ? a.orgName : null,
  disabled: Boolean(a?.disabled)
});

/** Brings the browser to cswap's active account, if the settings allow it. */
async function followCswap({ force = false } = {}) {
  try {
    return await followCswapOnce(force);
  } finally {
    await updateBadge().catch(() => {});
  }
}

async function followCswapOnce(force) {
  const state = await getState();
  if (!force && !state.settings.followCswap) return null;
  // A status left over from a bridge that has since gone away is not Claude Code's account.
  const { cswap } = bridgeConnected() ? await bridgeStatus() : {};
  if (!cswap?.email) {
    if (force) throw new Error("cswap bridge is not connected, so Claude Code's account is unknown.");
    return null;
  }

  // Mid Add-account the jar holds a login being typed; following now would wipe it.
  const adding = (await chrome.storage.session.get(ADDING_KEY))[ADDING_KEY];
  if (!force && adding && Date.now() - (adding.since || 0) < ADDING_PAUSE_MS) {
    await patchBridgeStatus({ follow: "Paused while you add an account." });
    return null;
  }

  const guard = (await chrome.storage.session.get(GUARD_KEY))[GUARD_KEY];
  if (!force && guard && sameEmail(guard.email, cswap.email) && Date.now() < guard.until) {
    await chrome.storage.session.remove(GUARD_KEY); // the switch we asked for: already here
    return;
  }

  const target = findByIdentity(state, cswap.email, cswap.orgUuid);
  if (!target) {
    const why = `No browser session saved for ${cswap.email}. Use Add account to log in to it.`;
    await patchBridgeStatus({ follow: why });
    if (force) throw new Error(why);
    return null;
  }
  if (target.id === state.activeId && (await liveSessionBelongsTo(target))) {
    await patchBridgeStatus({ follow: null });
    return force ? viewModel({ note: `Already on ${target.label}.` }) : null;
  }
  if (!(await isUnlocked(state))) {
    await patchBridgeStatus({ follow: `Claude Code moved to ${cswap.email}. Unlock to follow.` });
    if (force) throw new LockedError();
    return null;
  }
  const result = await switchTo(target.id, "cswap");
  await patchBridgeStatus({ follow: null, lastFollow: { label: target.label, note: result.note } });
  return viewModel({ note: result.note });
}

async function onBridgeMessage(msg) {
  if (settleRequest(msg)) return;
  switch (msg?.type) {
    case "hello":
      await patchBridgeStatus({
        connected: true,
        error: msg.cswapFound ? null : "The bridge runs, but it cannot find cswap.",
        hostVersion: String(msg.version || "")
      });
      break;
    case "accounts":
      await patchBridgeStatus({
        accounts: Array.isArray(msg.accounts) ? msg.accounts.map(pickAccount) : []
      });
      break;
    case "active": {
      // cswap can move several times in a row; switch the browser to where it
      // settles, not through every account on the way. Numbered on arrival, so
      // an older report never overwrites a newer one.
      const report = ++cswapReports;
      const before = (await bridgeStatus()).cswap;
      if (report !== cswapReports) break;
      const cswap = pickAccount(msg);
      await patchBridgeStatus({ cswap, error: null });
      if (!sameEmail(before?.email, cswap.email)) console.info("[Lockstep] cswap is on account", cswap.number);
      await exclusive(() => (report === cswapReports ? followCswap() : null));
      break;
    }
    case "error":
      await patchBridgeStatus({ error: String(msg.message || "cswap error") });
      break;
    default:
      break;
  }
}

setBridgeHandler(onBridgeMessage);

async function refreshCswapAccounts() {
  if (!bridgeConnected()) return viewModel();
  try {
    const res = await requestBridge({ cmd: "list" }, 20_000);
    if (res.ok) {
      await patchBridgeStatus({ accounts: (res.accounts || []).map(pickAccount) });
    }
  } catch (err) {
    await patchBridgeStatus({ error: err.message });
  }
  return viewModel();
}

/* ----------------------------------------------------- other copies --- */

// Lockstep can be installed from GitHub or the Chrome Web Store, and the two
// have different IDs, so each keeps its own saved accounts. A new copy can take
// them from the other one in a click. Only the IDs in lib/ids.js may ask: no
// other extension can reach a saved sign-in.
const otherCopies = () => LOCKSTEP_IDS.filter((id) => id !== chrome.runtime.id);

/** The other Lockstep copies installed in this browser, with how many accounts each holds. */
async function findOtherCopies() {
  const found = [];
  for (const id of otherCopies()) {
    const info = await chrome.management.get(id).catch(() => null);
    if (!info?.enabled) continue;
    const res = await chrome.runtime.sendMessage(id, { type: "lockstep:count" }).catch(() => null);
    if (res?.ok) found.push({ id, accounts: res.count, version: info.version, installType: info.installType });
  }
  return found;
}

/** Copies every saved account (and the lock, if any) from the other copy into this one. */
async function takeOverFromOtherCopy() {
  const mine = await getState();
  if (mine.accounts.length) {
    throw new Error("This copy already has saved accounts. Export a backup from the other copy and import it here instead.");
  }
  for (const id of otherCopies()) {
    const res = await chrome.runtime.sendMessage(id, { type: "lockstep:handover" }).catch(() => null);
    const incoming = res?.ok ? res.state : null;
    if (!incoming || !Array.isArray(incoming.accounts) || !incoming.accounts.length) continue;
    // The stored state as-is: encrypted profiles stay encrypted under the same passphrase.
    await chrome.storage.local.set({
      [STORAGE_KEY]: {
        ...incoming,
        settings: { ...mine.settings, ...(incoming.settings || {}), bridgeEnabled: true }
      }
    });
    await chrome.storage.local.remove(HANDED_KEY);
    await chrome.runtime.sendMessage(id, { type: "lockstep:handed-over" }).catch(() => null);
    connectBridge();
    const n = incoming.accounts.length;
    const lockNote = incoming.lock ? " Unlock with the same passphrase as before." : "";
    return viewModel({ note: `Copied ${n} account${n === 1 ? "" : "s"} from your other Lockstep copy.${lockNote}` });
  }
  throw new Error("No other Lockstep copy with saved accounts is installed in this browser.");
}

chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  if (!otherCopies().includes(sender.id)) return false; // only Lockstep's own copies
  const reply = (fn) => {
    fn()
      .then((data) => sendResponse({ ok: true, ...data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  };
  switch (msg?.type) {
    case "lockstep:count":
      return reply(async () => ({ count: (await getState()).accounts.length }));
    case "lockstep:handover":
      return reply(() =>
        exclusive(async () => ({ state: (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || null }))
      );
    case "lockstep:handed-over":
      // The other copy runs things now. Stand down so the two don't fight over
      // the cookies or both follow cswap; the popup offers to remove this copy.
      return reply(() =>
        exclusive(async () => {
          const state = await getState();
          state.settings.bridgeEnabled = false;
          await setState(state);
          disconnectBridge();
          await chrome.storage.local.set({ [HANDED_KEY]: { to: sender.id, at: Date.now() } });
          await updateBadge(state);
          return {};
        })
      );
    default:
      return false;
  }
});

/* ------------------------------------------------------------- updates --- */

const newer = (a, b) => {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};

/**
 * A copy loaded from a GitHub checkout never updates itself, so once a day it
 * reads the version in the repository's manifest.json (no cookies, nothing
 * sent). Store copies update through the store and never ask.
 */
async function availableUpdate() {
  const self = await chrome.management.getSelf().catch(() => null);
  if (self?.installType !== "development") return null;
  const current = chrome.runtime.getManifest().version;
  let cached = (await chrome.storage.local.get(UPDATE_KEY))[UPDATE_KEY];
  if (!cached || Date.now() - cached.checkedAt > 86_400_000) {
    cached = { checkedAt: Date.now(), latest: cached?.latest || null };
    try {
      const res = await fetch(UPDATE_MANIFEST_URL, { cache: "no-store", credentials: "omit" });
      if (res.ok) cached.latest = String((await res.json()).version || "") || null;
    } catch {
      /* offline: try again tomorrow */
    }
    await chrome.storage.local.set({ [UPDATE_KEY]: cached });
  }
  return cached.latest && newer(cached.latest, current) ? { latest: cached.latest, current } : null;
}

/* ------------------------------------------------------- browser events --- */

// A switch that lands on /login means that profile's session has expired.
chrome.tabs.onUpdated.addListener(async (_tabId, info, tab) => {
  const url = info.url || (info.status === "complete" ? tab.url : null);
  if (!url || !/^https:\/\/claude\.ai\/(login|logout)/.test(url)) return;
  const check = (await chrome.storage.session.get(CHECK_KEY))[CHECK_KEY];
  if (!check || Date.now() > check.until) return;
  await chrome.storage.session.remove(CHECK_KEY);
  await exclusive(async () => {
    const state = await getState();
    const account = state.accounts.find((a) => a.id === check.id);
    if (!account || (await isLoggedIn())) return;
    account.needsRelogin = true;
    await setState(state);
    await updateBadge(state);
  });
});

/* ----------------------------------------------- keeping saved copies fresh --- */

// claude.ai renews sessionKey while a session is used and stops accepting the old
// value. A saved copy that misses a renewal is dead the next time it is restored,
// so save each renewal as it happens.
const RENEW_SETTLE_MS = 3000;
// A reply to a claude.ai tab still loading as the previous account can land its
// renewed sessionKey after a switch. Within this long, it is put where it belongs.
const LATE_REPLY_MS = 30_000;
let lastSwitch = null; // { from, to, at } of Lockstep's last switch
let renewTimer = null;
let cswapReports = 0;

chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
  if (removed || cookie.name !== SESSION_COOKIE || cookie.partitionKey) return;
  if (cookie.domain.replace(/^\./, "") !== "claude.ai") return;
  clearTimeout(renewTimer);
  renewTimer = setTimeout(() => {
    exclusive(keepLiveSessionSaved).catch((err) =>
      console.warn("[Lockstep] could not save a renewed sign-in:", err?.message || err)
    );
  }, RENEW_SETTLE_MS);
});

/** Saves a renewed sessionKey into the account it belongs to. Exported for tests. */
async function keepLiveSessionSaved() {
  if ((await chrome.storage.session.get(ADDING_KEY))[ADDING_KEY]) return; // Add account saves it
  const state = await getState();
  if (!(await isLoggedIn())) return;
  const hash = await liveSessionHash();
  if (state.accounts.some((a) => a.sessionHash === hash)) return; // already saved
  const active = state.accounts.find((a) => a.id === state.activeId);
  if (!active) return; // a login nobody saved: the popup offers to save it
  if (!(await isUnlocked(state))) {
    console.info("[Lockstep] claude.ai renewed a sign-in while locked; unlock to keep the saved copy current");
    return;
  }
  const { email } = await probeIdentity();
  if (!email) return; // can't tell whose it is: leave every copy as it is

  if (active.email && sameEmail(email, active.email)) {
    await snapshotInto(state, active);
    await setState(state);
    console.info("[Lockstep] saved the renewed sign-in of", active.label);
    return;
  }

  // The previous account's renewal, arriving just after a switch.
  const from =
    lastSwitch && lastSwitch.to === active.id && Date.now() - lastSwitch.at < LATE_REPLY_MS
      ? state.accounts.find((a) => a.id === lastSwitch.from)
      : null;
  if (!from || !from.email || !sameEmail(email, from.email)) return;
  const live = await liveSessionCookie();
  const saved = await readProfileCookies(state, from);
  await writeProfileCookies(state, from, [...saved.filter((c) => c.name !== SESSION_COOKIE), live]);
  from.sessionHash = hash;
  from.savedAt = Date.now();
  from.needsRelogin = false;
  delete from.endedAt;
  // Put the current account's own sessionKey back.
  const own = (await readProfileCookies(state, active)).filter((c) => c.name === SESSION_COOKIE);
  await writeCookies(own, state.settings.exclude);
  await setState(state);
  await reloadClaudeTabs();
  console.info("[Lockstep] kept", from.label, "'s renewed sign-in, which arrived after the switch to", active.label);
}

// The site ended the sign-in: "Log out" on claude.ai (or the session simply
// expired). That kills the saved copy too, so say so now rather than at the next
// switch. Lockstep's own switches remove cookies through the API ("explicit"),
// so they never land here; a renewal ("overwrite") is followed by a fresh cookie.
const SITE_ENDED = new Set(["expired", "expired_overwrite", "overwrite"]);
chrome.cookies.onChanged.addListener(async ({ cookie, removed, cause }) => {
  if (!removed || cookie.name !== SESSION_COOKIE || cookie.partitionKey) return;
  if (cookie.domain.replace(/^\./, "") !== "claude.ai" || !SITE_ENDED.has(cause)) return;
  await new Promise((r) => setTimeout(r, 500)); // let a renewal's new cookie land
  await exclusive(async () => {
    if (await isLoggedIn()) return; // renewed, or someone already logged back in
    const state = await getState();
    const account = state.accounts.find((a) => a.id === state.activeId);
    if (!account || account.needsRelogin) return;
    account.needsRelogin = true;
    account.endedAt = Date.now();
    await setState(state);
    await updateBadge(state);
    console.info("[Lockstep] claude.ai ended the saved sign-in of", account.label);
  }).catch((err) => console.warn("[Lockstep] sign-out check failed:", err?.message || err));
});

// During Add account, save the new login as soon as it appears. claude.ai sets
// lastActiveOrg and friends right after sessionKey, so wait a moment first.
let autoSaveTimer = null;
chrome.cookies.onChanged.addListener(async ({ cookie, removed }) => {
  if (removed || cookie.name !== "sessionKey" || !cookie.domain.endsWith("claude.ai")) return;
  if (cookie.partitionKey) return; // Claude in Chrome's own partitioned jar
  if (!(await chrome.storage.session.get(ADDING_KEY))[ADDING_KEY]) return;
  await updateBadge();
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    exclusive(async () => {
      if (!(await chrome.storage.session.get(ADDING_KEY))[ADDING_KEY]) return;
      const state = await getState();
      if (!(await isUnlocked(state)) || !(await isLoggedIn())) return; // popup offers it instead
      const v = await addCurrentAccount("");
      console.info("[Lockstep] auto-saved the new login:", v.note);
    }).catch((err) => console.warn("[Lockstep] auto-save failed:", err?.message || err));
  }, 3000);
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "next-account") {
    exclusive(() => cycleNext()).catch((err) => console.warn("[Lockstep] cycle failed:", err.message));
  }
});

/* ---------------------------------------------------------------- router --- */

const HANDLERS = {
  getState: () => viewModel(),
  addCurrent: ({ label }) => exclusive(() => addCurrentAccount(label)),
  switchTo: ({ id }) => exclusive(() => switchTo(id, "user")),
  addAccount: () => exclusive(() => startAddAccount()),
  refreshActive: () => exclusive(() => refreshActive()),
  edit: (msg) => exclusive(() => editAccount(msg)),
  reorder: ({ ids }) => exclusive(() => reorder(Array.isArray(ids) ? ids : [])),
  remove: ({ id }) => exclusive(() => removeAccount(id)),
  setSettings: ({ settings }) => exclusive(() => setSettings(settings || {})),
  unlock: ({ passphrase }) => exclusive(() => unlock(passphrase)),
  lockNow: () => exclusive(() => lockNow()),
  enableLock: ({ passphrase }) => exclusive(() => enableLock(passphrase)),
  changePassphrase: ({ oldPassphrase, passphrase }) =>
    exclusive(() => changePassphrase(oldPassphrase, passphrase)),
  disableLock: ({ passphrase }) => exclusive(() => disableLock(passphrase)),
  exportBackup: ({ passphrase }) => exclusive(() => exportBackup(passphrase)),
  importBackup: ({ text, passphrase }) => exclusive(() => importBackup(text, passphrase)),
  refreshCswap: () => refreshCswapAccounts(),
  otherCopies: () => findOtherCopies().then((copies) => ({ copies })),
  takeOver: () => exclusive(() => takeOverFromOtherCopy()),
  removeSelf: () => chrome.management.uninstallSelf({ showConfirmDialog: true }).then(() => null),
  followNow: () => exclusive(() => followCswap({ force: true })),
  restartCic: () => getState().then(restartClaudeInChrome).then((note) => viewModel({ note })),
  openClaude: () => focusOrOpen("https://claude.ai/new").then(() => null),
  defaults: () => Promise.resolve({ settings: DEFAULT_SETTINGS })
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Our own pages only (popup/options); there are no content scripts.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
    return false;
  }
  const handler = HANDLERS[msg?.type];
  if (!handler) {
    sendResponse({ ok: false, error: `Unknown action: ${msg?.type}` });
    return false;
  }
  handler(msg)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({ ok: false, error: err?.message || String(err), locked: Boolean(err?.locked) })
    );
  return true;
});

/* --------------------------------------------------------------- startup --- */

getState().then((state) => {
  if (state.settings.bridgeEnabled) connectBridge();
  updateBadge(state).catch(() => {});
});
