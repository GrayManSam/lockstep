/* End-to-end tests of background.js against the fake chrome APIs. Run: node --test tests/ */

import assert from "node:assert/strict";
import { test } from "node:test";
import { makeChrome, message } from "./fake-chrome.mjs";

const chrome = makeChrome();
globalThis.chrome = chrome;

// Synthetic people only.
const PEOPLE = {
  A: { email: "ada.tester@example.com", name: "Ada Tester", org: "org-aaaa" },
  B: { email: "bo.sample@example.org", name: "Bo Sample", org: "org-bbbb" }
};
const SECRETS = ["SECRET-A1", "SECRET-A2", "SECRET-B1", "SECRET-B2", "CF-SECRET"];

// claude.ai identity endpoint, answered from whichever sessionKey is live.
globalThis.fetch = async () => {
  const live = [...chrome._jar.values()].find((c) => c.name === "sessionKey");
  const who = live && (live.value.includes("-A") ? PEOPLE.A : PEOPLE.B);
  if (!who) return { ok: false, text: async () => "" };
  return {
    ok: true,
    text: async () => JSON.stringify({ account: { email_address: who.email, full_name: who.name } })
  };
};

// Capture console output: no cookie value may ever appear in it.
const logged = [];
for (const level of ["log", "info", "warn", "error", "debug"]) {
  const orig = console[level];
  console[level] = (...args) => {
    logged.push(args.map(String).join(" "));
    if (process.env.CAS_TEST_VERBOSE) orig(...args);
  };
}

function login(who, sessionValue) {
  chrome._setLive("sessionKey", sessionValue);
  chrome._setLive("lastActiveOrg", PEOPLE[who].org, ".claude.ai", { httpOnly: false });
  chrome._setLive("anthropic-device-id", `dev-${who}`, ".claude.ai", { sameSite: "no_restriction" });
  chrome._setLive("ajs_id", `ajs-${who}`, "claude.ai"); // host-only
}
const live = (name) => [...chrome._jar.values()].find((c) => c.name === name)?.value;
const stored = () => JSON.stringify(chrome.storage.local.data);

await import("../background.js");
await new Promise((r) => setTimeout(r, 20));

let ids = {};

test("saves the current session, excluding Cloudflare cookies", async () => {
  chrome._setLive("cf_clearance", "CF-SECRET");
  login("A", "SECRET-A1");
  const v = await message(chrome, "addCurrent", { label: "Work" });
  assert.equal(v.state.accounts.length, 1);
  const [a] = v.state.accounts;
  assert.equal(a.label, "Work");
  assert.equal(a.email, PEOPLE.A.email);
  assert.equal(a.orgUuid, PEOPLE.A.org);
  assert.equal(v.state.activeId, a.id);
  assert.ok(!("cookies" in a) && !("enc" in a), "popup never receives cookies");
  assert.ok(!stored().includes("CF-SECRET"), "cf_clearance is not captured");
  ids.A = a.id;
});

test("Add account keeps A, clears the jar (not Cloudflare), opens login", async () => {
  await chrome.storage.session.set({ cas_check: { id: ids.A, until: Date.now() + 20_000 } });
  const v = await message(chrome, "addAccount");
  chrome._events.onUpdated.forEach((fn) => fn(1, { url: "https://claude.ai/login" }, {}));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!v.state.accounts[0].needsRelogin);
  assert.ok(!chrome.storage.local.data.cmc_state.accounts[0].needsRelogin, "login page is not expiry");
  assert.equal(live("sessionKey"), undefined);
  assert.equal(live("cf_clearance"), "CF-SECRET");
  assert.equal(v.state.activeId, null);
  assert.equal(chrome._calls.tabsUpdated.at(-1).url, "https://claude.ai/login");

  login("B", "SECRET-B1");
  const after = await message(chrome, "getState");
  assert.equal(after.liveUnsaved, true, "new login is offered for saving");
  await new Promise((r) => setTimeout(r, 3300)); // auto-save after the login settles
  const saved = await message(chrome, "getState");
  assert.equal(saved.state.accounts.length, 2, "new login saved automatically");
  assert.equal(saved.adding, false);
  ids.B = saved.state.accounts.find((a) => a.email === PEOPLE.B.email).id;
  assert.equal(saved.state.accounts.find((a) => a.id === ids.B).label, PEOPLE.B.name);
});

