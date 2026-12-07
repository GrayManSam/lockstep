/**
 * The sites Lockstep switches accounts on. Everything site-specific lives here
 * as data; the rest of the extension takes a service id.
 *
 * Claude's websites are in the manifest's required host permissions. ChatGPT and
 * Grok are optional: Chrome asks for them only when their tab is turned on, so
 * nobody who uses Lockstep for Claude alone is asked for more.
 */

const CLOUDFLARE = ["cf_clearance", "__cf_bm", "_cfuvid"];

export const SERVICES = {
  claude: {
    id: "claude",
    label: "Claude",
    site: "claude.ai",
    cliName: "Claude Code",
    domains: ["claude.ai", "anthropic.com"],
    sessionDomain: "claude.ai",
    sessionNames: /^sessionKey$/,
    sessionExample: ["sessionKey"],
    workspaceCookie: "lastActiveOrg",
    defaultExclude: ["cf_clearance", "__cf_bm"],
    origins: ["https://claude.ai/*", "https://*.claude.ai/*", "https://*.anthropic.com/*"],
    tabUrls: ["https://claude.ai/*", "https://*.claude.ai/*"],
    home: "https://claude.ai/new",
    login: "https://claude.ai/login",
    signedOutPage: /^https:\/\/claude\.ai\/(login|logout)/,
    optional: false
  },
  chatgpt: {
    id: "chatgpt",
    label: "ChatGPT",
    site: "chatgpt.com",
    cliName: "Codex",
    domains: ["chatgpt.com", "openai.com"],
    // Only ChatGPT and the login page it uses. platform.openai.com (the API
    // dashboard), admin.openai.com and the openai.com-wide device cookies stay put.
    scope: { hosts: ["chatgpt.com", "auth.openai.com"], siteWide: false },
    sessionDomain: "chatgpt.com",
    // NextAuth splits a long session token into .0, .1, ... cookies.
    sessionNames: /^__Secure-next-auth\.session-token(\.\d+)?$/,
    sessionExample: ["__Secure-next-auth.session-token", "__Secure-next-auth.session-token.0"],
    workspaceCookie: "_account",
    defaultExclude: CLOUDFLARE,
    origins: ["https://chatgpt.com/*", "https://*.chatgpt.com/*", "https://*.openai.com/*"],
    tabUrls: ["https://chatgpt.com/*", "https://*.chatgpt.com/*"],
    home: "https://chatgpt.com/",
    login: "https://chatgpt.com/auth/login",
    signedOutPage: /^https:\/\/(chatgpt\.com\/auth\/(login|logout)|auth\.openai\.com\/log-?in)/,
    optional: true
  },
  grok: {
    id: "grok",
    label: "Grok",
    site: "grok.com",
    cliName: "Grok Build",
    // grok.com holds both Grok chat (sso) and Grok Build web (its WorkOS cookies).
    domains: ["grok.com", "x.ai"],
    // grok.com and the x.ai login page. The x.ai-wide login cookies (.x.ai sso)
    // are the x.ai sign-in itself, so they move too, and console.x.ai with them.
    scope: { hosts: ["grok.com", "accounts.x.ai"], siteWide: true },
    sessionDomain: "grok.com",
    sessionNames: /^sso$/,
    sessionExample: ["sso"],
    workspaceCookie: null,
    defaultExclude: CLOUDFLARE,
    origins: ["https://grok.com/*", "https://*.grok.com/*", "https://x.ai/*", "https://*.x.ai/*"],
    tabUrls: ["https://grok.com/*", "https://*.grok.com/*"],
    home: "https://grok.com/",
    login: "https://accounts.x.ai/sign-in?redirect=grok-com",
    signedOutPage: /^https:\/\/accounts\.x\.ai\/sign-?in/,
    optional: true
  }
};

export const SERVICE_IDS = Object.keys(SERVICES);
export const OPTIONAL_SERVICE_IDS = SERVICE_IDS.filter((id) => SERVICES[id].optional);

/** The service for an id, or an error naming the bad id. */
export function service(id = "claude") {
  const svc = SERVICES[id];
  if (!svc) throw new Error(`Unknown service: ${String(id).slice(0, 40)}`);
  return svc;
}

const hostOf = (domain) => String(domain || "").replace(/^\./, "");

/** Does a cookie domain belong to this service's sites? */
export function ownsDomain(svc, domain) {
  const host = hostOf(domain);
  return svc.domains.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * Does a switch move this cookie? Everything on the service's domains when
 * "whole" is set (or the service has no narrower scope), else only its scope.
 */
export function inScope(svc, cookie, whole = false) {
  if (!ownsDomain(svc, cookie.domain)) return false;
  if (whole || !svc.scope) return true;
  const host = hostOf(cookie.domain);
  if (svc.scope.hosts.some((h) => host === h || host.endsWith(`.${h}`))) return true;
  // A cookie set for the whole parent domain (".x.ai"), not a sibling host.
  return svc.scope.siteWide && cookie.domain.startsWith(".") && svc.domains.includes(host);
}

/** Is this cookie (name + domain) the service's login cookie? */
export function isSessionCookie(svc, cookie) {
  if (!cookie || !svc.sessionNames.test(cookie.name)) return false;
  const host = hostOf(cookie.domain);
  return host === svc.sessionDomain || host.endsWith(`.${svc.sessionDomain}`);
}

/** The service a page URL belongs to, or null. */
export function serviceForUrl(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  for (const svc of Object.values(SERVICES)) {
    if (host === svc.sessionDomain || host.endsWith(`.${svc.sessionDomain}`)) return svc.id;
  }
  return null;
}
