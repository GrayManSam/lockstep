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
 *   settings: { ... DEFAULT_SETTINGS },
 *   lock: null | { salt, iterations, verifier: { iv, ct } }
 * }
 */

import { decryptJson, encryptJson, fromB64, importAesKey, toB64 } from "./crypto.js";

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
  reverseSync: false // B: clicking an account also runs `cswap switch`
};

export const COLORS = [
  "#d97757", "#6a9fb5", "#8a7bbd", "#5fa87c",
  "#c9a227", "#c2687f", "#4f8fc0", "#a2795d"
];

export async function getState() {
  const raw = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY] || {};
  return {
    version: STATE_VERSION,
    activeId: raw.activeId ?? null,
    accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
    settings: { ...DEFAULT_SETTINGS, ...(raw.settings || {}) },
    lock: raw.lock || null
  };
}

export async function setState(state) {
  state.version = STATE_VERSION;
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
  return state;
}

/** What the popup and options page get: no cookies, no ciphertext. */
export function publicState(state) {
  return {
    activeId: state.activeId,
    settings: state.settings,
    lockEnabled: Boolean(state.lock),
    accounts: state.accounts.map(({ cookies, enc, ...meta }) => ({
      ...meta,
      cookieCount: Array.isArray(cookies) ? cookies.length : null
    }))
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