test("switch restores every attribute and keeps a rotated sessionKey", async () => {
  chrome._setLive("sessionKey", "SECRET-B2"); // claude.ai rotated B's key
  const reloadsBefore = chrome._calls.reloads;
  const v = await message(chrome, "switchTo", { id: ids.A });
  assert.equal(v.state.activeId, ids.A);
  assert.equal(live("sessionKey"), "SECRET-A1");
  assert.equal(live("lastActiveOrg"), PEOPLE.A.org);
  assert.equal(live("cf_clearance"), "CF-SECRET");
  const device = [...chrome._jar.values()].find((c) => c.name === "anthropic-device-id");
  assert.equal(device.sameSite, "no_restriction");
  assert.equal(device.secure, true);
  const ajs = [...chrome._jar.values()].find((c) => c.name === "ajs_id");
  assert.equal(ajs.hostOnly, true, "host-only cookie stays host-only");
  assert.ok(chrome._calls.reloads > reloadsBefore, "claude.ai tabs reloaded");
  assert.deepEqual(chrome._calls.management.slice(-2), [
    ["fcoeoabgfenejglbffodgkkbkcdhcgfn", false],
    ["fcoeoabgfenejglbffodgkkbkcdhcgfn", true]
  ]);

  await message(chrome, "switchTo", { id: ids.B });
  assert.equal(live("sessionKey"), "SECRET-B2", "B's rotated key was saved before leaving");
});

test("a manual login to another account is never written into the active profile", async () => {
  // Browser is on B; user logs into A by hand. Switching must not overwrite B with A.
  login("A", "SECRET-A2");
  const v = await message(chrome, "getState");
  assert.equal(v.state.activeId, ids.A, "detected by organization");
  await message(chrome, "switchTo", { id: ids.B });
  assert.equal(live("sessionKey"), "SECRET-B2");
});

test("expired profile is flagged", async () => {
  const state = chrome.storage.local.data.cmc_state;
  const a = state.accounts.find((x) => x.id === ids.A);
  const saved = structuredClone(a.cookies);
  a.cookies = a.cookies.map((c) => (c.name === "sessionKey" ? { ...c, expirationDate: 1000 } : c));
  const v = await message(chrome, "switchTo", { id: ids.A });
  assert.equal(v.state.accounts.find((x) => x.id === ids.A).needsRelogin, true);
  assert.match(v.note, /expired/);
  chrome.storage.local.data.cmc_state.accounts.find((x) => x.id === ids.A).cookies = saved;
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal(live("sessionKey"), "SECRET-A2");
});

test("lock encrypts at rest; locked switch fails without touching the jar", async () => {
  await assert.rejects(message(chrome, "enableLock", { passphrase: "short" }), /at least 8/);
  await message(chrome, "enableLock", { passphrase: "correct horse battery" });
  for (const s of SECRETS) assert.ok(!stored().includes(s), `${s} not in storage`);

  await message(chrome, "lockNow");
  const before = live("sessionKey");
  await assert.rejects(message(chrome, "switchTo", { id: ids.B }), (e) => e.locked === true);
  assert.equal(live("sessionKey"), before, "jar untouched while locked");

  await assert.rejects(message(chrome, "unlock", { passphrase: "wrong passphrase" }), /Wrong passphrase/);
  assert.equal(chrome.storage.local.data.cmc_state.accounts.length, 2, "no data loss");

  await message(chrome, "unlock", { passphrase: "correct horse battery" });
  await message(chrome, "switchTo", { id: ids.B });
  assert.equal(live("sessionKey"), "SECRET-B2");
  for (const s of SECRETS) assert.ok(!stored().includes(s), `${s} still not in storage`);
});

