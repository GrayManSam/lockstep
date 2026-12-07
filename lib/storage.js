/**
 * Profiles and settings in chrome.storage.local (never storage.sync: that
 * would upload session tokens to Google). The unlocked key lives only in
 * chrome.storage.session, which is memory-only and cleared with the browser.
 *
 * State shape (version 2):
 * {
 *   version, activeId,
 *   accounts: [{ id, label, name, email, org, orgUuid, color, savedAt,
 *                sessionHash, needsRelogin,
 *                cookies: [...] }   // plaintext, lock off
 *              | { ..., enc: { iv, ct } }],  // lock on
 *   services: { chatgpt: { activeId, accounts: [...] }, grok: { ... } },
 *   settings: { ... DEFAULT_SETTINGS, services: { chatgpt: { enabled, follow, exclude } } },
 *   lock: null | { salt, iterations, verifier: { iv, ct } }
 * }
 *
 * Claude's accounts stay at the top level, where 0.1 and 0.2 kept them, so a
 * handover to or from an older copy and old backups still work. Every other
 * service has the same shape under services.<id>; slot() hides the difference.
 */

import { decryptJson, encryptJson, fromB64, importAesKey, toB64 } from "./crypto.js";
import { OPTIONAL_SERVICE_IDS, SERVICES, service } from "./services.js";

export const STORAGE_KEY = "cmc_state"; // upstream's key, so its saved profiles carry over
const SESSION_KEY = "cas_key";
export const STATE_VERSION = 2;

export const CIC_EXTENSION_ID = "fcoeoabgfenejglbffodgkkbkcdhcgfn"; // Claude in Chrome

export const DEFAULT_SETTINGS = {
  exclude: ["cf_clearance", "__cf_bm"],
  bridgeEnabled: true, // connect to the local cswap bridge if it is installed
  followCswap: true, // A: browser follows cswap
  restartCic: true, // toggle Claude in Chrome off/on after a switch
  cicExtensionId: CIC_EXTENSION_ID,
  reverseSync: false, // B: clicking an account also runs `cswap switch`
  services: {} // per optional service: see serviceSettings()
};

/** A service's settings. Off until the user turns its tab on (and grants the site). */
export function serviceSettings(settings, id) {
  const saved = settings.services?.[id] || {};
  return {
    enabled: Boolean(saved.enabled),
    // On unless turned off, as for Claude: the point is a browser that keeps up with the CLI.
    follow: saved.follow !== false,
    reverseSync: Boolean(saved.reverseSync), // clicking an account also runs `firstchair auth use`
    wholeSite: Boolean(saved.wholeSite), // also switch platform/admin.openai.com, console.x.ai
    exclude: Array.isArray(saved.exclude) ? saved.exclude : [...SERVICES[id].defaultExclude]
  };
}

/** The exclude list a service's cookie helpers use. */
export function excludeFor(state, id) {
  return id === "claude" ? state.settings.exclude : serviceSettings(state.settings, id).exclude;
}

/** How far a switch of this service reaches: { whole } for the cookie helpers. */
export function scopeFor(state, id) {
  return { whole: id !== "claude" && serviceSettings(state.settings, id).wholeSite };
}

/** { activeId, accounts } for a service, live inside state: edit it in place. */
export function slot(state, id = "claude") {
  service(id);
  if (id === "claude") return state;
  state.services[id] ||= { activeId: null, accounts: [] };
  return state.services[id];
}

/** Every saved account of every service, with its service id. */
export function everyAccount(state) {
  const out = state.accounts.map((account) => ({ service: "claude", account }));
  for (const id of OPTIONAL_SERVICE_IDS) {
    for (const account of state.services[id]?.accounts || []) out.push({ service: id, account });
  }
  return out;
}

export const COLORS = [
  "#d97757", "#6a9fb5", "#8a7bbd", "#5fa87c",
  "#c9a227", "#c2687f", "#4f8fc0", "#a2795d"
];

export async function getState() {
  const raw = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || {};
  const services = {};
  for (const id of OPTIONAL_SERVICE_IDS) {
    const saved = raw.services?.[id];
    services[id] = {
      activeId: saved?.activeId ?? null,
      accounts: Array.isArray(saved?.accounts) ? saved.accounts : []
    };
  }
  const settings = { ...DEFAULT_SETTINGS, ...(raw.settings || {}) };
  settings.services = { ...(raw.settings?.services || {}) };
  return {
    version: STATE_VERSION,
    activeId: raw.activeId ?? null,
    accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
    services,
    settings,
    lock: raw.lock || null
  };
}

export async function setState(state) {
  state.version = STATE_VERSION;
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
  return state;
}

/** What the popup and options page get: no cookies, no ciphertext. */
const publicAccounts = (accounts) =>
  accounts.map(({ cookies, enc, ...meta }) => ({
    ...meta,
    cookieCount: Array.isArray(cookies) ? cookies.length : null
  }));

export function publicState(state) {
  const services = {};
  for (const id of OPTIONAL_SERVICE_IDS) {
    services[id] = {
      activeId: state.services[id].activeId,
      accounts: publicAccounts(state.services[id].accounts),
      settings: serviceSettings(state.settings, id)
    };
  }
  return {
    activeId: state.activeId,
    settings: state.settings,
    lockEnabled: Boolean(state.lock),
    accounts: publicAccounts(state.accounts),
    services
  };
}

/* ------------------------------------------------------------ session key --- */

export async function saveSessionKey(rawBytes) {
  await chrome.storage.session.set({ [SESSION_KEY]: toB64(rawBytes) });
}

export async function clearSessionKey() {
  await chrome.storage.session.remove(SESSION_KEY);
}

/** The unlocked AES key, or null when locked. */
export async function sessionKey() {
  const b64 = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY];
  return b64 ? importAesKey(fromB64(b64)) : null;
}

export async function isUnlocked(state) {
  if (!state.lock) return true;
  return Boolean((await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY]);
}

/* -------------------------------------------------------- profile cookies --- */

export class LockedError extends Error {
  constructor() {
    super("Locked. Enter your passphrase first.");
    this.locked = true;
  }
}

async function requireKey(state) {
  if (!state.lock) return null;
  const key = await sessionKey();
  if (!key) throw new LockedError();
  return key;
}

export async function readProfileCookies(state, account) {
  if (!state.lock) return account.cookies || [];
  if (!account.enc) return account.cookies || []; // saved before the lock was turned on
  return decryptJson(await requireKey(state), account.enc);
}

export async function writeProfileCookies(state, account, cookies) {
  if (state.lock) {
    account.enc = await encryptJson(await requireKey(state), cookies);
    delete account.cookies;
  } else {
    account.cookies = cookies;
    delete account.enc;
  }
}
