/**
 * Capture / clear / restore helpers for a service's cookie jar (see services.js).
 *
 * Adapted from Smeagolworms4/claude-switch-account (MIT). Changes: services
 * other than claude.ai, an exclude list (Cloudflare cookies stay with the
 * browser), names-only logging, and a hash of the live session cookie for
 * active-account detection.
 */

import { sha256Hex } from "./crypto.js";
import { inScope, isSessionCookie, SERVICE_IDS, SERVICES } from "./services.js";

/** How long a restored login cookie whose saved expiry has passed is kept for the site to judge. */
export const RESTORE_GRACE_SECONDS = 7 * 86400;

/**
 * Google's sign-in prompt ("One Tap") keeps its cooldown in this cookie on the
 * site: {"i_p": <ms>} hides the prompt until then. It belongs to the browser,
 * not to an account, so a switch never moves or clears it.
 */
export const GOOGLE_PROMPT_COOKIE = "g_state";
const BROWSER_ONLY = [GOOGLE_PROMPT_COOKIE];
const GOOGLE_PROMPT_QUIET_MS = 30 * 86400_000;

/** "cf_*" style trailing wildcards are allowed; everything else is an exact name. */
export function makeExcluder(names = []) {
  const exact = new Set(BROWSER_ONLY);
  const prefixes = [];
  for (const raw of names) {
    const name = String(raw).trim();
    if (!name) continue;
    if (name.endsWith("*")) prefixes.push(name.slice(0, -1));
    else exact.add(name);
  }
  return (cookieName) => exact.has(cookieName) || prefixes.some((p) => cookieName.startsWith(p));
}

/**
 * Every cookie a switch of this service moves, minus excluded names. "whole"
 * widens ChatGPT to all of openai.com and Grok to all of x.ai.
 */
export async function readCookies(svc, exclude = [], { whole = false } = {}) {
  const isExcluded = makeExcluder(exclude);
  const jars = await Promise.all(svc.domains.map((domain) => chrome.cookies.getAll({ domain })));
  const seen = new Set();
  const cookies = [];
  for (const cookie of jars.flat()) {
    if (isExcluded(cookie.name) || !inScope(svc, cookie, whole)) continue;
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

export async function clearCookies(svc, exclude = [], opts = {}) {
  const cookies = await readCookies(svc, exclude, opts);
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

/**
 * Restores every attribute exactly; returns the names that failed. With a
 * service, cookies outside its scope are skipped: a 0.3 snapshot taken before
 * the scope narrowed may still hold platform.openai.com logins.
 */
export async function writeCookies(cookies, exclude = [], svc = null, { whole = false } = {}) {
  const isExcluded = makeExcluder(exclude);
  const failed = [];
  for (const cookie of cookies) {
    if (isExcluded(cookie.name)) continue;
    if (svc && !inScope(svc, cookie, whole)) continue;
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
    // A saved login cookie keeps the expiry date it had when it was saved, but
    // sites extend a session while it is used. Restored with a date in the past,
    // Chrome would drop it before the site could say whether it is still good.
    // Give it a short grace period instead: the site renews it, or ends it.
    const login = svc ? isSessionCookie(svc, cookie) : SERVICE_IDS.some((x) => isSessionCookie(SERVICES[x], cookie));
    if (login && details.expirationDate && details.expirationDate < Date.now() / 1000 + 60) {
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

/**
 * Keeps Google's One Tap prompt off the service's login page. With one Google
 * account in the browser, One Tap signs in on its own ("Verifying...") before
 * the user can pick the account they meant to add. The "Continue with Google"
 * button still works. Returns true when the cookie was set.
 */
export async function quietGooglePrompt(svc) {
  const hosts = new Set([svc.sessionDomain]);
  try {
    hosts.add(new URL(svc.login).hostname);
  } catch {
    /* no login page to cover */
  }
  let all = true;
  for (const host of hosts) all = (await quietGooglePromptOn(host)) && all;
  return all;
}

async function quietGooglePromptOn(host) {
  const url = `https://${host}/`;
  let level = 4;
  let until = Date.now() + GOOGLE_PROMPT_QUIET_MS;
  try {
    const old = await chrome.cookies.get({ url, name: GOOGLE_PROMPT_COOKIE });
    const parsed = old?.value ? JSON.parse(old.value) : null;
    if (Number.isFinite(parsed?.i_l)) level = Math.max(level, parsed.i_l);
    if (Number.isFinite(parsed?.i_p)) until = Math.max(until, parsed.i_p);
  } catch {
    // Unreadable or not JSON: replace it.
  }
  try {
    const set = await chrome.cookies.set({
      url,
      name: GOOGLE_PROMPT_COOKIE,
      value: JSON.stringify({ i_l: level, i_p: until }),
      path: "/",
      secure: true,
      sameSite: "lax",
      expirationDate: Math.floor(until / 1000)
    });
    return Boolean(set);
  } catch (err) {
    console.warn("[Lockstep] could not quiet Google's sign-in prompt on", host, err?.message || "");
    return false;
  }
}

/** The login cookie(s), sorted by name so a split token always hashes the same. */
function sessionCookiesIn(svc, cookies) {
  return cookies
    .filter((c) => c.value && !c.partitionKey && isSessionCookie(svc, c))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function liveSessionCookies(svc) {
  const all = await chrome.cookies.getAll({ domain: svc.sessionDomain });
  return sessionCookiesIn(svc, all);
}

export async function isLoggedIn(svc) {
  return (await liveSessionCookies(svc)).length > 0;
}

async function hashSession(found) {
  if (!found.length) return null;
  // One cookie: the plain SHA-256 of its value (what 0.2 stored for Claude).
  return sha256Hex(found.length === 1 ? found[0].value : found.map((c) => c.value).join("\n"));
}

/** SHA-256 of the login cookie value(s), or null. Stored in clear to spot the active profile. */
export async function sessionHashOf(svc, cookies) {
  return hashSession(sessionCookiesIn(svc, cookies));
}

export async function liveSessionHash(svc) {
  return hashSession(await liveSessionCookies(svc));
}

/** The (non-secret) workspace id, such as claude.ai's lastActiveOrg. */
export function workspaceOf(svc, cookies) {
  if (!svc.workspaceCookie) return null;
  return cookies.find((c) => c.name === svc.workspaceCookie && !c.partitionKey)?.value || null;
}

export async function liveWorkspace(svc) {
  if (!svc.workspaceCookie) return null;
  const found = await chrome.cookies.getAll({ domain: svc.sessionDomain, name: svc.workspaceCookie });
  return workspaceOf(svc, found);
}
