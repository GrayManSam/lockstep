/* Popup: one tab per service (Claude, ChatGPT, Grok): account list, switching, saving, unlock, CLI sync line. */

import { SERVICES, serviceForUrl } from "./lib/services.js";
import {
  boxFor,
  cliLine,
  cswapNumberFor,
  initials,
  liveFor,
  profileFor,
  sameEmail,
  send,
  syncLine
} from "./lib/ui.js";

const $ = (id) => document.getElementById(id);
const listEl = $("list");
const statusEl = $("status");
const TAB_KEY = "lockstep_tab";

let view = null;
let busy = false;
let current = "claude"; // the service tab on show

function notify(message, ok = false) {
  statusEl.textContent = message || "";
  statusEl.classList.toggle("ok", ok);
  statusEl.hidden = !message;
}

function tag(text, cls) {
  const el = document.createElement("span");
  el.className = `badge ${cls || ""}`;
  el.textContent = text;
  return el;
}

function subtitle(account) {
  const bits = [];
  if (account.email && account.email !== account.label) bits.push(account.email);
  // claude.ai names personal organizations "<email>'s Organization": that adds nothing.
  const defaultOrg = account.email && account.org === `${account.email}'s Organization`;
  if (account.org && !defaultOrg && account.org !== account.name && account.org !== account.email) {
    bits.push(account.org);
  }
  if (!bits.length && account.savedAt) bits.push(`saved ${new Date(account.savedAt).toLocaleDateString()}`);
  return bits.join(" · ");
}

const enabled = (v, id) => id === "claude" || Boolean(v.state.services?.[id]?.settings?.enabled);

/** Sends an account action for the tab on show. */
const act = (type, payload = {}) => send(type, { ...payload, service: current });

function renderTabs(v) {
  for (const btn of $("tabs").querySelectorAll("button")) {
    const id = btn.dataset.service;
    btn.setAttribute("aria-selected", String(id === current));
    btn.classList.toggle("off", !enabled(v, id));
    btn.title = enabled(v, id) ? `${SERVICES[id].label} accounts` : `Turn on ${SERVICES[id].label}`;
  }
  const svc = SERVICES[current];
  $("open-claude").title = `Open ${svc.site}`;
  document.querySelectorAll(".site").forEach((el) => (el.textContent = svc.site));
}

/** The sync line: cswap for Claude, First Chair for ChatGPT and Grok. */
function syncFor(v) {
  if (current === "claude") return syncLine(v);
  return cliLine(v, current, SERVICES[current]);
}

/** Is the browser behind the CLI on this tab? Returns the CLI's account or null. */
function behindCli(v, box, live) {
  const bridge = v.bridge;
  if (!bridge?.connected) return null;
  const cli = current === "claude" ? bridge.cswap : bridge.cli?.[current]?.active;
  if (!cli?.email) return null;
  if (current !== "claude" && !v.state.services?.[current]?.settings?.follow) return null;
  const active = box.accounts.find((a) => a.id === box.activeId);
  return live.loggedIn && sameEmail(active?.email, cli.email) ? null : cli;
}