test("change passphrase re-encrypts", async () => {
  await assert.rejects(
    message(chrome, "changePassphrase", { oldPassphrase: "nope nope nope", passphrase: "new passphrase 2" }),
    /Wrong passphrase/
  );
  await message(chrome, "changePassphrase", {
    oldPassphrase: "correct horse battery",
    passphrase: "new passphrase 2"
  });
  await message(chrome, "lockNow");
  await assert.rejects(message(chrome, "unlock", { passphrase: "correct horse battery" }), /Wrong/);
  await message(chrome, "unlock", { passphrase: "new passphrase 2" });
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal(live("sessionKey"), "SECRET-A2");
});

let backup;
test("export is encrypted; import restores all accounts", async () => {
  await assert.rejects(message(chrome, "exportBackup", { passphrase: "" }), /at least 8/);
  const { file, count } = await message(chrome, "exportBackup", { passphrase: "backup pass 123" });
  assert.equal(count, 2);
  for (const s of SECRETS) assert.ok(!file.includes(s));
  for (const p of Object.values(PEOPLE)) assert.ok(!file.includes(p.email), "metadata encrypted too");
  backup = file;

  await assert.rejects(
    message(chrome, "importBackup", { text: backup, passphrase: "wrong wrong" }),
    /Wrong passphrase/
  );
  await message(chrome, "remove", { id: ids.B });
  const v = await message(chrome, "importBackup", { text: backup, passphrase: "backup pass 123" });
  assert.match(v.note, /1 new, 1 updated/);
  assert.equal(v.state.accounts.length, 2);
  ids.B = v.state.accounts.find((a) => a.email === PEOPLE.B.email).id;
  await message(chrome, "switchTo", { id: ids.B });
  assert.equal(live("sessionKey"), "SECRET-B2");
});

test("turning the lock off decrypts back", async () => {
  await assert.rejects(message(chrome, "disableLock", { passphrase: "nope nope nope" }), /Wrong/);
  const v = await message(chrome, "disableLock", { passphrase: "new passphrase 2" });
  assert.equal(v.state.lockEnabled, false);
  assert.ok(stored().includes("SECRET-A2"), "plaintext again, as the user chose");
});

test("rename, recolor, reorder", async () => {
  await message(chrome, "edit", { id: ids.A, label: "  Personal 2 ", color: "#123456" });
  await assert.doesNotReject(message(chrome, "edit", { id: ids.A, color: "red;}" }));
  let v = await message(chrome, "getState");
  const a = v.state.accounts.find((x) => x.id === ids.A);
  assert.equal(a.label, "Personal 2");
  assert.equal(a.color, "#123456");
  v = await message(chrome, "reorder", { ids: [ids.B, ids.A] });
  assert.deepEqual(v.state.accounts.map((x) => x.id), [ids.B, ids.A]);
});

test("cswap bridge: browser follows cswap and restarts Claude in Chrome", async () => {
  chrome._nativeAvailable = true;
  await message(chrome, "setSettings", { settings: { bridgeEnabled: false } });
  await message(chrome, "setSettings", { settings: { bridgeEnabled: true } });
  const port = chrome._port();
  assert.ok(port, "connected");

  await message(chrome, "switchTo", { id: ids.B });
  const mgmtBefore = chrome._calls.management.length;
  port._emit({ type: "hello", version: "0.1.0", cswapFound: true });
  port._emit({ type: "active", number: 5, email: PEOPLE.A.email.toUpperCase(), orgUuid: PEOPLE.A.org });
  await new Promise((r) => setTimeout(r, 50));
  await message(chrome, "getState"); // waits behind the follow in the queue
  assert.equal(live("sessionKey"), "SECRET-A2", "browser followed cswap to A");
  assert.equal(chrome._calls.management.length, mgmtBefore + 2);
  assert.deepEqual(port.sent.at(-1), { cmd: "browser", email: PEOPLE.A.email });

  // Same account again: no switch, no restart.
  port._emit({ type: "active", number: 5, email: PEOPLE.A.email, orgUuid: PEOPLE.A.org });
  await new Promise((r) => setTimeout(r, 50));
  await message(chrome, "getState");
  assert.equal(chrome._calls.management.length, mgmtBefore + 2);
});

