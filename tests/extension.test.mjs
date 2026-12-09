/* End-to-end tests of background.js against the fake chrome APIs. Run: node --test tests/*.test.mjs */

import assert from "node:assert/strict";
import { test } from "node:test";
import { external, makeChrome, message } from "./fake-chrome.mjs";
import { deriveKeyBytes, encryptJson, importAesKey, randomBytes, toB64 } from "../lib/crypto.js";

const chrome = makeChrome();
globalThis.chrome = chrome;

// Synthetic people only.
const PEOPLE = {
  A: { email: "ada.tester@example.com", name: "Ada Tester", org: "org-aaaa" },
  B: { email: "bo.sample@example.org", name: "Bo Sample", org: "org-bbbb" },
  C: { email: "cy.example@example.com", name: "Cy Example", org: "org-aaaa" } // A's teammate
};
const SECRETS = ["SECRET-A1", "SECRET-A2", "SECRET-A3", "SECRET-B1", "SECRET-B2", "SECRET-C1", "CF-SECRET"];

// claude.ai identity endpoint, answered from whichever sessionKey is live.
globalThis.fetch = async (url) => {
  if (String(url).startsWith("https://raw.githubusercontent.com/")) {
    return { ok: true, json: async () => ({ version: globalThis.__latestOnGitHub || "0.2.0" }) };
  }
  const live = [...chrome._jar.values()].find((c) => c.name === "sessionKey");
  const who = live && PEOPLE[live.value.match(/-([ABC])/)?.[1]];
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
  const gState = [...chrome._jar.values()].find((c) => c.name === "g_state");
  assert.ok(gState && gState.domain === "claude.ai" && !gState.httpOnly, "One Tap cooldown set on claude.ai");
  assert.ok(JSON.parse(gState.value).i_p > Date.now() + 86400_000, "Google's prompt stays hidden");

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

test("Google's One Tap cooldown stays with the browser: never saved, cleared or restored", async () => {
  const before = live("g_state");
  assert.ok(before);
  assert.ok(!stored().includes("i_p"), "g_state is not in any saved profile");
  await message(chrome, "switchTo", { id: ids.A });
  const after = JSON.parse(live("g_state"));
  assert.ok(after.i_p >= JSON.parse(before).i_p, "a switch keeps (or extends) the cooldown");
  await message(chrome, "switchTo", { id: ids.B });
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

test("a saved expiry date in the past doesn't end a sign-in: claude.ai decides", async () => {
  const state = chrome.storage.local.data.cmc_state;
  const a = state.accounts.find((x) => x.id === ids.A);
  const saved = structuredClone(a.cookies);
  a.cookies = a.cookies.map((c) => (c.name === "sessionKey" ? { ...c, expirationDate: 1000 } : c));
  let v = await message(chrome, "switchTo", { id: ids.A });
  assert.equal(live("sessionKey"), "SECRET-A2", "restored with a grace period, not dropped by the browser");
  const restored = [...chrome._jar.values()].find((c) => c.name === "sessionKey");
  assert.ok(restored.expirationDate > Date.now() / 1000 + 6 * 86400);
  assert.equal(v.state.accounts.find((x) => x.id === ids.A).needsRelogin, false);
  assert.doesNotMatch(v.note, /expired/);

  // claude.ai really has ended it: it deletes the cookie, and only then is it flagged.
  const cookie = structuredClone(restored);
  for (const [k, c] of chrome._jar) if (c.name === "sessionKey") chrome._jar.delete(k);
  chrome._events.onCookie.forEach((fn) => fn({ cookie, removed: true, cause: "expired_overwrite" }));
  await new Promise((r) => setTimeout(r, 650));
  v = await message(chrome, "getState");
  assert.equal(v.state.accounts.find((x) => x.id === ids.A).needsRelogin, true);

  const fixed = chrome.storage.local.data.cmc_state.accounts.find((x) => x.id === ids.A);
  fixed.cookies = saved;
  fixed.needsRelogin = false;
  delete fixed.endedAt;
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

test("a login in progress is not wiped by a cswap event; a logged-out browser is not in sync", async () => {
  const port = chrome._port();
  await message(chrome, "addAccount"); // jar cleared, waiting for a login
  port._emit({ type: "active", number: 1, email: PEOPLE.A.email, orgUuid: PEOPLE.A.org });
  await settle();
  let v = await message(chrome, "getState");
  assert.equal(live("sessionKey"), undefined, "nothing restored over the login page");
  assert.match(v.bridge.follow, /Paused while you add/);
  assert.equal(chrome._badge, "≠", "logged out is not in step with Claude Code");
  const { syncLine } = await import("../lib/ui.js");
  assert.match(syncLine(v).text, /Browser: logged out ⚠ not in sync/);

  // An add abandoned long ago no longer holds the follow back.
  await chrome.storage.session.set({ cas_adding: { since: Date.now() - 16 * 60_000 } });
  port._emit({ type: "active", number: 2, email: PEOPLE.B.email, orgUuid: PEOPLE.B.org });
  await settle();
  await message(chrome, "getState");
  assert.equal(live("sessionKey"), "SECRET-B2", "followed after the pause ran out");
  await message(chrome, "addAccount");

  // Sync still works on request, and ends the add.
  v = await message(chrome, "followNow");
  assert.equal(live("sessionKey"), "SECRET-B2", "Claude Code is on B now");
  assert.match(syncLine(v).text, /✓$/);
});

test("a teammate's login in the same organization never overwrites the profile", async () => {
  await message(chrome, "setSettings", { settings: { followCswap: false } });
  await message(chrome, "switchTo", { id: ids.A });
  // Someone logs in to C by hand. C shares A's Team, so lastActiveOrg can't tell them apart.
  chrome._setLive("sessionKey", "SECRET-C1");
  await message(chrome, "switchTo", { id: ids.B });
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal(live("sessionKey"), "SECRET-A2", "A still holds A's session, not C's");
  await assert.rejects(
    (async () => {
      chrome._setLive("sessionKey", "SECRET-C1");
      return message(chrome, "refreshActive");
    })(),
    /not on/
  );
  await message(chrome, "switchTo", { id: ids.A });
  await message(chrome, "setSettings", { settings: { followCswap: true } });
});

async function backupWith(payload, kdf = {}) {
  const salt = randomBytes(16);
  const iterations = 600_000;
  const key = await importAesKey(await deriveKeyBytes("backup pass 123", salt, iterations));
  return JSON.stringify({
    format: "claude-account-switcher-backup",
    version: 1,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: toB64(salt), ...kdf },
    ...(await encryptJson(key, payload))
  });
}

test("import refuses damaged key settings and cleans what it keeps", async () => {
  const pass = "backup pass 123";
  for (const kdf of [{ iterations: 2_000_000_000 }, { iterations: 1000 }, { iterations: "600000" }, { salt: 5 }]) {
    await assert.rejects(message(chrome, "importBackup", { text: await backupWith({ accounts: [] }, kdf), passphrase: pass }));
  }
  await assert.rejects(message(chrome, "importBackup", { text: "{", passphrase: pass }), /not a backup/);

  const before = (await message(chrome, "getState")).state.accounts.length;
  const text = await backupWith({
    accounts: [
      null,
      "junk",
      { label: "x".repeat(500), email: "dee.sample@example.net", color: "red;background:url(x)", cookies: "nope", enc: { iv: "a", ct: "b" } }
    ]
  });
  const v = await message(chrome, "importBackup", { text, passphrase: pass });
  assert.match(v.note, /1 new, 0 updated/);
  const d = v.state.accounts.find((a) => a.email === "dee.sample@example.net");
  assert.equal(d.label.length, 60);
  assert.match(d.color, /^#[0-9a-f]{6}$/i);
  assert.equal(d.cookieCount, 0);
  assert.equal(v.state.accounts.length, before + 1);
  await message(chrome, "remove", { id: d.id });
});

test("when the bridge goes away, a waiting request fails at once and its last status is not followed", async (t) => {
  t.after(() => message(chrome, "setSettings", { settings: { bridgeEnabled: false } })); // stop retrying, pass or fail
  await message(chrome, "setSettings", { settings: { followCswap: false, reverseSync: true } });
  const port = chrome._port();
  port._emit({ type: "active", number: 2, email: PEOPLE.B.email, orgUuid: PEOPLE.B.org });
  await settle();

  const started = Date.now();
  const pending = message(chrome, "switchTo", { id: ids.B });
  await settle();
  chrome._nativeAvailable = false; // the host is gone for good
  port._drop();
  const v = await pending;
  assert.ok(Date.now() - started < 5000, "did not wait for the 30-second timeout");
  assert.match(v.note, /cswap: cswap bridge disconnected/);

  await message(chrome, "switchTo", { id: ids.A });
  await message(chrome, "setSettings", { settings: { followCswap: true, reverseSync: false } });
  await assert.rejects(message(chrome, "followNow"), /not connected/);
  assert.equal(live("sessionKey"), "SECRET-A2", "did not follow a dead bridge's last account");
  assert.notEqual(chrome._badge, "≠");
});

test("the exclusion list can't remove the login itself", async () => {
  for (const exclude of [["sessionKey"], ["*"], ["session*"], ["lastActive*"]]) {
    await assert.rejects(message(chrome, "setSettings", { settings: { exclude } }), /can't be excluded/);
  }
  const v = await message(chrome, "setSettings", { settings: { exclude: ["cf_*", " __cf_bm ", ""] } });
  assert.deepEqual(v.state.settings.exclude, ["cf_*", "__cf_bm"]);
});

test("logging out on claude.ai flags the saved sign-in at once; Lockstep's own switches and renewals don't", async () => {
  const emit = (cause) => {
    const cookie = [...chrome._jar.values()].find((c) => c.name === "sessionKey");
    for (const [k, c] of chrome._jar) if (c.name === "sessionKey") chrome._jar.delete(k);
    chrome._events.onCookie.forEach((fn) => fn({ cookie, removed: true, cause }));
  };
  const flagged = async () => {
    await new Promise((r) => setTimeout(r, 650));
    const v = await message(chrome, "getState");
    return v.state.accounts.find((a) => a.id === v.state.activeId)?.needsRelogin;
  };
  await message(chrome, "switchTo", { id: ids.A });

  emit("explicit"); // an extension (ours) cleared it
  assert.equal(await flagged(), false);
  await message(chrome, "switchTo", { id: ids.A });

  emit("overwrite"); // claude.ai renewed it...
  chrome._setLive("sessionKey", "SECRET-A2"); // ...and the new one arrives
  assert.equal(await flagged(), false);

  emit("expired_overwrite"); // Log out on claude.ai
  assert.equal(await flagged(), true);
  assert.equal(chrome._badge, "!");
  await message(chrome, "switchTo", { id: ids.B });
  const back = await message(chrome, "switchTo", { id: ids.A });
  assert.match(back.note, /expired: use Add account/, "still flagged after switching back");

  // Signing in again clears it.
  login("A", "SECRET-A3");
  await message(chrome, "addCurrent", { label: "" });
  assert.equal(await flagged(), false);
  await message(chrome, "switchTo", { id: ids.B });
});

// Wait for the renewal saver (3 s settle) and anything queued behind it.
const afterRenewal = async () => {
  await new Promise((r) => setTimeout(r, 3300));
  await message(chrome, "getState");
};

test("a session claude.ai renews is saved at once, so switching back later still works", async () => {
  await message(chrome, "switchTo", { id: ids.A });
  const before = live("sessionKey");
  chrome._setLive("sessionKey", "SECRET-A4"); // claude.ai renews A's session; the old value stops working
  await afterRenewal();
  // The browser loses it without going through Lockstep (closed, cookies cleared):
  // no snapshot on leaving can save it now, so only the immediate save keeps A alive.
  for (const [k, c] of chrome._jar) if (c.name === "sessionKey") chrome._jar.delete(k);
  await message(chrome, "switchTo", { id: ids.B });
  await message(chrome, "switchTo", { id: ids.A });
  assert.notEqual(before, "SECRET-A4");
  assert.equal(live("sessionKey"), "SECRET-A4");
  const a = (await message(chrome, "getState")).state.accounts.find((x) => x.id === ids.A);
  assert.equal(a.needsRelogin, false);
});

test("changing organization inside claude.ai doesn't stop the renewed session being saved", async () => {
  await message(chrome, "switchTo", { id: ids.A });
  chrome._setLive("lastActiveOrg", "org-zzzz", ".claude.ai", { httpOnly: false }); // A's other org
  chrome._setLive("sessionKey", "SECRET-A5"); // renewed
  await message(chrome, "switchTo", { id: ids.B }); // leaving at once: the snapshot on leave must take it
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal(live("sessionKey"), "SECRET-A5");
  assert.equal(live("lastActiveOrg"), "org-zzzz");
  chrome._setLive("lastActiveOrg", PEOPLE.A.org, ".claude.ai", { httpOnly: false });
  await afterRenewal();
});

test("a renewal that lands after a switch goes back to its own account, and the browser keeps the new one", async () => {
  await message(chrome, "switchTo", { id: ids.A });
  await message(chrome, "switchTo", { id: ids.B });
  const bKey = live("sessionKey");
  // A reply to a tab still loading as A sets A's renewed sessionKey over B's.
  chrome._setLive("sessionKey", "SECRET-A6");
  await afterRenewal();
  assert.equal(live("sessionKey"), bKey, "B's own session is back");
  const v = await message(chrome, "getState");
  assert.equal(v.state.activeId, ids.B);
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal(live("sessionKey"), "SECRET-A6", "A kept its renewal");
  await message(chrome, "switchTo", { id: ids.B });
  assert.equal(live("sessionKey"), bKey, "B was never overwritten with A's key");
});

test("cswap moving several times in a row switches the browser once, to where it settles", async () => {
  chrome._nativeAvailable = true;
  await message(chrome, "setSettings", { settings: { bridgeEnabled: false, reverseSync: false } });
  await message(chrome, "setSettings", { settings: { bridgeEnabled: true, followCswap: true } });
  const port = chrome._port();
  port._emit({ type: "hello", version: "0.1.0", cswapFound: true });
  await message(chrome, "switchTo", { id: ids.B });
  port._emit({ type: "active", number: 9, email: PEOPLE.B.email, orgUuid: PEOPLE.B.org });
  await new Promise((r) => setTimeout(r, 50));
  await message(chrome, "getState");
  const restores = () => logged.filter((line) => line.includes("[Lockstep] restored")).length;
  const before = restores();
  port._emit({ type: "active", number: 5, email: PEOPLE.A.email, orgUuid: PEOPLE.A.org });
  port._emit({ type: "active", number: 9, email: PEOPLE.B.email, orgUuid: PEOPLE.B.org });
  port._emit({ type: "active", number: 5, email: PEOPLE.A.email, orgUuid: PEOPLE.A.org });
  await new Promise((r) => setTimeout(r, 100));
  await message(chrome, "getState");
  assert.equal(restores() - before, 1, "one switch, not three");
  assert.equal((await message(chrome, "getState")).state.activeId, ids.A);
});

const GITHUB_ID = "gnchncfdfflcghlhhccjdlgjkmjfgcba";

test("only another Lockstep copy may ask for the saved accounts", async () => {
  assert.equal(await external(chrome, "abcdefghijklmnopabcdefghijklmnop", { type: "lockstep:handover" }), "refused");
  const count = await external(chrome, GITHUB_ID, { type: "lockstep:count" });
  assert.equal(count.ok, true);
  assert.ok(count.count >= 2);
});

test("a new copy takes the other copy's accounts, lock included, and the old one stands down", async () => {
  await message(chrome, "enableLock", { passphrase: "handover pass 1" });
  // This copy plays the old one first: hand over, then get told it's done.
  const { state: old } = await external(chrome, GITHUB_ID, { type: "lockstep:handover" });
  assert.ok(old.lock && old.accounts.every((a) => a.enc && !a.cookies), "handed over still encrypted");
  for (const s of SECRETS) assert.ok(!JSON.stringify(old).includes(s));
  await external(chrome, GITHUB_ID, { type: "lockstep:handed-over" });
  let v = await message(chrome, "getState");
  assert.equal(v.handedOver.to, GITHUB_ID);
  assert.equal(v.state.settings.bridgeEnabled, false, "stopped syncing");
  assert.equal(chrome._badge, "OLD");
  await message(chrome, "removeSelf");
  assert.equal(chrome._calls.uninstallSelf, 1, "removal goes through Chrome's own confirm dialog");

  // Now play the new copy: empty, with the old one installed next to it.
  await chrome.storage.local.remove("cmc_state");
  await message(chrome, "lockNow");
  chrome._installed = { [GITHUB_ID]: { version: "0.1.0", installType: "development" } };
  const told = [];
  chrome._otherCopy = async (id, msg) => {
    told.push(msg.type);
    if (msg.type === "lockstep:count") return { ok: true, count: old.accounts.length };
    if (msg.type === "lockstep:handover") return { ok: true, state: old };
    return { ok: true };
  };
  const { copies } = await message(chrome, "otherCopies");
  assert.deepEqual(copies.map((c) => [c.id, c.accounts]), [[GITHUB_ID, old.accounts.length]]);
  v = await message(chrome, "takeOver");
  assert.match(v.note, /Copied \d+ accounts.*same passphrase/);
  assert.equal(v.handedOver, null);
  assert.equal(v.state.settings.bridgeEnabled, true);
  assert.deepEqual(told.slice(-2), ["lockstep:handover", "lockstep:handed-over"]);
  await assert.rejects(message(chrome, "switchTo", { id: ids.A }), (e) => e.locked, "locked until the same passphrase");
  await message(chrome, "unlock", { passphrase: "handover pass 1" });
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal(live("sessionKey"), "SECRET-A6", "A's latest renewal came along");
  await assert.rejects(message(chrome, "takeOver"), /already has saved accounts/);

  chrome._otherCopy = null;
  chrome._installed = null;
  await message(chrome, "disableLock", { passphrase: "handover pass 1" });
  await message(chrome, "setSettings", { settings: { bridgeEnabled: false } });
});

test("a GitHub copy says when a newer version is out; a store copy never asks", async () => {
  globalThis.__latestOnGitHub = "0.3.0";
  let v = await message(chrome, "getState");
  assert.equal(v.update, null, "store install: no check");
  chrome._installType = "development";
  await chrome.storage.local.remove("lockstep_update");
  v = await message(chrome, "getState");
  assert.deepEqual(v.update, { latest: "0.3.0", current: "0.2.0" });
  globalThis.__latestOnGitHub = "0.2.0";
  await chrome.storage.local.remove("lockstep_update");
  v = await message(chrome, "getState");
  assert.equal(v.update, null, "up to date");
  chrome._installType = undefined;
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