function render(v) {
  view = v;
  const svc = SERVICES[current];
  const { state, bridge } = v;
  const on = enabled(v, current);
  const locked = state.lockEnabled && !v.unlocked;
  const filter = $("filter").value.trim().toLowerCase();
  const box = boxFor(v, current);
  const live = liveFor(v, current);
  renderTabs(v);
  $("unlock-form").hidden = !locked;

  // A service not turned on yet: explain and offer the switch, nothing else.
  $("enable").hidden = on;
  if (!on) {
    $("enable-text").textContent =
      `Lockstep can keep ${svc.label} accounts too. Chrome will ask you to let it read ` +
      `${svc.domains.join(" and ")} sign-ins. Nothing leaves this computer.`;
    $("enable-btn").textContent = `Turn on ${svc.label}`;
  }
  for (const id of ["sync", "sync-now", "reapply", "save-form", "filter", "empty", "cswap-only", "tip-logout"]) {
    if (!on) $(id).hidden = true;
  }
  document.querySelector("footer").hidden = !on;
  listEl.hidden = !on;
  if (!on) return;

  const sync = syncFor(v);
  $("sync").hidden = !sync;
  if (sync) {
    $("sync").textContent = sync.text;
    $("sync").className = `sync ${sync.level}`;
  }

  // A running session undid a First Chair switch: put the CLI back rather than drag the browser along.
  const revert = current === "claude" || !bridge?.connected ? null : bridge.cli?.[current]?.reverted;
  $("reapply").hidden = locked || !revert;
  if (revert) $("reapply").textContent = `↺ Switch ${svc.cliName} back to ${revert.target}`;

  // The site didn't say whose session this is (grok.com may not), and the CLI is on
  // an email no saved account has: let the user say it's this one, once.
  const cliNow = current === "claude" || !bridge?.connected ? null : bridge.cli?.[current]?.active;
  const activeNow = box.accounts.find((a) => a.id === box.activeId);
  const claim =
    !locked && live.loggedIn && cliNow?.email && activeNow && !activeNow.email &&
    !box.accounts.some((a) => sameEmail(a.email, cliNow.email))
      ? cliNow.email
      : null;
  $("claim").hidden = !claim;
  if (claim) {
    $("claim").textContent = `✓ This ${svc.label} session is ${claim}`;
    $("claim").dataset.email = claim;
    $("claim").dataset.id = activeNow.id;
  }

  // Out of step with the CLI and able to fix it: offer the one-click catch-up.
  const behind = revert || claim ? null : behindCli(v, box, live);
  $("sync-now").hidden = locked || !behind;
  if (behind) {
    $("sync-now").textContent =
      current === "claude"
        ? `⇄ Sync browser to Claude Code (acct ${behind.number ?? "?"})`
        : `⇄ Sync browser to ${svc.cliName} (${behind.email})`;
  }
  $("filter").hidden = box.accounts.length < 6;

  // A login that no profile matches: offer to save it (end of the Add-account flow).
  const adding = v.addingService === current;
  const offerSave = !locked && live.loggedIn && (live.liveUnsaved || adding);
  $("save-form").hidden = !offerSave && $("save-form").dataset.open !== "1";
  if (offerSave) $("save-title").textContent = "New login detected. Save this session as:";

  listEl.replaceChildren();
  $("empty").hidden = box.accounts.length > 0;
  const cswapEmails = current === "claude" ? (bridge?.accounts || []).map((c) => c.email) : [];

  for (const account of box.accounts) {
    const hay = `${account.label} ${account.email || ""} ${account.org || ""}`.toLowerCase();
    if (filter && !hay.includes(filter)) continue;
    const isActive = account.id === box.activeId && live.loggedIn;

    const li = document.createElement("li");
    li.className = `item${isActive ? " active" : ""}`;
    li.title = isActive ? "Active account" : `Switch to ${account.label}`;

    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.style.background = account.color || "#d97757";
    avatar.textContent = initials(account);

    const info = document.createElement("div");
    info.className = "info";
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = account.label;
    if (current === "claude") {
      const num = cswapNumberFor(account, bridge);
      if (num != null) name.append(" ", tag(`#${num}`, "num"));
    } else {
      const profile = bridge?.connected ? profileFor(account, v, current) : null;
      if (profile) {
        const used = profile.usedPercent != null ? ` ${profile.usedPercent}%` : "";
        name.append(" ", tag(`${profile.profile}${used}`, "num"));
      }
    }
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = subtitle(account);
    info.append(name, sub);
    li.append(avatar, info);

    if (account.needsRelogin) li.append(tag("needs re-login", "warn"));
    else if (bridge?.connected && cswapEmails.length && !cswapEmails.some((e) => sameEmail(e, account.email))) {
      li.append(tag("not in cswap", "muted"));
    }
    if (isActive) li.append(tag("Active"));
    else li.addEventListener("click", () => doSwitch(account));

    listEl.append(li);
  }

  // CLI accounts with no browser profile: cswap's for Claude, First Chair's otherwise.
  const missing = !bridge?.connected
    ? []
    : current === "claude"
      ? (bridge.accounts || []).map((c) => ({ title: `cswap #${c.number}: ${c.email}`, email: c.email }))
      : (bridge.cli?.[current]?.profiles || []).map((p) => ({
          title: `First Chair ${p.profile}: ${p.email || "email unknown"}`,
          email: p.email
        }));
  const unsaved = missing.filter((c) => c.email && !box.accounts.some((a) => sameEmail(a.email, c.email)));
  const missingEl = $("cswap-only");
  missingEl.replaceChildren();
  missingEl.hidden = !unsaved.length;
  for (const c of unsaved) {
    const li = document.createElement("li");
    li.className = "item ghosted";
    li.title = "Log in to this account in the browser and save it";
    const info = document.createElement("div");
    info.className = "info";
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = c.title;
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = "No browser session yet. Click to add it.";
    info.append(name, sub);
    li.append(info);
    li.addEventListener("click", () => run(() => act("addAccount")));
    missingEl.append(li);
  }

  $("refresh").disabled = locked || !box.activeId || !live.loggedIn;
  $("show-save").disabled = locked || !live.loggedIn;
  if (v.note) notify(v.note, true);
}

