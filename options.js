/* Options: manage accounts, lock, backup, cswap sync, cookie exclusions. */

import { SERVICES, OPTIONAL_SERVICE_IDS } from "./lib/services.js";
import { boxFor, cliLine, cswapNumberFor, initials, liveFor, profileFor, send, syncLine } from "./lib/ui.js";

const $ = (id) => document.getElementById(id);
let view = null;
let acctService = "claude"; // whose accounts the list shows

const enabled = (v, id) => id === "claude" || Boolean(v.state.services?.[id]?.settings?.enabled);
const act = (type, payload = {}) => send(type, { ...payload, service: acctService });

function notify(message, ok = false) {
  const el = $("status");
  el.textContent = message || "";
  el.classList.toggle("ok", ok);
  el.hidden = !message;
  if (message) el.scrollIntoView({ block: "nearest" });
}

async function run(action) {
  try {
    const next = await action();
    if (next?.state) render(next);
    return next;
  } catch (err) {
    notify(err.message);
    return null;
  }
}

function renderAccounts(v) {
  const list = $("accounts");
  list.replaceChildren();
  for (const opt of $("acct-service").options) {
    opt.hidden = !enabled(v, opt.value) && !boxFor(v, opt.value).accounts.length;
  }
  $("acct-service").value = acctService;
  const box = boxFor(v, acctService);
  $("no-accounts").hidden = box.accounts.length > 0;
  $("add-account").disabled = !enabled(v, acctService);

  for (const account of box.accounts) {
    const li = document.createElement("li");
    li.className = "acct";
    li.draggable = true;
    li.dataset.id = account.id;

    const grip = document.createElement("span");
    grip.className = "grip";
    grip.textContent = "⋮⋮";

    const color = document.createElement("input");
    color.type = "color";
    color.value = account.color || "#d97757";
    color.title = "Badge color";
    color.addEventListener("change", () => run(() => act("edit", { id: account.id, color: color.value })));

    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.style.background = account.color || "#d97757";
    avatar.textContent = initials(account);

    const label = document.createElement("input");
    label.type = "text";
    label.value = account.label;
    label.maxLength = 60;
    label.title = "Name";
    label.addEventListener("change", () => run(() => act("edit", { id: account.id, label: label.value })));

    const email = document.createElement("input");
    email.type = "text";
    email.value = account.email || "";
    const cli = acctService === "claude" ? "cswap" : "First Chair";
    email.placeholder = `email (matches ${cli})`;
    email.title = `Email: used to match this profile to a ${cli} account`;
    email.addEventListener("change", () => run(() => act("edit", { id: account.id, email: email.value })));

    const meta = document.createElement("span");
    meta.className = "meta";
    const bits = [];
    if (acctService === "claude") {
      const num = cswapNumberFor(account, v.bridge);
      if (num != null) bits.push(`cswap #${num}`);
    } else {
      const profile = profileFor(account, v, acctService);
      if (profile) bits.push(`First Chair ${profile.profile}${profile.usedPercent != null ? ` (${profile.usedPercent}% used)` : ""}`);
    }
    if (account.id === box.activeId && liveFor(v, acctService).loggedIn) bits.push("active");
    if (account.needsRelogin) bits.push("needs re-login");
    if (account.savedAt) bits.push(`saved ${new Date(account.savedAt).toLocaleString()}`);
    meta.textContent = bits.join(" · ");

    const del = document.createElement("button");
    del.className = "ghost danger";
    del.textContent = "Delete";
    del.addEventListener("click", () => {
      if (del.dataset.armed) return run(() => act("remove", { id: account.id }));
      del.dataset.armed = "1";
      del.textContent = "Click again to delete";
      setTimeout(() => {
        delete del.dataset.armed;
        del.textContent = "Delete";
      }, 4000);
    });

    li.append(grip, color, avatar, label, email, meta, del);
    list.append(li);
  }
}

/* Drag to reorder. */
let dragging = null;
$("accounts").addEventListener("dragstart", (e) => {
  dragging = e.target.closest(".acct");
  dragging?.classList.add("dragging");
});
$("accounts").addEventListener("dragover", (e) => {
  e.preventDefault();
  const over = e.target.closest(".acct");
  if (!dragging || !over || over === dragging) return;
  const rect = over.getBoundingClientRect();
  const after = e.clientY > rect.top + rect.height / 2;
  over.parentNode.insertBefore(dragging, after ? over.nextSibling : over);
});
$("accounts").addEventListener("dragend", () => {
  dragging?.classList.remove("dragging");
  dragging = null;
  const ids = [...$("accounts").children].map((li) => li.dataset.id);
  run(() => act("reorder", { ids }));
});

