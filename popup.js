/* Popup: account list, switching, saving, unlock, cswap sync line. */

import { cswapNumberFor, initials, sameEmail, send, syncLine } from "./lib/ui.js";

const $ = (id) => document.getElementById(id);
const listEl = $("list");
const statusEl = $("status");

let view = null;
let busy = false;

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

function render(v) {
  view = v;
  const { state, bridge } = v;
  const locked = state.lockEnabled && !v.unlocked;
  const filter = $("filter").value.trim().toLowerCase();

  const sync = syncLine(v);
  $("sync").hidden = !sync;
  if (sync) {
    $("sync").textContent = sync.text;
    $("sync").className = `sync ${sync.level}`;
  }

  $("unlock-form").hidden = !locked;

  // Out of step with Claude Code and able to fix it: offer the one-click catch-up.
  const cs = bridge?.connected ? bridge.cswap : null;
  const activeAccount = state.accounts.find((a) => a.id === state.activeId);
  const behind = Boolean(cs?.email) && !(v.loggedIn && sameEmail(activeAccount?.email, cs.email));
  $("sync-now").hidden = locked || !behind;
  if (behind && cs) $("sync-now").textContent = `⇄ Sync browser to Claude Code (acct ${cs.number ?? "?"})`;
  $("filter").hidden = state.accounts.length < 6;

  // A login that no profile matches: offer to save it (end of the Add-account flow).
  const offerSave = !locked && v.loggedIn && (v.liveUnsaved || v.adding);
  if (offerSave) {
    $("save-form").hidden = false;
    $("save-title").textContent = "New login detected. Save this session as:";
  }

  listEl.replaceChildren();
  $("empty").hidden = state.accounts.length > 0;
  const cswapEmails = (bridge?.accounts || []).map((c) => c.email);

  for (const account of state.accounts) {
    const hay = `${account.label} ${account.email || ""} ${account.org || ""}`.toLowerCase();
    if (filter && !hay.includes(filter)) continue;
    const isActive = account.id === state.activeId && v.loggedIn;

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
    const num = cswapNumberFor(account, bridge);
    if (num != null) name.append(" ", tag(`#${num}`, "num"));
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

  // cswap accounts with no browser profile.
  const missing = (bridge?.connected ? bridge.accounts || [] : []).filter(
    (c) => c.email && !state.accounts.some((a) => sameEmail(a.email, c.email))
  );
  const missingEl = $("cswap-only");
  missingEl.replaceChildren();
  missingEl.hidden = !missing.length;
  for (const c of missing) {
    const li = document.createElement("li");
    li.className = "item ghosted";
    li.title = "Log in to this account in the browser and save it";
    const info = document.createElement("div");
    info.className = "info";
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = `cswap #${c.number}: ${c.email}`;
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.textContent = "No browser session yet. Click to add it.";
    info.append(name, sub);
    li.append(info);
    li.addEventListener("click", () => run(() => send("addAccount")));
    missingEl.append(li);
  }

  $("refresh").disabled = locked || !state.activeId || !v.loggedIn;
  $("show-save").disabled = locked || !v.loggedIn;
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
  run(() => send("switchTo", { id: account.id }), { closeAfter: true });
}

$("unlock-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const passphrase = $("unlock-pass").value;
  $("unlock-pass").value = "";
  run(() => send("unlock", { passphrase }));
});

$("show-save").addEventListener("click", () => {
  $("save-form").hidden = false;
  $("save-label").focus();
});

$("save-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const label = $("save-label").value.trim();
  run(async () => {
    const next = await send("addCurrent", { label });
    $("save-form").hidden = true;
    $("save-label").value = "";
    return next;
  });
});

$("refresh").addEventListener("click", () => run(() => send("refreshActive")));
$("sync-now").addEventListener("click", () => run(() => send("followNow"), { closeAfter: true }));
$("add-account").addEventListener("click", () => run(() => send("addAccount")));
$("manage").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("open-claude").addEventListener("click", () => send("openClaude").then(() => window.close()));
$("filter").addEventListener("input", () => view && render({ ...view, note: null }));

// Logging out on claude.ai ends the saved copy too. Say it until the user has seen it.
const TIP_KEY = "lockstep_tip_logout_seen";
function showLogoutTip(v) {
  if (!v.state.accounts.length) return;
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
  if (v.handedOver || v.state.accounts.length) return;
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

send("getState")
  .then((v) => {
    render(v);
    showLogoutTip(v);
    showOtherCopies(v);
    showUpdate(v);
    const ended = v.state.accounts.find((a) => a.id === v.state.activeId && a.needsRelogin);
    if (ended && !v.loggedIn) {
      notify(
        `${ended.label} was signed out on claude.ai, which ended its saved sign-in. ` +
          "Click ⇥ Add account and sign in to it again; next time, switch here instead of logging out."
      );
    } else if (v.adding && !v.loggedIn) {
      notify("Waiting for you to log in on the claude.ai tab. Open this popup again after logging in.", true);
    } else if (!v.loggedIn) {
      notify(
        v.state.accounts.length
          ? "claude.ai is logged out in this browser. Click an account to restore it."
          : "claude.ai is logged out in this browser. Log in on claude.ai, then save the session here."
      );
    }
    // Ask cswap for its account list in the background, then redraw.
    if (v.bridge?.connected) send("refreshCswap").then((nv) => render({ ...nv, note: null })).catch(() => {});
  })
  .catch((err) => notify(err.message));