/** Wraps an action: busy lock, re-render, error reporting. */
async function run(action, { closeAfter = false } = {}) {
  if (busy) return;
  busy = true;
  document.body.classList.add("busy");
  try {
    const next = await action();
    if (next?.state) render(next);
    if (closeAfter) setTimeout(() => window.close(), 900);
  } catch (err) {
    notify(err.message);
    if (err.locked) $("unlock-form").hidden = false;
  } finally {
    busy = false;
    document.body.classList.remove("busy");
  }
}

function doSwitch(account) {
  notify(`Switching to ${account.label}…`, true);
  run(() => act("switchTo", { id: account.id }), { closeAfter: true });
}

/** What to say when the tab opens: signed out, waiting for a login, a sign-in the site ended. */
function greet(v) {
  if (!enabled(v, current)) return notify("");
  const svc = SERVICES[current];
  const box = boxFor(v, current);
  const live = liveFor(v, current);
  const ended = box.accounts.find((a) => a.id === box.activeId && a.needsRelogin);
  if (ended && !live.loggedIn) {
    notify(
      `${ended.label} was signed out on ${svc.site}, which ended its saved sign-in. ` +
        "Click ⇥ Add account and sign in to it again; next time, switch here instead of logging out."
    );
  } else if (v.addingService === current && !live.loggedIn) {
    notify(`Waiting for you to log in on the ${svc.site} tab. Open this popup again after logging in.`, true);
  } else if (!live.loggedIn) {
    notify(
      box.accounts.length
        ? `${svc.site} is logged out in this browser. Click an account to restore it.`
        : `${svc.site} is logged out in this browser. Log in on ${svc.site}, then save the session here.`
    );
  } else {
    notify("");
  }
}

function showTab(id) {
  current = id;
  $("save-form").dataset.open = "";
  $("filter").value = "";
  Promise.resolve()
    .then(() => chrome.storage.local.set({ [TAB_KEY]: id }))
    .catch(() => {});
  if (!view) return;
  render({ ...view, note: null });
  greet(view);
  showLogoutTip(view);
  // Ask the CLI side for its accounts in the background, then redraw.
  if (view.bridge?.connected && enabled(view, id)) {
    send(id === "claude" ? "refreshCswap" : "refreshCli", { service: id })
      .then((nv) => current === id && render({ ...nv, note: null }))
      .catch(() => {});
  }
}

$("tabs").addEventListener("click", (e) => {
  const id = e.target.closest("button")?.dataset.service;
  if (id && id !== current) showTab(id);
});

// Turning a service on: Chrome's permission prompt must come from this click.
$("enable-btn").addEventListener("click", () => {
  const svc = SERVICES[current];
  run(async () => {
    const granted = await chrome.permissions.request({ origins: svc.origins });
    if (!granted) throw new Error(`Chrome did not give Lockstep access to ${svc.site}, so ${svc.label} stays off.`);
    const next = await send("setSettings", { settings: { services: { [svc.id]: { enabled: true } } } });
    return { ...next, note: `${svc.label} is on. Log in on ${svc.site}, then save the session here.` };
  });
});