function renderLock(v) {
  const on = v.state.lockEnabled;
  const unlocked = v.unlocked;
  $("lock-state").textContent = !on
    ? `Off. Saved sessions are stored unencrypted in this browser profile.${
        v.state.accounts.length > 1
          ? ` With ${v.state.accounts.length} accounts saved, turning the lock on is strongly recommended.`
          : ""
      }`
    : unlocked
      ? "On and unlocked until the browser closes."
      : "On and locked. Unlock to switch, save or export.";
  $("lock-on").hidden = on;
  $("lock-change").hidden = !on;
  $("lock-tools").hidden = !on;
  $("unlock").hidden = !on || unlocked;
}

function renderSettings(v) {
  const s = v.state.settings;
  for (const key of ["bridgeEnabled", "followCswap", "restartCic", "reverseSync"]) {
    $(`s-${key}`).checked = Boolean(s[key]);
  }
  $("s-cicExtensionId").value = s.cicExtensionId || "";
  $("s-exclude").value = (s.exclude || []).join("\n");
  renderBridgeLine(v);
}

function renderBridgeLine(v) {
  const s = v.state.settings;
  const line = syncLine(v);
  const b = v.bridge || {};
  const lines = [line ? line.text : "Bridge off."];
  if (b.hostVersion) lines.push(`Bridge version ${b.hostVersion}.`);
  if (b.lastFollow?.note) lines.push(`Last follow: ${b.lastFollow.note}`);
  if (!b.connected && s.bridgeEnabled) lines.push("Install it with bridge/install.sh (see README).");
  $("bridge-state").textContent = lines.join(" ");
}

/** One block per optional service: on/off, follow, cookies to leave alone. */
function renderServices(v) {
  const root = $("services");
  root.replaceChildren();
  for (const id of OPTIONAL_SERVICE_IDS) {
    const svc = SERVICES[id];
    const s = v.state.services[id].settings;
    const block = document.createElement("fieldset");
    block.className = "service";
    const legend = document.createElement("legend");
    legend.textContent = svc.label;
    const state = document.createElement("p");
    state.className = "hint";
    const n = v.state.services[id].accounts.length;
    const line = s.enabled ? cliLine(v, id, svc) : null;
    state.textContent = s.enabled
      ? `On: ${n} account${n === 1 ? "" : "s"} saved.${line ? ` ${line.text}` : ""}`
      : `Off.${n ? ` ${n} saved account${n === 1 ? " is" : "s are"} kept.` : ""}`;

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = s.enabled ? "ghost" : "primary";
    toggle.textContent = s.enabled ? `Turn ${svc.label} off` : `Turn ${svc.label} on`;
    toggle.addEventListener("click", () =>
      run(async () => {
        if (!s.enabled) {
          const granted = await chrome.permissions.request({ origins: svc.origins });
          if (!granted) throw new Error(`Chrome did not give Lockstep access to ${svc.site}.`);
        }
        const next = await send("setSettings", { settings: { services: { [id]: { enabled: !s.enabled } } } });
        // Off means off: hand the site access back too. Saved accounts stay.
        if (s.enabled) await chrome.permissions.remove({ origins: svc.origins }).catch(() => {});
        return next;
      })
    );

    const follow = document.createElement("label");
    follow.className = "check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = s.follow;
    box.disabled = !s.enabled;
    box.addEventListener("change", () =>
      run(() => send("setSettings", { settings: { services: { [id]: { follow: box.checked } } } }))
    );
    follow.append(box, ` Follow ${svc.cliName}: switch the browser when ${svc.cliName}'s sign-in changes`);

    const field = document.createElement("label");
    field.className = "field";
    field.textContent = "Cookie names to leave alone (one per line, prefix* allowed)";
    const area = document.createElement("textarea");
    area.rows = 3;
    area.spellcheck = false;
    area.value = s.exclude.join("\n");
    field.append(area);
    const save = document.createElement("button");
    save.type = "button";
    save.className = "ghost";
    save.textContent = "Save";
    save.addEventListener("click", () =>
      run(() =>
        send("setSettings", { settings: { services: { [id]: { exclude: area.value.split(/\r?\n/) } } } }).then(
          (nv) => ({ ...nv, note: `${svc.label} cookie exclusions saved.` })
        )
      )
    );

    const reverse = document.createElement("label");
    reverse.className = "check";
    const rbox = document.createElement("input");
    rbox.type = "checkbox";
    rbox.checked = s.reverseSync;
    rbox.disabled = !s.enabled;
    rbox.addEventListener("change", () =>
      run(() => send("setSettings", { settings: { services: { [id]: { reverseSync: rbox.checked } } } }))
    );
    const code = document.createElement("code");
    code.textContent = `firstchair auth use ${id === "chatgpt" ? "codex" : "grok"}`;
    reverse.append(rbox, " Also run ", code, ` when I switch in the browser (the account needs a First Chair login)`);

    const whole = document.createElement("label");
    whole.className = "check";
    const wbox = document.createElement("input");
    wbox.type = "checkbox";
    wbox.checked = s.wholeSite;
    wbox.disabled = !s.enabled;
    wbox.addEventListener("change", () =>
      run(() => send("setSettings", { settings: { services: { [id]: { wholeSite: wbox.checked } } } }))
    );
    whole.append(
      wbox,
      id === "chatgpt"
        ? " Also switch the OpenAI API dashboard and admin console (platform.openai.com, admin.openai.com)"
        : " Also switch the rest of x.ai (console.x.ai follows a Grok switch either way: it shares the x.ai sign-in)"
    );

    block.append(legend, state, toggle, follow, reverse, whole, field, save);
    root.append(block);
  }
}