test("cswap bridge: an account with no browser profile is not switched", async () => {
  const port = chrome._port();
  port._emit({ type: "active", number: 7, email: "nobody@example.net" });
  await new Promise((r) => setTimeout(r, 50));
  const v = await message(chrome, "getState");
  assert.match(v.bridge.follow, /No browser session saved/);
  assert.equal(live("sessionKey"), "SECRET-A2");
});

test("reverse sync asks cswap to switch, and ignores the echo", async () => {
  await message(chrome, "setSettings", { settings: { reverseSync: true } });
  const port = chrome._port();
  const pending = message(chrome, "switchTo", { id: ids.B });
  await new Promise((r) => setTimeout(r, 50));
  const req = port.sent.find((m) => m.cmd === "switch");
  assert.deepEqual({ cmd: req.cmd, email: req.email }, { cmd: "switch", email: PEOPLE.B.email });
  port._emit({ type: "result", reqId: req.reqId, ok: true });
  const v = await pending;
  assert.match(v.note, /cswap switched/);
  // cswap reports the switch we caused; the browser stays on B.
  port._emit({ type: "active", number: 2, email: PEOPLE.B.email });
  await new Promise((r) => setTimeout(r, 50));
  await message(chrome, "getState");
  assert.equal(live("sessionKey"), "SECRET-B2");
});

test("keyboard shortcut cycles accounts", async () => {
  await message(chrome, "setSettings", { settings: { reverseSync: false } });
  chrome._events.onCommand.forEach((fn) => fn("next-account"));
  await new Promise((r) => setTimeout(r, 50));
  const v = await message(chrome, "getState");
  assert.equal(v.state.activeId, ids.A);
});

const settle = () => new Promise((r) => setTimeout(r, 60));

test("badge shows ≠ when the browser is behind cswap; Sync catches up", async () => {
  await message(chrome, "setSettings", { settings: { followCswap: false } });
  const port = chrome._port();
  port._emit({ type: "active", number: 2, email: PEOPLE.B.email });
  await settle();
  await message(chrome, "setSettings", { settings: { followCswap: true } }); // shows the gap, no switch
  await message(chrome, "getState");
  assert.equal(live("sessionKey"), "SECRET-A2", "turning follow on alone doesn't switch");
  assert.equal(chrome._badge, "≠");
  const v = await message(chrome, "followNow");
  assert.equal(live("sessionKey"), "SECRET-B2");
  assert.match(v.note, /Switched to/);
  assert.equal(chrome._badge, "BS", "back to the account's initials");
});

test("locked and behind shows a lock; unlocking follows by itself", async () => {
  await message(chrome, "enableLock", { passphrase: "badge test pass" });
  await message(chrome, "lockNow");
  chrome._port()._emit({ type: "active", number: 1, email: PEOPLE.A.email, orgUuid: PEOPLE.A.org });
  await settle();
  await message(chrome, "getState");
  assert.equal(live("sessionKey"), "SECRET-B2", "can't follow while locked");
  assert.equal(chrome._badge, "🔒");
  await assert.rejects(message(chrome, "followNow"), (e) => e.locked === true);

  await message(chrome, "unlock", { passphrase: "badge test pass" });
  await settle();
  await message(chrome, "getState");
  assert.equal(live("sessionKey"), "SECRET-A2", "caught up after unlock");
  assert.equal(chrome._badge, "P2");
});

test("Sync explains an account with no saved session", async () => {
  chrome._port()._emit({ type: "active", number: 9, email: "nobody@example.net" });
  await settle();
  await assert.rejects(message(chrome, "followNow"), /No browser session saved for nobody@example.net/);
  await message(chrome, "disableLock", { passphrase: "badge test pass" });
});

test("messages from web pages are ignored", () => {
  const res = chrome._events.onMessage({ type: "getState" }, { id: "other", url: "https://evil.example/" }, () => {
    throw new Error("must not answer");
  });
  assert.equal(res, false);
});

test("no cookie value ever reached the console", () => {
  const all = logged.join("\n");
  for (const s of SECRETS) assert.ok(!all.includes(s), `${s} leaked to console`);
  assert.ok(logged.some((l) => l.includes("sessionKey@")), "cookie names are logged");
});
