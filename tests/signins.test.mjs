/* Sign-ins the site ended, Google's One Tap, and the sign-in history. Run: node --test tests/*.test.mjs */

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
const SECRETS = ["SECRET-A1", "SECRET-A2", "SECRET-B1"];

// Sessions claude.ai has revoked: bootstrap answers 200 with "account": null, as the real one does.
const revoked = new Set();
globalThis.fetch = async (url) => {
  if (String(url).startsWith("https://raw.githubusercontent.com/")) {
    return { ok: true, json: async () => ({ version: "0.2.0" }) };
  }
  const key = [...chrome._jar.values()].find((c) => c.name === "sessionKey" && !c.partitionKey);
  if (!key || revoked.has(key.value)) {
    if (String(url).endsWith("/api/bootstrap")) return { ok: true, text: async () => JSON.stringify({ account: null, statsig: {} }) };
    return { ok: false, text: async () => "" };
  }
  const who = PEOPLE[key.value.match(/-([AB])/)?.[1]];
  return { ok: true, text: async () => JSON.stringify({ account: { email_address: who.email, full_name: who.name } }) };
};

const logged = [];
for (const level of ["log", "info", "warn", "error", "debug"]) {
  const orig = console[level];
  console[level] = (...args) => {
    logged.push(args.map(String).join(" "));
    if (process.env.CAS_TEST_VERBOSE) orig(...args);
  };
}

function login(who, value) {
  chrome._setLive("sessionKey", value);
  chrome._setLive("lastActiveOrg", PEOPLE[who].org, ".claude.ai", { httpOnly: false });
}
const live = (name) => [...chrome._jar.values()].find((c) => c.name === name)?.value;
const account = async (id) => (await message(chrome, "getState")).state.accounts.find((a) => a.id === id);
const events = async () => (await message(chrome, "events")).events;
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

await import("../background.js");
await settle(20);

const ids = {};

test("set up: two saved accounts", async () => {
  login("A", "SECRET-A1");
  ids.A = (await message(chrome, "addCurrent", { label: "A" })).state.activeId;
  await message(chrome, "addAccount");
  login("B", "SECRET-B1");
  ids.B = (await message(chrome, "addCurrent", { label: "B" })).state.activeId;
  assert.notEqual(ids.A, ids.B);
});

test("a saved login the site revoked is caught the moment it is restored", async () => {
  revoked.add("SECRET-A1"); // ended on the server while it sat saved
  const v = await message(chrome, "switchTo", { id: ids.A });
  const a = v.state.accounts.find((x) => x.id === ids.A);
  assert.equal(a.needsRelogin, true, "flagged at the switch, not at the next failure");
  assert.match(v.note, /expired/);
  const last = (await events()).filter((e) => e.kind === "switch").at(-1);
  assert.equal(last.result, "site rejected the saved login");
  assert.equal(last.to, "A");
});

test("switching away from a dead account doesn't mark it good again", async () => {
  await message(chrome, "switchTo", { id: ids.B });
  assert.equal((await account(ids.A)).needsRelogin, true, "still needs a sign-in");
  assert.ok((await events()).some((e) => e.kind === "dead-login-kept" && e.account === "A"));
  // And back again: still flagged, because it is still the same dead login.
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal((await account(ids.A)).needsRelogin, true);
});

test("Update refuses to save the dead login over the saved one", async () => {
  const res = await message(chrome, "refreshActive").catch((err) => err);
  assert.ok(res instanceof Error || res?.ok === false, "refused");
  assert.match(String(res?.message || res?.error), /ended this sign-in/);
});

test("Save refuses a login claude.ai says is signed out", async () => {
  const res = await message(chrome, "addCurrent", { label: "" }).catch((err) => err);
  assert.match(String(res?.message || res?.error), /signed out/);
});

test("signing in again through Add account clears the flag", async () => {
  await message(chrome, "addAccount");
  login("A", "SECRET-A2");
  await settle(3300); // auto-save after the login settles
  const a = await account(ids.A);
  assert.equal(a.needsRelogin, false);
  assert.equal(a.endedAt, undefined);
  await message(chrome, "switchTo", { id: ids.B });
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal(live("sessionKey"), "SECRET-A2");
  assert.equal((await account(ids.A)).needsRelogin, false, "the new login restores fine");
});

test("a user's own One Tap cooldown on claude.ai is kept through Add account and switches", async () => {
  const later = Date.now() + 90 * 86400_000;
  chrome._setLive("g_state", JSON.stringify({ i_l: 2, i_p: later }), "claude.ai", { httpOnly: false });
  await message(chrome, "addAccount");
  assert.equal(JSON.parse(live("g_state")).i_p, later, "a longer cooldown is never shortened");
  login("B", "SECRET-B1");
  await settle(3300);
  await message(chrome, "switchTo", { id: ids.A });
  assert.equal(JSON.parse(live("g_state")).i_p, later);
});

test("a damaged g_state is replaced, not trusted", async () => {
  chrome._setLive("g_state", "not json", "claude.ai", { httpOnly: false });
  await message(chrome, "switchTo", { id: ids.B });
  assert.ok(JSON.parse(live("g_state")).i_p > Date.now());
});

test("the sign-in history has names and causes, never a cookie value", async () => {
  const list = await events();
  const text = JSON.stringify(list);
  for (const s of SECRETS) assert.ok(!text.includes(s), `${s} in the history`);
  for (const kind of ["switch", "add-account", "saved", "dead-login-kept"]) {
    assert.ok(list.some((e) => e.kind === kind), `${kind} recorded`);
  }
  assert.ok(list.every((e) => Number.isFinite(e.t)));
  await message(chrome, "clearEvents");
  assert.deepEqual(await events(), []);
});

test("the history keeps only the newest entries", async () => {
  for (let i = 0; i < 170; i++) {
    await message(chrome, "switchTo", { id: i % 2 ? ids.A : ids.B });
  }
  const list = await events();
  assert.ok(list.length <= 300 && list.length >= 170);
});

test("stop the bridge's reconnect timer so the run can end", async () => {
  await message(chrome, "setSettings", { settings: { bridgeEnabled: false } });
});

test("no cookie value ever reached the console", () => {
  const all = logged.join("\n");
  for (const s of SECRETS) assert.ok(!all.includes(s), `${s} leaked to console`);
});

test("history entries read as sentences", async () => {
  const { eventSentence } = await import("../lib/ui.js");
  assert.equal(
    eventSentence({ kind: "switch", service: "claude", source: "cli", from: "Work", to: "Old trial", result: "site rejected the saved login" }),
    "Claude: switched from Work to Old trial (asked by the command line): site rejected the saved login"
  );
  assert.equal(
    eventSentence({ kind: "cli-moved", service: "chatgpt", cli: "Codex", to: "a@example.com", by: "First Chair (automatic)", reason: "work: active over 5h line" }),
    "Codex moved to a@example.com, by First Chair (automatic): work: active over 5h line"
  );
  assert.equal(eventSentence({ kind: "site-ended", service: "grok", account: "G", cause: "expired_overwrite" }), "Grok ended the sign-in of G (expired_overwrite)");
  assert.equal(eventSentence({ kind: "something-new", service: "claude", x: 1 }), "something-new  service=claude x=1");
});
