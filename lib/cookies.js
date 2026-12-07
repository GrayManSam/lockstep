/**
 * Capture / clear / restore helpers for the claude.ai cookie jar.
 *
 * Adapted from Smeagolworms4/claude-switch-account (MIT). Changes: an exclude
 * list (Cloudflare cookies stay with the browser), names-only logging, and a
 * hash of the live sessionKey for active-account detection.
 */

import { sha256Hex } from "./crypto.js";

export const COOKIE_DOMAINS = ["claude.ai", "anthropic.com"];
export const SESSION_COOKIE = "sessionKey";
/** How long a restored sessionKey whose saved expiry has passed is kept for claude.ai to judge. */
export const RESTORE_GRACE_SECONDS = 7 * 86400;
export const ORG_COOKIE = "lastActiveOrg";

/** "cf_*" style trailing wildcards are allowed; everything else is an exact name. */
export function makeExcluder(names = []) {
  const exact = new Set();
  const prefixes = [];
  for (const raw of names) {
    const name = String(raw).trim();
    if (!name) continue;
    if (name.endsWith("*")) prefixes.push(name.slice(0, -1));
    else exact.add(name);
  }
  return (cookieName) => exact.has(cookieName) || prefixes.some((p) => cookieName.startsWith(p));
}

/** Every claude.ai + anthropic.com cookie in the default store, minus excluded names. */
export async function readCookies(exclude = []) {
  const isExcluded = makeExcluder(exclude);
  const jars = await Promise.all(COOKIE_DOMAINS.map((domain) => chrome.cookies.getAll({ domain })));
  const seen = new Set();
  const cookies = [];
  for (const cookie of jars.flat()) {
    if (isExcluded(cookie.name)) continue;
    const key = `${cookie.domain}|${cookie.path}|${cookie.name}|${cookie.storeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cookies.push(cookie);
  }
  return cookies;
}

/** Names only. Cookie values never reach the console (security rule 4). */
export function logCookieNames(context, cookies) {
  const names = [...new Set(cookies.map((c) => `${c.name}@${c.domain}`))].sort();
  console.info(`[Lockstep] ${context}: ${names.length} cookies:`, names.join(", "));
}

function cookieUrl(cookie) {
  const host = cookie.domain.startsWith(".") ? cookie.domain.slice(1) : cookie.domain;
  return `${cookie.secure ? "https" : "http"}://${host}${cookie.path}`;
}

export async function clearCookies(exclude = []) {
  const cookies = await readCookies(exclude);
  await Promise.all(
    cookies.map((cookie) =>
      chrome.cookies
        .remove({
          url: cookieUrl(cookie),
          name: cookie.name,
          storeId: cookie.storeId,
          ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {})
        })
        .catch(() => {})
    )
  );
}

/** Restores every attribute exactly; returns the names that failed. */
export async function writeCookies(cookies, exclude = []) {
  const isExcluded = makeExcluder(exclude);
  const failed = [];
  for (const cookie of cookies) {
    if (isExcluded(cookie.name)) continue;
    const details = {
      url: cookieUrl(cookie),
      name: cookie.name,
      value: cookie.value,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      storeId: cookie.storeId
    };

    // A hostOnly cookie must not carry a domain field, otherwise Chrome turns
    // it into a domain cookie and anchors it to the wrong scope.
    if (!cookie.hostOnly) details.domain = cookie.domain;

    // Dropping sameSite makes sessions fail silently, so always carry it.
    // SameSite=None requires secure:true, or chrome.cookies.set rejects it.
    if (cookie.sameSite && cookie.sameSite !== "unspecified") {
      details.sameSite = cookie.sameSite;
      if (cookie.sameSite === "no_restriction") details.secure = true;
    }

    if (!cookie.session && cookie.expirationDate) details.expirationDate = cookie.expirationDate;
    // A saved sessionKey keeps the expiry date it had when it was saved, but
    // claude.ai extends a session while it is used. Restored with a date in the
    // past, Chrome would drop it before claude.ai could say whether it is still
    // good. Give it a short grace period instead: claude.ai renews it, or ends it.
    const soon = Date.now() / 1000 + 60;
    if (cookie.name === SESSION_COOKIE && details.expirationDate && details.expirationDate < soon) {
      details.expirationDate = Date.now() / 1000 + RESTORE_GRACE_SECONDS;
    }
    if (cookie.partitionKey) details.partitionKey = cookie.partitionKey;

    try {
      const result = await chrome.cookies.set(details);
      if (!result) failed.push(cookie.name);
    } catch (err) {
      // The error text names the cookie, never its value.
      console.warn("[Lockstep] could not restore cookie", cookie.name, err?.message || "");
      failed.push(cookie.name);
    }
  }
  return failed;
}

export async function liveSessionCookie() {
  const [cookie] = await chrome.cookies.getAll({ domain: "claude.ai", name: SESSION_COOKIE });
  return cookie?.value ? cookie : null;
}

export async function isLoggedIn() {
  return Boolean(await liveSessionCookie());
}

/** SHA-256 of a sessionKey value, or null. Stored in clear to spot the active profile. */
export async function sessionHashOf(cookies) {
  const session = cookies.find((c) => c.name === SESSION_COOKIE && c.value);
  return session ? sha256Hex(session.value) : null;
}

export async function liveSessionHash() {
  const cookie = await liveSessionCookie();
  return cookie ? sha256Hex(cookie.value) : null;
}

/** Active organization uuid from the (non-secret) lastActiveOrg cookie. */
export function orgUuidOf(cookies) {
  return cookies.find((c) => c.name === ORG_COOKIE)?.value || null;
}
