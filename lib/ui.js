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

/* ------------------------------------------------------------- services --- */

/** { activeId, accounts } for one service in a view from the service worker. */
export function boxFor(view, id) {
  const { state } = view;
  return id === "claude"
    ? { activeId: state.activeId, accounts: state.accounts }
    : state.services?.[id] || { activeId: null, accounts: [] };
}

/** Is the browser signed in to this service, and is that login unsaved? */
export function liveFor(view, id) {
  return view.live?.[id] || (id === "claude" ? { loggedIn: view.loggedIn, liveUnsaved: view.liveUnsaved } : {});
}

/** First Chair's profile for a saved account (same email), or null. */
export function profileFor(account, view, id) {
  const profiles = view.bridge?.cli?.[id]?.profiles || [];
  return profiles.find((p) => sameEmail(p.email, account.email)) || null;
}

/**
 * The sync line for ChatGPT or Grok: "Codex: a@b · Browser: Work ✓". Null when
 * the bridge knows nothing about that CLI (no First Chair, no default sign-in).
 */
export function cliLine(view, id, svc) {
  const { bridge, state } = view;
  if (!state.settings.bridgeEnabled || !bridge?.connected) return null;
  const cli = bridge.cli?.[id];
  const error = bridge.cliErrors?.[id];
  if (error) return { text: `${svc.cliName}: ${error}`, level: "warn" };
  if (!cli?.found) return null;
  const follows = state.services?.[id]?.settings?.follow;
  const code = cli.active?.email ? `${svc.cliName}: ${cli.active.email}` : `${svc.cliName}: not signed in`;
  if (!follows) return { text: `${code} · following is off (Manage to turn it on)`, level: "off" };
  const box = boxFor(view, id);
  const active = box.accounts.find((a) => a.id === box.activeId);
  const live = liveFor(view, id);
  const browser = !live.loggedIn
    ? "Browser: logged out"
    : active
      ? `Browser: ${active.label}`
      : "Browser: no saved account";
  if (!cli.active?.email) return { text: `${code} · ${browser}`, level: "off" };
  if (cli.reverted) {
    const advice = cli.reverted.repairable
      ? `A ${svc.cliName} terminal still on ${cli.reverted.email} keeps writing it back. Restart it, then switch back.`
      : `Restart ${svc.cliName} terminals opened before the switch, then switch back.`;
    return {
      text: `${code} · ${browser} ⚠ a running ${svc.cliName} session undid the switch to ${cli.reverted.target}. ${advice}`,
      level: "warn"
    };
  }
  // Within the last day the bridge put back a switch an old terminal undid.
  const repaired =
    cli.repaired && Date.now() - cli.repaired.at < 86_400_000 && sameEmail(cli.repaired.target, cli.active.email)
      ? ` A ${svc.cliName} terminal still on ${cli.repaired.email} wrote it back; switched back. Restart that terminal.`
      : "";
  const sameWorkspace = !(active?.orgUuid && cli.active.orgUuid && active.orgUuid !== cli.active.orgUuid);
  if (live.loggedIn && active && sameEmail(active.email, cli.active.email) && sameWorkspace) {
    return { text: `${code} · ${browser} ✓${repaired}`, level: "ok" };
  }
  const why = bridge.followNotes?.[id] ? ` ${bridge.followNotes[id]}` : "";
  return { text: `${code} · ${browser} ⚠ not in sync.${why}`, level: "warn" };
}

/* -------------------------------------------------- sign-in history --- */

const SITE_NAMES = { claude: "Claude", chatgpt: "ChatGPT", grok: "Grok" };
const WHO = { user: "you", shortcut: "the shortcut", cli: "the command line" };

/** One history entry as a sentence. Unknown kinds fall back to key=value. */
export function eventSentence(e) {
  const site = SITE_NAMES[e.service] || e.service || "";
  switch (e.kind) {
    case "switch":
      return `${site}: switched ${e.from ? `from ${e.from} ` : ""}to ${e.to} (asked by ${WHO[e.source] || e.source})` +
        (e.result && e.result !== "ok" ? `: ${e.result}` : "");
    case "cli-moved":
      return `${e.cli || site} moved to ${e.to}${e.number ? ` (#${e.number})` : ""}` +
        (e.by ? `, by ${e.by}` : "") + (e.reason ? `: ${e.reason}` : "");
    case "site-ended":
      return `${site} ended the sign-in of ${e.account}` + (e.cause ? ` (${e.cause})` : "");
    case "login-page-after-switch":
      return `${site} sent ${e.account} to its sign-in page right after a switch`;
    case "add-account":
      return `${site}: Add account started` + (e.from ? ` (left ${e.from} saved)` : "");
    case "saved":
      return `${site}: saved ${e.account}` + (e.during === "add account" ? " from Add account" : "");
    case "dead-login-kept":
      return `${site}: kept ${e.account} marked as signed out (its saved sign-in is the one the site ended)`;
    case "restored-other-person":
      return `${site}: the saved sign-in of ${e.account} belongs to someone else now`;
    case "late-renewal":
      return `${site}: a renewal for ${e.account} arrived after the switch to ${e.active}; kept for ${e.account}`;
    default: {
      const rest = Object.entries(e)
        .filter(([k, v]) => k !== "t" && k !== "kind" && v !== null && v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
      return `${e.kind}${rest ? "  " + rest : ""}`;
    }
  }
}
