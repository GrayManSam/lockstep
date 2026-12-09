/**
 * Lockstep: service worker.
 *
 * Based on Smeagolworms4/claude-switch-account (MIT, see LICENSE). claude.ai,
 * chatgpt.com and grok.com keep you signed in with cookies. A profile is a
 * snapshot of one service's cookies; switching clears that service's jar,
 * restores the target profile, and reloads that service's tabs. Nothing is sent
 * anywhere: the only requests the extension makes are to the service's own site
 * (to label a profile with its name and email) and to the local bridge over
 * native messaging. Every action takes a service id (lib/services.js); Claude is
 * the default, so 0.2 callers keep working.
 */

import {
  clearCookies,
  isLoggedIn,
  liveSessionCookies,
  liveSessionHash,
  liveWorkspace,
  logCookieNames,
  makeExcluder,
  quietGooglePrompt,
  readCookies,
  sessionHashOf,
  workspaceOf,
  writeCookies
} from "./lib/cookies.js";
import {
  isSessionCookie,
  OPTIONAL_SERVICE_IDS,
  service,
  SERVICE_IDS,
  SERVICES,
  serviceForUrl
} from "./lib/services.js";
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
  everyAccount,
  excludeFor,
  getState,
  scopeFor,
  isUnlocked,
  LockedError,
  publicState,
  readProfileCookies,
  saveSessionKey,
  serviceSettings,
  setState,
  slot,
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

const CHECK_KEY = "cas_check"; // { id, service, until }: watch for a /login redirect after a switch
const GUARD_KEY = "cas_guard"; // { email, until, service }: a CLI switch we asked for ourselves
const ADDING_KEY = "cas_adding"; // { since, service } while the Add-account flow waits for a login
const ADDING_PAUSE_MS = 15 * 60_000; // an abandoned add stops pausing the follow after this
const HANDED_KEY = "lockstep_handed_over"; // { to, at }: accounts were moved to the other copy
const UPDATE_KEY = "lockstep_update"; // { checkedAt, latest }: GitHub copies only
// Both strings predate the Lockstep name; changing them would break existing locks and backups.
const VERIFIER = "claude-account-switcher";
const BACKUP_FORMAT = "claude-account-switcher-backup";
// A backup holding ChatGPT or Grok accounts: 0.2 checks the format name and refuses
// it, where it would otherwise file those accounts under Claude.
const BACKUP_FORMAT_SERVICES = "lockstep-backup";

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

/** claude.ai's bootstrap with "account": null: nobody is signed in. */
function accountIsNull(text) {
  try {
    const body = JSON.parse(text);
    return Boolean(body) && typeof body === "object" && "account" in body && body.account === null;
  } catch {
    return false;
  }
}

/** Asks claude.ai who the current cookies belong to (upstream's probe). */
async function probeClaude() {
  // /api/auth/current_account (upstream's first choice) returned 404 on 2026-12-07.
  const endpoints = [
    "https://claude.ai/api/bootstrap",
    "https://claude.ai/api/organizations"
  ];
  // signedOut: claude.ai answered and said nobody is signed in ("account": null),
  // so the sessionKey in the jar is dead. A Cloudflare challenge (403 HTML) or a
  // network error is not that answer, and leaves it false.
  const found = { email: null, name: null, org: null, signedOut: false };
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) continue;
      const text = await res.text();
      if (url.endsWith("/api/bootstrap") && accountIsNull(text)) {
        found.signedOut = true;
        break;
      }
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

/**
 * chatgpt.com's session endpoint also returns an access token: read the two
 * fields we show and let the rest go out of scope unstored.
 */
async function probeChatgpt() {
  const found = { email: null, name: null, org: null, workspace: null, signedOut: false };
  try {
    const res = await fetch("https://chatgpt.com/api/auth/session", { credentials: "include" });
    if (res.ok) {
      const body = JSON.parse(await res.text()) || {};
      // NextAuth answers a bare {} when no one is signed in.
      if (body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 0) {
        found.signedOut = true;
        return found;
      }
      const user = body.user || {};
      found.email = str(user.email);
      found.name = str(user.name);
      // The workspace this session is on (a team's, or the user's personal one):
      // the same id Codex keeps as tokens.account_id and the _account cookie holds.
      // A personal account is "personal", as its _account cookie and Codex's bridge say.
      const ws = body.account?.structure === "personal" ? "personal" : body.account?.id;
      found.workspace = typeof ws === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(ws) ? ws : null;
    }
  } catch {
    /* signed out, or the endpoint moved: the user can name the account */
  }
  if (!found.name && found.email) found.name = found.email.split("@")[0];
  return found;
}

/** grok.com: the signed-in user's own record. */
async function probeGrok() {
  const found = { email: null, name: null, org: null, signedOut: false };
  let sentToSignIn = false;
  for (const url of GROK_IDENTITY_URLS) {
    try {
      const res = await fetch(url, { credentials: "include" });
      // accounts.x.ai sends a signed-out request to its sign-in page.
      if (res.redirected && SERVICES.grok.signedOutPage.test(res.url || "")) sentToSignIn = true;
      if (!res.ok) continue;
      const text = await res.text();
      found.email ||= text.match(/"email"\s*:\s*"([^"@\s]+@[^"\s]+)"/)?.[1] || null;
      found.name ||=
        text.match(/"givenName"\s*:\s*"([^"]+)"/)?.[1] ||
        text.match(/"given_name"\s*:\s*"([^"]+)"/)?.[1] ||
        text.match(/"first_name"\s*:\s*"([^"]+)"/)?.[1] ||
        null;
      if (found.email) break;
    } catch {
      /* try the next one */
    }
  }
  // Only when no endpoint named a user: grok.com's own one can be down (503).
  found.signedOut = !found.email && sentToSignIn;
  if (!found.name && found.email) found.name = found.email.split("@")[0];
  return found;
}
const GROK_IDENTITY_URLS = ["https://grok.com/rest/auth/get-user", "https://accounts.x.ai/api/user"];

const PROBES = { claude: probeClaude, chatgpt: probeChatgpt, grok: probeGrok };
const probeIdentity = (id) => PROBES[id]();

/* ------------------------------------------------------------ event log --- */

// What happened to sign-ins, kept so "why was I signed out?" has an answer:
// switches (and who asked), sites ending a sign-in (and Chrome's cause), Add
// account, restored logins the site rejected. Labels and causes only: never a
// cookie value. The newest EVENT_MAX are kept, in this browser only.
const EVENTS_KEY = "lockstep_events";
const EVENT_MAX = 300;
let eventChain = Promise.resolve();
function logEvent(kind, fields = {}) {
  const entry = { t: Date.now(), kind, ...fields };
  eventChain = eventChain
    .then(async () => {
      const list = (await chrome.storage.local.get(EVENTS_KEY))[EVENTS_KEY] || [];
      list.push(entry);
      await chrome.storage.local.set({ [EVENTS_KEY]: list.slice(-EVENT_MAX) });
    })
    .catch(() => {});
  return eventChain;
}

/* -------------------------------------------------------------- helpers --- */

const sameEmail = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();
/** Same email, and the same workspace when both name one. */
const sameLogin = (a, b) =>
  sameEmail(a?.email, b?.email) && !(a?.orgUuid && b?.orgUuid && a.orgUuid !== b.orgUuid);
const str = (v, max = 200) => (typeof v === "string" && v ? v.slice(0, max) : null);

