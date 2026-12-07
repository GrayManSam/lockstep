/* Helpers shared by the popup and the options page. */

export function send(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!res?.ok) {
        const err = new Error(res?.error || "Something went wrong.");
        err.locked = Boolean(res?.locked);
        return reject(err);
      }
      resolve(res.data);
    });
  });
}

export function initials(account) {
  const source = account.label || account.name || account.email || "?";
  return source
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");
}

export const sameEmail = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();

/** cswap account number for a profile, or null. */
export function cswapNumberFor(account, bridge) {
  const hit = (bridge?.accounts || []).find((c) => sameEmail(c.email, account.email));
  return hit ? hit.number : null;
}

/**
 * "Claude Code: acct 5 · Browser: acct 5 ✓" or a warning.
 * Returns { text, level } where level is "ok" | "warn" | "off".
 */
export function syncLine(view) {
  const { bridge, state } = view;
  if (!state.settings.bridgeEnabled) return null;
  if (!bridge?.connected) {
    return {
      text: `cswap bridge not connected${bridge?.error ? `: ${bridge.error}` : "."}`,
      level: "off"
    };
  }
  if (bridge.error) return { text: bridge.error, level: "warn" };
  const cs = bridge.cswap;
  if (!cs?.email) return { text: "cswap bridge connected, waiting for status…", level: "off" };

  const active = state.accounts.find((a) => a.id === state.activeId);
  const code = `Claude Code: acct ${cs.number ?? "?"}`;
  const browserNum = active ? cswapNumberFor(active, bridge) : null;
  const browser = !view.loggedIn
    ? "Browser: logged out"
    : active
      ? `Browser: ${browserNum != null ? `acct ${browserNum}` : active.label}`
      : "Browser: no saved account";
  const inSync = view.loggedIn && active && sameEmail(active.email, cs.email);
  if (inSync) return { text: `${code} · ${browser} ✓`, level: "ok" };
  const why = bridge.follow ? ` ${bridge.follow}` : "";
  return { text: `${code} · ${browser} ⚠ not in sync.${why}`, level: "warn" };
}