$("unlock-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const passphrase = $("unlock-pass").value;
  $("unlock-pass").value = "";
  run(() => send("unlock", { passphrase }));
});

$("show-save").addEventListener("click", () => {
  $("save-form").dataset.open = "1";
  $("save-form").hidden = false;
  $("save-label").focus();
});

$("save-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const label = $("save-label").value.trim();
  run(async () => {
    const next = await act("addCurrent", { label });
    $("save-form").dataset.open = "";
    $("save-form").hidden = true;
    $("save-label").value = "";
    return next;
  });
});

$("refresh").addEventListener("click", () => run(() => act("refreshActive")));
$("sync-now").addEventListener("click", () => run(() => act("followNow"), { closeAfter: true }));
$("reapply").addEventListener("click", () => run(() => act("reapplyCli")));
$("claim").addEventListener("click", () =>
  run(() => act("edit", { id: $("claim").dataset.id, email: $("claim").dataset.email }))
);
$("add-account").addEventListener("click", () => run(() => act("addAccount")));
$("manage").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("open-claude").addEventListener("click", () => act("openSite").then(() => window.close()));
$("filter").addEventListener("input", () => view && render({ ...view, note: null }));

// Logging out on the site ends the saved copy too. Say it until the user has seen it.
const TIP_KEY = "lockstep_tip_logout_seen";
function showLogoutTip(v) {
  if (!boxFor(v, current).accounts.length || !enabled(v, current)) {
    $("tip-logout").hidden = true;
    return;
  }
  Promise.resolve()
    .then(() => chrome.storage.local.get(TIP_KEY))
    .then((got) => ($("tip-logout").hidden = Boolean(got?.[TIP_KEY])))
    .catch(() => {}); // a tip must never break the popup
}
$("tip-logout-ok").addEventListener("click", () => {
  $("tip-logout").hidden = true;
  Promise.resolve()
    .then(() => chrome.storage.local.set({ [TIP_KEY]: Date.now() }))
    .catch(() => {});
});

/* The GitHub and store copies have different IDs: let a new, empty copy take the other's accounts. */
function showOtherCopies(v) {
  $("handed-over").hidden = !v.handedOver;
  const total =
    v.state.accounts.length +
    Object.values(v.state.services || {}).reduce((n, s) => n + (s.accounts?.length || 0), 0);
  if (v.handedOver || total) return;
  send("otherCopies")
    .then(({ copies }) => {
      const from = copies.find((c) => c.accounts > 0);
      if (!from) return;
      const where = from.installType === "development" ? "GitHub" : "Chrome Web Store";
      $("take-over-text").textContent =
        `Your ${where} copy of Lockstep has ${from.accounts} saved account${from.accounts === 1 ? "" : "s"}.`;
      $("take-over").hidden = false;
    })
    .catch(() => {});
}
$("take-over-btn").addEventListener("click", () =>
  run(async () => {
    const next = await send("takeOver");
    $("take-over").hidden = true;
    return next;
  })
);
$("remove-self").addEventListener("click", () => send("removeSelf").catch((err) => notify(err.message)));

function showUpdate(v) {
  if (!v.update) return;
  $("update").textContent = `Lockstep ${v.update.latest} is out (you have ${v.update.current}): git pull, then reload it.`;
  $("update").hidden = false;
}

/** Open on the site being looked at; else the tab used last; else Claude. */
async function firstTab(v) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const here = tab?.url ? serviceForUrl(tab.url) : null;
    if (here) return here;
    const saved = (await chrome.storage.local.get(TAB_KEY))?.[TAB_KEY];
    if (SERVICES[saved] && enabled(v, saved)) return saved;
  } catch {
    /* fall through */
  }
  return v.tabService || "claude";
}

send("getState")
  .then(async (v) => {
    view = v;
    showOtherCopies(v);
    showUpdate(v);
    showTab(await firstTab(v));
  })
  .catch((err) => notify(err.message));