/** Claude always; ChatGPT and Grok once their tab is turned on. */
const usable = (state, id) => id === "claude" || serviceSettings(state.settings, id).enabled;

/** The service whose site the user is looking at, else Claude. */
async function tabService(state) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const id = tab?.url ? serviceForUrl(tab.url) : null;
  return id && usable(state, id) ? id : "claude";
}

/** Where the add flow is, if one is running: { since, service }. */
async function addingNow() {
  const adding = (await chrome.storage.session.get(ADDING_KEY))[ADDING_KEY];
  return adding ? { ...adding, service: adding.service || "claude" } : null;
}

// ChatGPT: one sign-in reaches every workspace of that email, and each workspace
// is its own account (its own plan and Codex seat). Lockstep keeps one saved
// account per email + workspace and shares a renewed login between them.
const PER_WORKSPACE = new Set(["chatgpt"]);

/** The live workspace: what the site says, else its workspace cookie. */
async function liveWorkspaceOf(id, identity = null) {
  if (PER_WORKSPACE.has(id)) {
    const ws = (identity || (await probeIdentity(id))).workspace;
    if (ws) return ws;
  }
  return liveWorkspace(service(id));
}

// slot() takes a service id; this takes the slot itself.
/**
 * The saved account for an email (and org or workspace). With strict, a workspace
 * that every saved account of that email rules out means no saved account: Codex
 * on hello@'s Personal workspace isn't the browser's hello@ County login.
 */