function render(v) {
  view = v;
  renderAccounts(v);
  renderLock(v);
  renderSettings(v);
  renderServices(v);
  if (v.note) notify(v.note, true);
}

/* ------------------------------------------------------------- events --- */

$("add-account").addEventListener("click", () => run(() => act("addAccount")));
$("acct-service").addEventListener("change", () => {
  acctService = $("acct-service").value;
  if (view) renderAccounts(view);
});

$("lock-on").addEventListener("submit", (e) => {
  e.preventDefault();
  const a = $("lock-new").value;
  const b = $("lock-new2").value;
  $("lock-new").value = $("lock-new2").value = "";
  if (a !== b) return notify("The two passphrases differ.");
  notify("Encrypting…", true);
  run(() => send("enableLock", { passphrase: a }));
});

$("lock-change").addEventListener("submit", (e) => {
  e.preventDefault();
  const oldPassphrase = $("lock-old").value;
  const passphrase = $("lock-next").value;
  $("lock-old").value = $("lock-next").value = "";
  notify("Re-encrypting…", true);
  run(() => send("changePassphrase", { oldPassphrase, passphrase }));
});

$("lock-off").addEventListener("submit", (e) => {
  e.preventDefault();
  const passphrase = $("lock-off-pass").value;
  $("lock-off-pass").value = "";
  run(() => send("disableLock", { passphrase }));
});

$("lock-now").addEventListener("click", () => run(() => send("lockNow")));

$("unlock").addEventListener("submit", (e) => {
  e.preventDefault();
  const passphrase = $("unlock-pass").value;
  $("unlock-pass").value = "";
  run(() => send("unlock", { passphrase }));
});

$("export").addEventListener("submit", async (e) => {
  e.preventDefault();
  const passphrase = $("export-pass").value;
  $("export-pass").value = "";
  notify("Encrypting backup…", true);
  try {
    const { file, count } = await send("exportBackup", { passphrase });
    const url = URL.createObjectURL(new Blob([file], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `lockstep-accounts-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    notify(`Exported ${count} accounts, encrypted.`, true);
  } catch (err) {
    notify(err.message);
  }
});

$("import").addEventListener("submit", async (e) => {
  e.preventDefault();
  const file = $("import-file").files[0];
  const passphrase = $("import-pass").value;
  $("import-pass").value = "";
  if (!file) return notify("Choose a backup file first.");
  notify("Decrypting backup…", true);
  run(async () => send("importBackup", { text: await file.text(), passphrase }));
});

$("save-sync").addEventListener("click", () =>
  run(() =>
    send("setSettings", {
      settings: {
        bridgeEnabled: $("s-bridgeEnabled").checked,
        followCswap: $("s-followCswap").checked,
        restartCic: $("s-restartCic").checked,
        reverseSync: $("s-reverseSync").checked,
        cicExtensionId: $("s-cicExtensionId").value
      }
    }).then((v) => ({ ...v, note: "Sync settings saved." }))
  )
);

$("restart-cic").addEventListener("click", () => run(() => send("restartCic")));

$("save-cookies").addEventListener("click", () =>
  run(() =>
    send("setSettings", { settings: { exclude: $("s-exclude").value.split(/\r?\n/) } }).then((v) => ({
      ...v,
      note: "Cookie exclusions saved."
    }))
  )
);

// Keep the sync line and lock state fresh without wiping fields being edited.
chrome.storage.session.onChanged?.addListener(() => {
  if (!view) return;
  send("getState")
    .then((v) => {
      view = v;
      renderBridgeLine(v);
      renderLock(v);
    })
    .catch(() => {});
});

send("getState")
  .then((v) => {
    render(v);
    if (v.bridge?.connected) send("refreshCswap").then((nv) => render({ ...nv, note: null }));
  })
  .catch((err) => notify(err.message));

/* ------------------------------------------------------ sign-in history --- */

function eventLine(e) {
  const when = new Date(e.t).toLocaleString();
  const rest = Object.entries(e)
    .filter(([k, v]) => k !== "t" && k !== "kind" && v !== null && v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `${when}  ${e.kind}${rest ? "  " + rest : ""}`;
}

let eventText = "";
async function showEvents(type = "events") {
  const res = await send(type).catch(() => ({ events: [] }));
  eventText = (res.events || []).slice().reverse().map(eventLine).join("\n");
  $("events").textContent = eventText || "Nothing yet.";
}
$("events-refresh").addEventListener("click", () => showEvents());
$("events-clear").addEventListener("click", () => showEvents("clearEvents"));
$("events-copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText(eventText).catch(() => {});
  notify("Copied.", true);
});
showEvents();