function findByIdentity(box, email, orgUuid, { strict = false } = {}) {
  const byEmail = box.accounts.filter((a) => sameEmail(a.email, email));
  const exact = orgUuid ? byEmail.find((a) => a.orgUuid === orgUuid) : null;
  if (exact) return exact;
  if (strict && orgUuid) return byEmail.find((a) => !a.orgUuid) || null;
  return byEmail[0] || null;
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


/**
 * Does the live browser session belong to this profile? sessionKey rotates, so
 * a hash mismatch alone proves nothing; a different organization does.
 *
 * confirm: about to overwrite the profile with the live cookies. Two people in
 * one Team share an organization, and an old profile may have none recorded,
 * so then ask claude.ai whose session this is before trusting it.
 */
async function liveSessionBelongsTo(id, account, { confirm = false } = {}) {
  const svc = service(id);
  if (!account || !(await isLoggedIn(svc))) return false;
  if (account.sessionHash && account.sessionHash === (await liveSessionHash(svc))) return true;
  if (!svc.workspaceCookie) {
    // Grok has no workspace cookie to rule anyone out, so a session that isn't
    // the one saved counts as this account only when the site names the same email.
    const { email } = await probeIdentity(id);
    return Boolean(email && account.email && sameEmail(email, account.email));
  }
  // The site's own answer decides first: changing organization or workspace on
  // the site changes its cookie, and must not stop a renewed session being saved.
  if (confirm && account.email) {
    const identity = await probeIdentity(id);
    if (identity.email) {
      if (!sameEmail(identity.email, account.email)) return false;
      // Same person, but another workspace is another account here.
      if (PER_WORKSPACE.has(id) && account.orgUuid && identity.workspace) return account.orgUuid === identity.workspace;
      return true;
    }
  }
  const org = await liveWorkspace(svc);
  if (account.orgUuid && org && account.orgUuid !== org) return false;
  return true;
}

/**
 * Per-workspace services: the other workspaces of this email use the same login.
 * Give them its login cookies (each keeps its own workspace cookie), so a renewal
 * doesn't leave them holding a login the site has retired.
 */
async function shareLoginWithSiblings(state, id, account) {
  if (!PER_WORKSPACE.has(id) || !account?.email || account.needsRelogin) return; // never share a dead login
  const svc = service(id);
  const siblings = slot(state, id).accounts.filter((a) => a.id !== account.id && sameEmail(a.email, account.email));
  if (!siblings.length) return;
  const live = await liveSessionCookies(svc);
  if (!live.length) return;
  const hash = await liveSessionHash(svc);
  for (const sibling of siblings) {
    if (sibling.sessionHash === hash) continue;
    const saved = await readProfileCookies(state, sibling).catch(() => null);
    if (!saved) continue; // its copy can't be read: leave it
    await writeProfileCookies(state, sibling, [...saved.filter((c) => !isSessionCookie(svc, c)), ...live]);
    sibling.sessionHash = hash;
    sibling.savedAt = Date.now();
    sibling.needsRelogin = false;
    delete sibling.endedAt;
  }
}

/** The account's workspace cookie, when its saved cookies lack one (an older save). */
function withWorkspaceCookie(id, account, cookies) {
  const svc = service(id);
  if (!PER_WORKSPACE.has(id) || !svc.workspaceCookie || !account.orgUuid) return cookies;
  if (cookies.some((c) => c.name === svc.workspaceCookie)) return cookies;
  return [...cookies, {
    name: svc.workspaceCookie, value: account.orgUuid, domain: svc.sessionDomain, hostOnly: true,
    path: "/", secure: true, httpOnly: false, sameSite: "lax", session: false,
    expirationDate: Math.floor(Date.now() / 1000) + 365 * 86400
  }];
}

async function snapshotInto(state, id, account) {
  const svc = service(id);
  const cookies = await readCookies(svc, excludeFor(state, id), scopeFor(state, id));
  logCookieNames(`captured ${svc.label} "${account.label}"`, cookies);
  const hash = await sessionHashOf(svc, cookies);
  // The login the site already ended, read back out of the jar (it was restored
  // there by a switch): saving it again must not mark it good. Before this check,
  // switching away from a dead account cleared its flag, and the next cswap move
  // landed on it and signed the browser out "again".
  if (account.needsRelogin && hash && hash === account.sessionHash) {
    logEvent("dead-login-kept", { service: id, account: account.label });
    return false;
  }
  await writeProfileCookies(state, account, cookies);
  account.sessionHash = hash;
  account.orgUuid = workspaceOf(svc, cookies) || account.orgUuid || null;
  account.savedAt = Date.now();
  account.needsRelogin = false;
  delete account.endedAt;
  return true;
}

async function reloadTabs(id) {
  const tabs = await chrome.tabs.query({ url: service(id).tabUrls });
  await Promise.all(tabs.map((tab) => chrome.tabs.reload(tab.id).catch(() => {})));
  return tabs.length;
}

async function focusOrOpen(id, url) {
  // Prefer the service's tab the user is looking at.
  const tabs = await chrome.tabs.query({ url: service(id).tabUrls });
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

/** The account the CLI side is on for a service: cswap for Claude, First Chair's default sign-in otherwise. */
async function cliActive(id, bridge) {
  if (!bridgeConnected()) return null;
  const status = bridge || (await bridgeStatus());
  if (id === "claude") return status.cswap?.email ? status.cswap : null;
  const active = status.cli?.[id]?.active;
  return active?.email ? active : null;
}

const followsCli = (state, id) =>
  id === "claude" ? state.settings.followCswap : serviceSettings(state.settings, id).follow;

/** How the badge names the CLI's account: "acct 5" for cswap, the email otherwise. */
const cliAccountName = (id, cli) => (id === "claude" ? `acct ${cli.number ?? "?"}` : cli.email);

async function updateBadge(stateArg, idArg) {
  const state = stateArg || (await getState());
  const id = idArg && usable(state, idArg) ? idArg : await tabService(state);
  const svc = service(id);
  const box = slot(state, id);
  const active = box.accounts.find((a) => a.id === box.activeId);
  const locked = !(await isUnlocked(state));
  const adding = await addingNow();

  // Is the browser behind the CLI? Only meaningful while following is on.
  const cli = await cliActive(id);
  const loggedIn = await isLoggedIn(svc);
  const behind =
    followsCli(state, id) && cli?.email &&
    !(loggedIn && (id === "claude" ? sameEmail(active?.email, cli.email) : sameLogin(active, cli)))
      ? cli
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
  if (adding && adding.service === id && loggedIn) {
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
    id === "claude" ? "Lockstep" : `Lockstep · ${svc.label}`,
    active ? `Browser: ${active.label}${active.email ? ` (${active.email})` : ""}` : "No saved account active",
    behind ? `${svc.cliName}: ${cliAccountName(id, behind)}${id === "claude" ? ` (${behind.email})` : ""}` : null,
    behind && locked ? `Locked: unlock to follow ${svc.cliName}` : null,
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
 * Works out which profile the browser is really on for a service, even after a
 * manual login, and records it. Returns { loggedIn, liveUnsaved }.
 */
async function detectActive(state, id = "claude") {
  const svc = service(id);
  const box = slot(state, id);
  if (!(await isLoggedIn(svc))) return { loggedIn: false, liveUnsaved: false };

  const hash = await liveSessionHash(svc);
  const org = await liveWorkspace(svc);
  // Siblings share one login, so the hash alone can't tell them apart: the workspace does.
  const byHash = box.accounts.filter((a) => a.sessionHash && a.sessionHash === hash);
  let match = byHash.length > 1 && org ? byHash.find((a) => a.orgUuid === org) || byHash[0] : byHash[0];
  if (!match && org) {
    const byOrg = box.accounts.filter((a) => a.orgUuid === org);
    if (byOrg.length === 1) match = byOrg[0];
  }

  const active = box.accounts.find((a) => a.id === box.activeId);
  let liveUnsaved = false;
  if (match) {
    if (match.id !== box.activeId) await recordActive(state, id, match.id);
  } else if (active && (await liveSessionBelongsTo(id, active))) {
    // Same account, the session cookie has simply rotated since the last snapshot.
  } else {
    liveUnsaved = true;
    if (box.activeId) await recordActive(state, id, null);
  }
  return { loggedIn: true, liveUnsaved };
}

/**
 * Stores which account is active, and nothing else. detectActive runs outside
 * the action queue (every popup open), so writing back the whole state it read
 * could undo a switch or a save that finished in the meantime.
 */
async function recordActive(state, id, accountId) {
  slot(state, id).activeId = accountId;
  const fresh = await getState();
  slot(fresh, id).activeId = accountId;
  await setState(fresh);
}

async function viewModel(extra = {}) {
  const state = await getState();
  const live = {};
  for (const id of SERVICE_IDS) {
    if (!usable(state, id)) continue;
    // A service whose site permission was taken away reads as signed out.
    live[id] = await detectActive(state, id).catch(() => ({ loggedIn: false, liveUnsaved: false }));
  }
  const tab = await tabService(state);
  await updateBadge(state, tab);
  const adding = await addingNow();
  return {
    state: publicState(state),
    ...live.claude, // 0.2's shape: loggedIn and liveUnsaved are Claude's
    live,
    tabService: tab,
    unlocked: await isUnlocked(state),
    bridge: { ...(await bridgeStatus()), connected: bridgeConnected() },
    adding: Boolean(adding && adding.service === "claude"),
    addingService: adding?.service || null,
    handedOver: (await chrome.storage.local.get(HANDED_KEY))[HANDED_KEY] || null,
    update: await availableUpdate(),
    ...extra
  };
}

/* -------------------------------------------------------------- actions --- */

function requireUsable(state, id) {
  service(id);
  if (!usable(state, id)) throw new Error(`Turn on the ${SERVICES[id].label} tab first.`);
}

/** Saves the live session as a new profile (or refreshes the one with the same email). */
async function addCurrentAccount(id, label) {
  const svc = service(id);
  const state = await getState();
  requireUsable(state, id);
  if (!(await isLoggedIn(svc))) throw new Error(`No ${svc.site} session in this browser. Log in first.`);
  if (!(await isUnlocked(state))) throw new LockedError();
  const box = slot(state, id);

  const identity = await probeIdentity(id);
  if (identity.signedOut) throw new Error(`${svc.site} says this browser is signed out. Log in first.`);
  const org = await liveWorkspaceOf(id, identity);
  let account = identity.email ? findByIdentity(box, identity.email, org) : null;
  if (account && account.orgUuid && org && account.orgUuid !== org) account = null;
  // Per-workspace services: an account saved before its workspace was known could
  // be either workspace of this email. Keep it and add this one beside it, rather
  // than overwrite a login that may belong to the other workspace.
  if (account && PER_WORKSPACE.has(id) && org && account.orgUuid !== org) account = null;
  // No email to match on (Grok may not say): the live session may still be a saved one.
  if (!account && !identity.email) {
    const hash = await liveSessionHash(svc);
    account = box.accounts.find((a) => a.sessionHash && a.sessionHash === hash) || null;
  }

  if (!account) {
    account = {
      id: crypto.randomUUID(),
      label: label || identity.name || identity.email || `${svc.label} ${box.accounts.length + 1}`,
      color: COLORS[box.accounts.length % COLORS.length],
      createdAt: Date.now()
    };
    box.accounts.push(account);
  } else if (label) {
    account.label = label;
  }
  account.name = identity.name || account.name || null;
  account.email = identity.email || account.email || null;
  account.org = identity.org || account.org || null;
  await snapshotInto(state, id, account);
  logEvent("saved", { service: id, account: account.label, during: (await addingNow())?.service === id ? "add account" : "save" });
  if (org) account.orgUuid = org;
  await shareLoginWithSiblings(state, id, account);

  box.activeId = account.id;
  await setState(state);
  const adding = await addingNow();
  if (adding?.service === id) await chrome.storage.session.remove(ADDING_KEY);
  if (id === "claude" && (await bridgeStatus()).follow?.startsWith("Paused")) {
    await patchBridgeStatus({ follow: null });
  }
  return viewModel({ note: `Saved "${account.label}".` });
}

/**
 * The switch itself. source: "user" (popup/options), "shortcut", or "cli"
 * (bridge event). Only user/shortcut Claude switches are mirrored to cswap.
 */
async function switchTo(id, accountId, source = "user") {
  const svc = service(id);
  const state = await getState();
  requireUsable(state, id);
  const box = slot(state, id);
  const target = box.accounts.find((a) => a.id === accountId);
  if (!target) throw new Error("That account no longer exists.");

  // Decrypt first: a wrong or missing key must fail before the jar is touched.
  const targetCookies = await readProfileCookies(state, target);

  // Session cookies rotate, so save the account we are leaving, but only if the
  // live session really is that account (a manual login must not overwrite it).
  const current = box.accounts.find((a) => a.id === box.activeId);
  if (current && current.id !== accountId && (await liveSessionBelongsTo(id, current, { confirm: true }))) {
    await snapshotInto(state, id, current);
  }

  const exclude = excludeFor(state, id);
  lastSwitch[id] = { from: current?.id || null, to: accountId, at: Date.now() };
  await clearCookies(svc, exclude, scopeFor(state, id));
  const failed = await writeCookies(withWorkspaceCookie(id, target, targetCookies), exclude, svc, scopeFor(state, id));
  logCookieNames(`restored ${svc.label} "${target.label}"`, targetCookies);
  await quietGooglePrompt(svc); // an expired account lands on the login page

  box.activeId = accountId;
  // A sign-in the site ended stays dead even though its cookie restores fine.
  target.needsRelogin = Boolean(target.endedAt) || !(await isLoggedIn(svc));
  let rejected = false;
  if (!target.needsRelogin) {
    // Ask the site now rather than wait for a tab to be sent to /login: a
    // session revoked while it sat saved looks like any other cookie.
    const identity = await probeIdentity(id);
    if (identity.signedOut) {
      rejected = true;
      target.needsRelogin = true;
      target.endedAt = Date.now();
    } else if (identity.email && target.email && !sameEmail(identity.email, target.email)) {
      logEvent("restored-other-person", { service: id, account: target.label });
    }
  }
  logEvent("switch", {
    service: id, source, from: current?.label || null, to: target.label,
    result: rejected ? "site rejected the saved login" : target.needsRelogin ? "needs sign-in" : "ok"
  });
  await setState(state);
  if ((await addingNow())?.service === id) await chrome.storage.session.remove(ADDING_KEY);
  await chrome.storage.session.set({ [CHECK_KEY]: { id: accountId, service: id, until: Date.now() + 20_000 } });
  await updateBadge(state, id);
  await reloadTabs(id);

  const notes = [`Switched to ${target.label}.`];
  if (failed.length) notes.push(`Could not restore: ${failed.join(", ")}.`);
  if (target.needsRelogin) notes.push("Its session has expired: use Add account to log in again.");

  if (id === "claude" && state.settings.restartCic) {
    try {
      notes.push(await restartClaudeInChrome(state));
    } catch (err) {
      notes.push(`Claude in Chrome restart failed: ${err?.message || err}`);
    }
  }

  if (id === "claude" && source !== "cli" && state.settings.reverseSync && target.email && bridgeConnected()) {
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
  if (id !== "claude" && source !== "cli" && serviceSettings(state.settings, id).reverseSync && target.email && bridgeConnected()) {
    await chrome.storage.session.set({
      [GUARD_KEY]: { email: target.email, orgUuid: target.orgUuid || null, until: Date.now() + 30_000, service: id }
    });
    try {
      const res = await requestBridge(
        { cmd: "use", service: id, email: target.email, workspace: target.orgUuid || undefined },
        90_000
      );
      if (!res.ok) notes.push(`First Chair: ${res.error || "switch failed"}`);
      else if (!res.already) notes.push(`${svc.cliName} switched to ${target.email} (First Chair ${res.profile}).${staleNote(svc, res.stale)}`);
    } catch (err) {
      notes.push(`First Chair: ${err.message}`);
    }
  }
  if (id === "claude") postBridge({ cmd: "browser", email: target.email || null });

  return viewModel({ note: notes.join(" ") });
}

/** Add account: keep the current one safe, clear the jar, open the login page. */
async function startAddAccount(id) {
  const svc = service(id);
  const state = await getState();
  requireUsable(state, id);
  const box = slot(state, id);
  const current = box.accounts.find((a) => a.id === box.activeId);
  if (current && (await liveSessionBelongsTo(id, current, { confirm: true }))) {
    if (!(await isUnlocked(state))) throw new LockedError();
    await snapshotInto(state, id, current);
  }
  await clearCookies(svc, excludeFor(state, id), scopeFor(state, id));
  // Without this, Google's One Tap signs the browser's Google account in before
  // the user can choose which account to add.
  await quietGooglePrompt(svc);
  box.activeId = null;
  await setState(state);
  // The login page we are about to open is not an expired session.
  await chrome.storage.session.remove(CHECK_KEY);
  await chrome.storage.session.set({ [ADDING_KEY]: { since: Date.now(), service: id } });
  logEvent("add-account", { service: id, from: current?.label || null });
  await updateBadge(state, id);
  // Every other tab of the site still shows the old, now signed-out account:
  // reload them so none of them looks logged in while it isn't.
  const loginTab = await focusOrOpen(id, svc.login);
  const others = await chrome.tabs.query({ url: svc.tabUrls });
  await Promise.all(
    others.filter((t) => t.id !== loginTab).map((t) => chrome.tabs.reload(t.id).catch(() => {}))
  );
  return viewModel({
    note: `Log in to the new account in the ${svc.site} tab, then open this popup and save it.`
  });
}

async function refreshActive(id) {
  const svc = service(id);
  const state = await getState();
  requireUsable(state, id);
  const box = slot(state, id);
  const current = box.accounts.find((a) => a.id === box.activeId);
  if (!current) throw new Error("No saved account is active.");
  if (!(await isLoggedIn(svc))) throw new Error(`Nothing to save: ${svc.site} is logged out.`);
  if (!(await liveSessionBelongsTo(id, current, { confirm: true }))) {
    throw new Error(`The browser is not on "${current.label}" right now.`);
  }
  if (!(await snapshotInto(state, id, current))) {
    throw new Error(`${svc.site} ended this sign-in: use Add account to log in to "${current.label}" again.`);
  }
  const identity = await probeIdentity(id);
  if (identity.email) current.email = identity.email;
  if (identity.name) current.name = identity.name;
  if (identity.org) current.org = identity.org;
  await setState(state);
  return viewModel({ note: `Updated "${current.label}".` });
}

async function cycleNext(id) {
  const state = await getState();
  const box = slot(state, id);
  if (box.accounts.length < 2) return viewModel();
  const index = box.accounts.findIndex((a) => a.id === box.activeId);
  const next = box.accounts[(index + 1) % box.accounts.length];
  return switchTo(id, next.id, "shortcut");
}

async function editAccount(id, { id: accountId, label, color, email }) {
  const state = await getState();
  const account = slot(state, id).accounts.find((a) => a.id === accountId);
  if (!account) throw new Error("That account no longer exists.");
  if (typeof label === "string" && label.trim()) account.label = label.trim().slice(0, 60);
  if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) account.color = color;
  if (typeof email === "string") account.email = email.trim() || null;
  await setState(state);
  return viewModel();
}

async function reorder(id, ids) {
  const state = await getState();
  const box = slot(state, id);
  const byId = new Map(box.accounts.map((a) => [a.id, a]));
  const ordered = ids.map((x) => byId.get(x)).filter(Boolean);
  for (const a of box.accounts) if (!ordered.includes(a)) ordered.push(a);
  box.accounts = ordered;
  await setState(state);
  return viewModel();
}

async function removeAccount(id, accountId) {
  const state = await getState();
  const box = slot(state, id);
  box.accounts = box.accounts.filter((a) => a.id !== accountId);
  if (box.activeId === accountId) box.activeId = null;
  await setState(state);
  return viewModel();
}

/** Cookies switching depends on: the login cookie(s) and the workspace cookie. */
function checkExclusions(id, exclude) {
  const svc = service(id);
  const excluded = makeExcluder(exclude);
  for (const name of [...svc.sessionExample, svc.workspaceCookie].filter(Boolean)) {
    if (excluded(name)) throw new Error(`${name} can't be excluded: switching depends on it.`);
  }
}

const cleanExclude = (list) => list.map((n) => String(n).trim()).filter(Boolean).slice(0, 50);

async function setSettings(patch) {
  const state = await getState();
  const s = { ...state.settings };
  if (Array.isArray(patch.exclude)) {
    const exclude = cleanExclude(patch.exclude);
    checkExclusions("claude", exclude);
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
  if (patch.services && typeof patch.services === "object") {
    s.services = { ...s.services };
    for (const id of OPTIONAL_SERVICE_IDS) {
      const p = patch.services[id];
      if (!p || typeof p !== "object") continue;
      const next = serviceSettings(s, id);
      if (typeof p.enabled === "boolean") {
        // The popup asks Chrome for the site first; refuse to turn on a tab we can't read.
        if (p.enabled && !(await hasSiteAccess(id))) {
          throw new Error(`Chrome has not given Lockstep access to ${SERVICES[id].site}.`);
        }
        next.enabled = p.enabled;
      }
      if (typeof p.follow === "boolean") next.follow = p.follow;
      if (typeof p.reverseSync === "boolean") next.reverseSync = p.reverseSync;
      if (typeof p.wholeSite === "boolean") next.wholeSite = p.wholeSite;
      if (Array.isArray(p.exclude)) {
        next.exclude = cleanExclude(p.exclude);
        checkExclusions(id, next.exclude);
      }
      s.services[id] = next;
    }
  }
  state.settings = s;
  await setState(state);
  if (s.bridgeEnabled) connectBridge();
  else disconnectBridge();
  return viewModel();
}

async function hasSiteAccess(id) {
  const svc = service(id);
  if (!svc.optional) return true;
  return Boolean(await chrome.permissions?.contains({ origins: svc.origins }).catch(() => false));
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

/** Decrypts every profile of every service with the current key, in memory only. */
async function allPlainCookies(state) {
  const out = new Map();
  for (const { account } of everyAccount(state)) out.set(account, await readProfileCookies(state, account));
  return out;
}

async function rewriteAll(state, plain) {
  for (const { account } of everyAccount(state)) await writeProfileCookies(state, account, plain.get(account));
}

async function enableLock(passphrase) {
  const state = await getState();
  if (state.lock) throw new Error("The lock is already on.");
  const plain = await allPlainCookies(state);
  const { lock, raw } = await newLock(passphrase);
  state.lock = lock;
  await saveSessionKey(raw);
  await rewriteAll(state, plain);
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
  await rewriteAll(state, plain);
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
  await rewriteAll(state, plain);
  await setState(state);
  await clearSessionKey();
  return viewModel({ note: "Lock off. Sessions are stored unencrypted on this computer." });
}

async function unlock(passphrase) {
  const state = await getState();
  if (!state.lock) return viewModel();
  const { raw } = await keyFromPassphrase(state.lock, passphrase);
  await saveSessionKey(raw);
  queueMicrotask(() => exclusive(() => followAll()).catch(() => {}));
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
  for (const { service: id, account } of everyAccount(state)) {
    const { enc, cookies, ...meta } = account;
    accounts.push({ ...meta, service: id, cookies: await readProfileCookies(state, account) });
  }
  const salt = randomBytes(16);
  const key = await importAesKey(await deriveKeyBytes(passphrase, salt, PBKDF2_ITERATIONS));
  const box = await encryptJson(key, { accounts, exportedAt: Date.now() });
  return {
    file: JSON.stringify({
      format: accounts.some((a) => a.service !== "claude") ? BACKUP_FORMAT_SERVICES : BACKUP_FORMAT,
      version: accounts.some((a) => a.service !== "claude") ? 2 : 1,
      kdf: { name: "PBKDF2", hash: "SHA-256", iterations: PBKDF2_ITERATIONS, salt: toB64(salt) },
      cipher: "AES-GCM-256",
      ...box
    }),
    count: accounts.length
  };
}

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
  if (![BACKUP_FORMAT, BACKUP_FORMAT_SERVICES].includes(file?.format) || !file.kdf || !file.iv || !file.ct) {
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
    // 0.2 backups have no service field: those are all Claude.
    const id = incoming.service == null ? "claude" : String(incoming.service);
    if (!SERVICES[id]) continue;
    const box = slot(state, id);
    let account =
      (meta.email && findByIdentity(box, meta.email, meta.orgUuid)) ||
      box.accounts.find((a) => a.id === meta.id);
    if (account) {
      updated++;
      Object.assign(account, { ...meta, id: account.id });
    } else {
      added++;
      account = { ...meta, id: crypto.randomUUID() };
      box.accounts.push(account);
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

/** Records why a service is not following (null clears it). Claude's note keeps 0.2's field. */
async function setFollowNote(id, text) {
  if (id === "claude") return patchBridgeStatus({ follow: text });
  return patchBridgeStatus((status) => ({ followNotes: { ...(status.followNotes || {}), [id]: text } }));
}

/** Brings a service's browser account to the CLI's account, if the settings allow it. */
async function followCli(id, { force = false } = {}) {
  try {
    return await followCliOnce(id, force);
  } finally {
    await updateBadge().catch(() => {});
  }
}
const followCswap = (opts) => followCli("claude", opts);

async function followAll() {
  const state = await getState();
  for (const id of SERVICE_IDS) if (usable(state, id)) await followCli(id).catch(() => {});
}

async function followCliOnce(id, force) {
  const svc = service(id);
  const state = await getState();
  if (!usable(state, id)) return null;
  if (!force && !followsCli(state, id)) return null;
  // A status left over from a bridge that has since gone away is not the CLI's account.
  const cli = await cliActive(id);
  if (!cli?.email) {
    if (force) {
      throw new Error(
        id === "claude"
          ? "cswap bridge is not connected, so Claude Code's account is unknown."
          : `The bridge has not reported ${svc.cliName}'s account. Is First Chair or ${svc.cliName} set up?`
      );
    }
    return null;
  }

  // Mid Add-account the jar holds a login being typed; following now would wipe it.
  const adding = await addingNow();
  if (!force && adding?.service === id && Date.now() - (adding.since || 0) < ADDING_PAUSE_MS) {
    await setFollowNote(id, "Paused while you add an account.");
    return null;
  }

  const guard = (await chrome.storage.session.get(GUARD_KEY))[GUARD_KEY];
  const guardFor = guard && (guard.service || "claude") === id;
  if (!force && guardFor && sameLogin(guard, cli) && Date.now() < guard.until) {
    await chrome.storage.session.remove(GUARD_KEY); // the switch we asked for: already here
    return null;
  }

  // Don't follow a login a stale session put back: that would undo the switch in the browser too.
  const revert = id === "claude" ? null : (await bridgeStatus()).cli?.[id]?.reverted;
  if (!force && revert && sameEmail(revert.email, cli.email)) {
    await setFollowNote(
      id,
      `A ${svc.cliName} session that was still running put ${revert.email} back. ` +
        `Quit the ${svc.cliName} sessions on the default sign-in, then switch it back.`
    );
    return null;
  }

  const box = slot(state, id);
  // Codex names its ChatGPT workspace; Claude's org from cswap stays a hint, as before.
  const target = findByIdentity(box, cli.email, cli.orgUuid, { strict: id !== "claude" });
  if (!target) {
    const where = id !== "claude" && cli.orgUuid && box.accounts.some((a) => sameEmail(a.email, cli.email))
      ? ` in the workspace ${svc.cliName} is on`
      : "";
    const why = `No browser session saved for ${cli.email}${where}. Use Add account to log in to it there.`;
    await setFollowNote(id, why);
    if (force) throw new Error(why);
    return null;
  }
  if (target.id === box.activeId && (await liveSessionBelongsTo(id, target))) {
    await setFollowNote(id, null);
    return force ? viewModel({ note: `Already on ${target.label}.` }) : null;
  }
  if (!(await isUnlocked(state))) {
    await setFollowNote(id, `${svc.cliName} moved to ${cli.email}. Unlock to follow.`);
    if (force) throw new LockedError();
    return null;
  }
  const result = await switchTo(id, target.id, "cli");
  await setFollowNote(id, null);
  if (id === "claude") await patchBridgeStatus({ lastFollow: { label: target.label, note: result.note } });
  return viewModel({ note: result.note });
}

const EMAIL = /^[^\s@]{1,100}@[^\s@]{1,150}$/;
const pickEmail = (v) => (typeof v === "string" && EMAIL.test(v) ? v : null);
const WORKSPACE = /^[A-Za-z0-9_-]{1,80}$/;
const pickWorkspace = (v) => (typeof v === "string" && WORKSPACE.test(v) ? v : null);
const pickPercent = (v) => (Number.isFinite(v) && v >= 0 && v <= 1000 ? Math.round(v) : null);

/** What the bridge says about one First Chair service: names, emails and usage only. */
function pickCli(msg) {
  return {
    found: Boolean(msg?.found),
    // orgUuid: the ChatGPT workspace of a Codex sign-in, as chatgpt.com's _account cookie names it.
    active: pickEmail(msg?.active?.email)
      ? { email: pickEmail(msg.active.email), orgUuid: pickWorkspace(msg.active.workspace) }
      : null,
    profiles: (Array.isArray(msg?.profiles) ? msg.profiles : []).slice(0, 100).map((p) => ({
      profile: str(p?.profile, 40),
      email: pickEmail(p?.email),
      orgUuid: pickWorkspace(p?.workspace),
      usedPercent: pickPercent(p?.usedPercent),
      status: str(p?.status, 30)
    })),
    // A session that was still running wrote its old login back over a First Chair switch.
    reverted:
      pickEmail(msg?.reverted?.email) && pickEmail(msg?.reverted?.target)
        ? {
            email: pickEmail(msg.reverted.email),
            target: pickEmail(msg.reverted.target),
            profile: str(msg.reverted.profile, 40),
            // First Chair recorded the session that did it and it still runs. The bridge
            // switches back on its own unless that already failed or keeps being undone.
            repairable: msg.reverted.repairable === true
          }
        : null,
    // First Chair's last switch of the default sign-in, and who made it.
    lastSwitch:
      pickEmail(msg?.lastSwitch?.email) && Number.isFinite(msg.lastSwitch.at)
        ? {
            email: pickEmail(msg.lastSwitch.email),
            profile: str(msg.lastSwitch.profile, 40),
            at: msg.lastSwitch.at * 1000,
            source: ["auto", "user"].includes(msg.lastSwitch.source) ? msg.lastSwitch.source : null,
            reason: str(msg.lastSwitch.reason, 120)
          }
        : null,
    // The bridge switched back after such a session wrote its old login back.
    repaired:
      pickEmail(msg?.repaired?.email) && pickEmail(msg?.repaired?.target) && Number.isFinite(msg.repaired.at)
        ? { email: pickEmail(msg.repaired.email), target: pickEmail(msg.repaired.target), at: msg.repaired.at * 1000 }
        : null
  };
}

async function storeCli(id, msg) {
  const picked = pickCli(msg);
  let before = null;
  await patchBridgeStatus((status) => {
    before = status.cli?.[id]?.active || null;
    // A good report clears an earlier First Chair error for this service.
    const cliErrors = { ...(status.cliErrors || {}) };
    delete cliErrors[id];
    return { cli: { ...(status.cli || {}), [id]: picked }, cliErrors };
  });
  // A move: another email, or a workspace that differs from the one reported before.
  const now = picked.active;
  const moved = Boolean(now?.email) && (!sameEmail(before?.email, now.email) || Boolean(now.orgUuid && now.orgUuid !== before?.orgUuid));
  if (moved && before?.email) {
    // Who moved it: First Chair's switch landed on this sign-in, or something else did
    // (a by-hand login, or a running session writing its old login back).
    const fc = picked.lastSwitch && sameEmail(picked.lastSwitch.email, now.email) ? picked.lastSwitch : null;
    logEvent("cli-moved", {
      service: id,
      cli: SERVICES[id].cliName,
      to: now.email,
      by: fc ? (fc.source === "auto" ? "First Chair (automatic)" : "First Chair") : picked.reverted ? "a running session wrote its old login back" : "outside First Chair",
      reason: fc?.reason || null
    });
  }
  return moved;
}

async function onBridgeMessage(msg) {
  if (settleRequest(msg)) return;
  switch (msg?.type) {
    case "hello":
      await patchBridgeStatus({
        connected: true,
        error: msg.cswapFound ? null : "The bridge runs, but it cannot find cswap.",
        hostVersion: String(msg.version || ""),
        firstchairFound: Boolean(msg.firstchairFound)
      });
      break;
    case "accounts":
      await patchBridgeStatus({
        accounts: Array.isArray(msg.accounts) ? msg.accounts.map(pickAccount) : []
      });
      break;
    case "active": {
      // cswap can move several times in a row; switch the browser to where it
      // settles. Numbered on arrival, so an older report never overwrites a newer one.
      const report = ++cswapReports;
      const before = (await bridgeStatus()).cswap;
      if (report !== cswapReports) break;
      const cswap = pickAccount(msg);
      await patchBridgeStatus({ cswap, error: null });
      if (!sameEmail(before?.email, cswap.email)) {
        console.info("[Lockstep] cswap is on account", cswap.number);
        if (before?.email) logEvent("cli-moved", { service: "claude", cli: "cswap", to: cswap.email, number: cswap.number });
      }
      await exclusive(() => (report === cswapReports ? followCswap() : null));
      break;
    }
    case "cli": {
      if (!OPTIONAL_SERVICE_IDS.includes(msg.service)) break;
      const moved = await storeCli(msg.service, msg);
      if (moved) await exclusive(() => followCli(msg.service));
      break;
    }
    case "error": {
      const message = String(msg.message || "cswap error").slice(0, 500);
      // First Chair and CLI trouble must not read as a broken cswap link.
      if (/^(firstchair failed|cli check failed)/.test(message)) {
        // A message about one service goes to its tab only.
        const ids = OPTIONAL_SERVICE_IDS.includes(msg.service) ? [msg.service] : OPTIONAL_SERVICE_IDS;
        await patchBridgeStatus((status) => ({
          cliError: message,
          cliErrors: { ...(status.cliErrors || {}), ...Object.fromEntries(ids.map((x) => [x, message])) }
        }));
      } else await patchBridgeStatus({ error: message });
      break;
    }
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

/** Open terminals keep the login they started with; say so after a switch. */
function staleNote(svc, count) {
  if (!Number.isInteger(count) || count < 1) return "";
  const which = count === 1 ? `1 open ${svc.cliName} terminal keeps` : `${count} open ${svc.cliName} terminals keep`;
  return ` ${which} the old login until you restart it; Lockstep switches back if it writes that login back.`;
}

/** Puts back the First Chair switch that a running session undid. */
async function reapplyCli(id) {
  const svc = service(id);
  if (id === "claude") throw new Error("Claude switches through cswap.");
  const revert = (await bridgeStatus()).cli?.[id]?.reverted;
  if (!revert || !bridgeConnected()) throw new Error(`Nothing to switch back: ${svc.cliName} is where First Chair left it.`);
  await chrome.storage.session.set({ [GUARD_KEY]: { email: revert.target, until: Date.now() + 30_000, service: id } });
  const res = await requestBridge(
    { cmd: "use", service: id, email: revert.target, profile: revert.profile || undefined },
    90_000
  );
  if (!res.ok) throw new Error(`First Chair: ${res.error || "switch failed"}`);
  await setFollowNote(id, null);
  return viewModel({ note: `${svc.cliName} is back on ${revert.target}.${staleNote(svc, res.stale)}` });
}

/** Asks the bridge for First Chair's profiles of one service. A 0.1 bridge just says no. */
async function refreshCli(id) {
  service(id);
  if (id === "claude") return refreshCswapAccounts();
  if (!bridgeConnected()) return viewModel();
  try {
    const res = await requestBridge({ cmd: "cli", service: id }, 20_000);
    if (res.ok && (await storeCli(id, res))) await exclusive(() => followCli(id));
  } catch {
    /* an older bridge, or First Chair is slow: the tab just shows no CLI line */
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
  if (everyAccount(mine).length) {
    throw new Error("This copy already has saved accounts. Export a backup from the other copy and import it here instead.");
  }
  for (const id of otherCopies()) {
    // "services": this copy keeps ChatGPT and Grok accounts; a 0.2 copy would drop them.
    const res = await chrome.runtime.sendMessage(id, { type: "lockstep:handover", services: true }).catch(() => null);
    const incoming = res?.ok ? res.state : null;
    const services = incoming?.services || {};
    const count =
      (Array.isArray(incoming?.accounts) ? incoming.accounts.length : 0) +
      OPTIONAL_SERVICE_IDS.reduce((n, id) => n + (services[id]?.accounts?.length || 0), 0);
    if (!incoming || !count) continue;
    // The stored state as-is: encrypted profiles stay encrypted under the same passphrase.
    await chrome.storage.local.set({
      [STORAGE_KEY]: {
        ...incoming,
        settings: { ...mine.settings, ...(incoming.settings || {}), bridgeEnabled: true }
      }
    });
    // Site access is granted per copy: a service the other copy had on stays
    // off here until this copy is given the site too.
    const taken = await getState();
    for (const sid of OPTIONAL_SERVICE_IDS) {
      if (serviceSettings(taken.settings, sid).enabled && !(await hasSiteAccess(sid))) {
        taken.settings.services[sid] = { ...serviceSettings(taken.settings, sid), enabled: false };
      }
    }
    await setState(taken);
    await chrome.storage.local.remove(HANDED_KEY);
    await chrome.runtime.sendMessage(id, { type: "lockstep:handed-over" }).catch(() => null);
    connectBridge();
    const n = count;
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
      return reply(async () => ({ count: everyAccount(await getState()).length }));
    case "lockstep:handover":
      return reply(() =>
        exclusive(async () => {
          const state = await getState();
          // A copy older than 0.3 would keep the Claude accounts and silently drop the rest.
          if (!msg.services && everyAccount(state).some((x) => x.service !== "claude")) {
            throw new Error("Update the other Lockstep copy to 0.3 or later first: it can't keep ChatGPT and Grok accounts.");
          }
          return { state: (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || null };
        })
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

// A switch that lands on the login page means that profile's session has expired.
chrome.tabs.onUpdated.addListener(async (_tabId, info, tab) => {
  const url = info.url || (info.status === "complete" ? tab.url : null);
  if (!url) return;
  const check = (await chrome.storage.session.get(CHECK_KEY))[CHECK_KEY];
  if (!check || Date.now() > check.until) return;
  const id = check.service || "claude";
  if (!SERVICES[id]?.signedOutPage.test(url)) return;
  await chrome.storage.session.remove(CHECK_KEY);
  await exclusive(async () => {
    const state = await getState();
    const account = slot(state, id).accounts.find((a) => a.id === check.id);
    if (!account || (await isLoggedIn(service(id)))) return;
    account.needsRelogin = true;
    logEvent("login-page-after-switch", { service: id, account: account.label });
    await setState(state);
    await updateBadge(state, id);
  });
});

/** The usable service a cookie is the login cookie of, or null. */
async function sessionServiceOf(cookie) {
  if (!cookie || cookie.partitionKey) return null; // Claude in Chrome's own partitioned jar
  const id = SERVICE_IDS.find((x) => isSessionCookie(SERVICES[x], cookie));
  if (!id) return null;
  return usable(await getState(), id) ? id : null;
}

/* ----------------------------------------------- keeping saved copies fresh --- */

// Sites renew their login cookie while a session is used and stop accepting the
// old value. A saved copy that misses a renewal is dead the next time it is
// restored, so save each renewal as it happens.
const RENEW_SETTLE_MS = 3000;
// A reply to a tab still loading as the previous account can land its renewed
// login cookie after a switch. Within this long, it is put where it belongs.
const LATE_REPLY_MS = 30_000;
const lastSwitch = {}; // service -> { from, to, at } of Lockstep's last switch there
const renewTimers = {};
let cswapReports = 0;

chrome.cookies.onChanged.addListener(async ({ cookie, removed }) => {
  if (removed) return;
  const id = await sessionServiceOf(cookie);
  if (!id) return;
  clearTimeout(renewTimers[id]);
  renewTimers[id] = setTimeout(() => {
    exclusive(() => keepLiveSessionSaved(id)).catch((err) =>
      console.warn("[Lockstep] could not save a renewed sign-in:", err?.message || err)
    );
  }, RENEW_SETTLE_MS);
});

/** Saves a renewed login cookie into the account it belongs to. */
async function keepLiveSessionSaved(id) {
  const svc = service(id);
  if ((await addingNow())?.service === id) return; // Add account saves it
  const state = await getState();
  if (!usable(state, id) || !(await isLoggedIn(svc))) return;
  const hash = await liveSessionHash(svc);
  const box = slot(state, id);
  if (box.accounts.some((a) => a.sessionHash === hash)) return; // already saved
  const active = box.accounts.find((a) => a.id === box.activeId);
  if (!active) return; // a login nobody saved: the popup offers to save it
  if (!(await isUnlocked(state))) {
    console.info(`[Lockstep] ${svc.site} renewed a sign-in while locked; unlock to keep the saved copy current`);
    return;
  }
  const identity = await probeIdentity(id);
  const { email } = identity;
  if (!email) return; // can't tell whose it is: leave every copy as it is

  if (active.email && sameEmail(email, active.email)) {
    let owner = active;
    if (PER_WORKSPACE.has(id) && identity.workspace && active.orgUuid && active.orgUuid !== identity.workspace) {
      // Switched workspace on the site: the session is the other workspace's account.
      owner = box.accounts.find((a) => sameEmail(a.email, email) && a.orgUuid === identity.workspace) || null;
    }
    if (owner) {
      await snapshotInto(state, id, owner);
      if (PER_WORKSPACE.has(id) && identity.workspace) owner.orgUuid = identity.workspace;
      console.info(`[Lockstep] saved the renewed ${svc.label} sign-in of`, owner.label);
    }
    await shareLoginWithSiblings(state, id, owner || active);
    await setState(state);
    return;
  }

  // The previous account's renewal, arriving just after a switch.
  const last = lastSwitch[id];
  const from =
    last && last.to === active.id && Date.now() - last.at < LATE_REPLY_MS
      ? box.accounts.find((a) => a.id === last.from)
      : null;
  if (!from || !from.email || !sameEmail(email, from.email)) return;
  const live = await liveSessionCookies(svc);
  const saved = await readProfileCookies(state, from);
  await writeProfileCookies(state, from, [...saved.filter((c) => !isSessionCookie(svc, c)), ...live]);
  from.sessionHash = hash;
  from.savedAt = Date.now();
  from.needsRelogin = false;
  delete from.endedAt;
  // Put the current account's own login cookies back.
  const own = (await readProfileCookies(state, active)).filter((c) => isSessionCookie(svc, c));
  for (const cookie of live) {
    await chrome.cookies.remove({ url: `https://${cookie.domain.replace(/^\./, "")}${cookie.path || "/"}`, name: cookie.name, storeId: cookie.storeId }).catch(() => {});
  }
  await writeCookies(own, excludeFor(state, id), svc, scopeFor(state, id));
  await setState(state);
  await reloadTabs(id);
  console.info(`[Lockstep] kept ${from.label}'s renewed ${svc.label} sign-in, which arrived after the switch to`, active.label);
  logEvent("late-renewal", { service: id, account: from.label, active: active.label });
}

// The site ended the sign-in: "Log out" on the site (or the session simply
// expired). That kills the saved copy too, so say so now rather than at the next
// switch. Lockstep's own switches remove cookies through the API ("explicit"),
// so they never land here; a renewal ("overwrite") is followed by a fresh cookie.
const SITE_ENDED = new Set(["expired", "expired_overwrite", "overwrite"]);
chrome.cookies.onChanged.addListener(async ({ cookie, removed, cause }) => {
  if (!removed || !SITE_ENDED.has(cause)) return;
  const id = await sessionServiceOf(cookie);
  if (!id) return;
  await new Promise((r) => setTimeout(r, 500)); // let a renewal's new cookie land
  await exclusive(async () => {
    if (await isLoggedIn(service(id))) return; // renewed, or someone already logged back in
    const state = await getState();
    const box = slot(state, id);
    const account = box.accounts.find((a) => a.id === box.activeId);
    if (!account || account.needsRelogin) return;
    account.needsRelogin = true;
    account.endedAt = Date.now();
    await setState(state);
    await updateBadge(state, id);
    console.info(`[Lockstep] ${SERVICES[id].site} ended the saved sign-in of`, account.label);
    logEvent("site-ended", { service: id, account: account.label, cause, sinceSwitchMs: lastSwitch[id] ? Date.now() - lastSwitch[id].at : null });
  }).catch((err) => console.warn("[Lockstep] sign-out check failed:", err?.message || err));
});

// During Add account, save the new login as soon as it appears. Sites set their
// workspace cookie and friends right after the login cookie, so wait a moment first.
let autoSaveTimer = null;
chrome.cookies.onChanged.addListener(async ({ cookie, removed }) => {
  if (removed) return;
  const adding = await addingNow();
  if (!adding) return;
  const id = await sessionServiceOf(cookie);
  if (id !== adding.service) return;
  await updateBadge(undefined, id);
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    exclusive(async () => {
      if ((await addingNow())?.service !== id) return;
      const state = await getState();
      if (!(await isUnlocked(state)) || !(await isLoggedIn(service(id)))) return; // popup offers it instead
      const v = await addCurrentAccount(id, "");
      console.info("[Lockstep] auto-saved the new login:", v.note);
    }).catch((err) => console.warn("[Lockstep] auto-save failed:", err?.message || err));
  }, 3000);
});

// The site permission for ChatGPT or Grok was taken away (chrome://extensions): turn its tab off.
chrome.permissions?.onRemoved?.addListener(() => {
  exclusive(async () => {
    const state = await getState();
    let changed = false;
    for (const id of OPTIONAL_SERVICE_IDS) {
      if (serviceSettings(state.settings, id).enabled && !(await hasSiteAccess(id))) {
        state.settings.services = {
          ...state.settings.services,
          [id]: { ...serviceSettings(state.settings, id), enabled: false }
        };
        changed = true;
      }
    }
    if (changed) await setState(state);
  }).catch(() => {});
});

// Chrome may close the popup when its permission prompt takes focus, so the
// popup's own "turn it on" never runs. A grant only comes from that button (or
// ⚙), so a service whose site was just granted is turned on here.
chrome.permissions?.onAdded?.addListener(() => {
  exclusive(async () => {
    const state = await getState();
    let changed = false;
    for (const id of OPTIONAL_SERVICE_IDS) {
      const settings = serviceSettings(state.settings, id);
      if (!settings.enabled && (await hasSiteAccess(id))) {
        state.settings.services = { ...state.settings.services, [id]: { ...settings, enabled: true } };
        changed = true;
      }
    }
    if (changed) await setState(state);
  }).catch(() => {});
});

// The badge describes the site you are looking at.
chrome.tabs.onActivated?.addListener(() => updateBadge().catch(() => {}));

chrome.commands.onCommand.addListener((command) => {
  if (command === "next-account") {
    exclusive(async () => cycleNext(await tabService(await getState()))).catch((err) =>
      console.warn("[Lockstep] cycle failed:", err.message)
    );
  }
});

/* ---------------------------------------------------------------- router --- */

// Every account action names its service; 0.2's popup sent none and meant Claude.
const svcOf = (msg) => {
  const id = msg?.service ?? "claude";
  service(id);
  return id;
};

const HANDLERS = {
  getState: () => viewModel(),
  events: async () => ({ events: (await chrome.storage.local.get(EVENTS_KEY))[EVENTS_KEY] || [] }),
  clearEvents: async () => {
    await chrome.storage.local.remove(EVENTS_KEY);
    return { events: [] };
  },
  addCurrent: (msg) => exclusive(() => addCurrentAccount(svcOf(msg), msg.label)),
  switchTo: (msg) => exclusive(() => switchTo(svcOf(msg), msg.id, "user")),
  addAccount: (msg) => exclusive(() => startAddAccount(svcOf(msg))),
  refreshActive: (msg) => exclusive(() => refreshActive(svcOf(msg))),
  edit: (msg) => exclusive(() => editAccount(svcOf(msg), msg)),
  reorder: (msg) => exclusive(() => reorder(svcOf(msg), Array.isArray(msg.ids) ? msg.ids : [])),
  remove: (msg) => exclusive(() => removeAccount(svcOf(msg), msg.id)),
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
  refreshCli: (msg) => refreshCli(svcOf(msg)),
  reapplyCli: (msg) => exclusive(() => reapplyCli(svcOf(msg))),
  otherCopies: () => findOtherCopies().then((copies) => ({ copies })),
  takeOver: () => exclusive(() => takeOverFromOtherCopy()),
  removeSelf: () => chrome.management.uninstallSelf({ showConfirmDialog: true }).then(() => null),
  followNow: (msg) => exclusive(() => followCli(svcOf(msg), { force: true })),
  restartCic: () => getState().then(restartClaudeInChrome).then((note) => viewModel({ note })),
  openClaude: () => focusOrOpen("claude", SERVICES.claude.home).then(() => null),
  openSite: (msg) => focusOrOpen(svcOf(msg), SERVICES[svcOf(msg)].home).then(() => null),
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
  Promise.resolve()
    .then(() => handler(msg))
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
