/* ChatGPT and Grok tabs, end to end against the fake chrome APIs. Run: node --test tests/*.test.mjs */

import assert from "node:assert/strict";
import { test } from "node:test";
import { makeChrome, message } from "./fake-chrome.mjs";
import { SERVICES } from "../lib/services.js";
import { cliLine } from "../lib/ui.js";

const chrome = makeChrome();
globalThis.chrome = chrome;

// Synthetic people only.
const PEOPLE = {
  C: { email: "cleo.sample@example.com", name: "Cleo Sample", ws: "ws-cccc" },
  D: { email: "dev.tester@example.org", name: "Dev Tester", ws: "ws-dddd" },
  G: { email: "gus.example@example.net", name: "Gus" },
  H: { email: "hal.example@example.net", name: "Hal" },
  K: { email: "kim.claude@example.com", name: "Kim Claude", org: "org-kkkk" }
};
const SECRETS = ["GPT-C-0", "GPT-C-1", "GPT-D-0", "GPT-D-1", "GROK-G", "GROK-H", "CLAUDE-K", "ACCESS-TOKEN"];

const jarValue = (name, domain) =>
  [...chrome._jar.values()].find((c) => c.name === name && (!domain || c.domain === domain))?.value;

// People whose ChatGPT session the site has ended: NextAuth then answers {}.
const deadGpt = new Set();
// Each site answers "who is this?" from whichever login cookie is live.
globalThis.fetch = async (url) => {
  const u = String(url);
  const reply = (body) => ({ ok: true, text: async () => JSON.stringify(body), json: async () => body });
  if (u.startsWith("https://chatgpt.com/api/auth/session")) {
    const token = jarValue("__Secure-next-auth.session-token.0");
    const letter = token?.match(/GPT-([CD])/)?.[1];
    const who = deadGpt.has(letter) ? null : PEOPLE[letter];
    // The real endpoint also returns an access token: it must never be stored.
    const ws = jarValue("_account", "chatgpt.com") || who?.ws;
    return who ? reply({ user: who, account: ws ? { id: ws } : undefined, accessToken: "ACCESS-TOKEN" }) : reply({});
  }
  if (u.startsWith("https://grok.com/rest/auth/get-user")) {
    const who = PEOPLE[jarValue("sso", ".grok.com")?.match(/GROK-([GH])/)?.[1]];
    return who ? reply({ email: who.email, givenName: who.name }) : { ok: false, text: async () => "" };
  }
  if (u.startsWith("https://claude.ai/")) {
    const who = jarValue("sessionKey") ? PEOPLE.K : null;
    return who
      ? reply({ account: { email_address: who.email, full_name: who.name } })
      : { ok: false, text: async () => "" };
  }
  return { ok: false, text: async () => "" };
};

const logged = [];
for (const level of ["log", "info", "warn", "error", "debug"]) {
  const orig = console[level];
  console[level] = (...args) => {
    logged.push(args.map(String).join(" "));
    if (process.env.CAS_TEST_VERBOSE) orig(...args);
  };
}

function gptLogin(who, n = 1) {
  chrome._setLive("__Secure-next-auth.session-token.0", `GPT-${who}-0-${n}`, ".chatgpt.com");
  chrome._setLive("__Secure-next-auth.session-token.1", `GPT-${who}-1-${n}`, ".chatgpt.com");
  chrome._setLive("_account", PEOPLE[who].ws, "chatgpt.com", { httpOnly: false });
  chrome._setLive("oai-did", `did-${who}`, ".openai.com"); // openai.com-wide device id: left alone
  chrome._setLive("login-hint", `hint-${who}`, "auth.openai.com"); // the login page's own cookie: moves
}
function grokLogin(who) {
  chrome._setLive("sso", `GROK-${who}`, ".grok.com");
  chrome._setLive("sso-rw", `GROK-${who}-rw`, ".grok.com");
  chrome._setLive("sso", `GROK-${who}-x`, ".x.ai");
  chrome._setLive("WorkosCursorSessionToken", `GROK-${who}-build`, "grok.com"); // Grok Build web
  chrome._setLive("acct", `GROK-${who}-acct`, "accounts.x.ai"); // the login page
}
const stored = () => JSON.stringify(chrome.storage.local.data);
await import("../background.js");
const ids = {};
const turnOn = (svc, extra = {}) =>
  message(chrome, "setSettings", { settings: { services: { [svc]: { enabled: true, ...extra } } } });

test("ChatGPT and Grok stay off until Chrome grants their site", async () => {
  chrome._setLive("sessionKey", "CLAUDE-K");
  chrome._setLive("cf_clearance", "CF", ".chatgpt.com");
  let v = await message(chrome, "getState");
  assert.deepEqual(Object.keys(v.live), ["claude"], "only Claude is read");
  assert.equal(v.state.services.chatgpt.settings.enabled, false);
  await assert.rejects(message(chrome, "addCurrent", { service: "chatgpt" }), /Turn on the ChatGPT tab/);
  await assert.rejects(turnOn("chatgpt"), /has not given Lockstep access to chatgpt.com/);
  await assert.rejects(message(chrome, "addCurrent", { service: "bing" }), /Unknown service/);

  chrome._grant(SERVICES.chatgpt.origins);
  v = await turnOn("chatgpt", { follow: false }); // off here, so the bridge test can turn it on
  assert.equal(v.state.services.chatgpt.settings.enabled, true);
  assert.deepEqual(v.state.services.chatgpt.settings.exclude, ["cf_clearance", "__cf_bm", "_cfuvid"]);
  assert.deepEqual(Object.keys(v.live), ["claude", "chatgpt"]);
  assert.equal(v.live.chatgpt.loggedIn, false);
});

test("saves a ChatGPT login, split session token and all, and leaves Claude alone", async () => {
  await message(chrome, "addCurrent", { label: "" }); // Claude, for contrast
  gptLogin("C");
  let v = await message(chrome, "getState");
  assert.equal(v.live.chatgpt.liveUnsaved, true);
  v = await message(chrome, "addCurrent", { service: "chatgpt", label: "" });
  const [c] = v.state.services.chatgpt.accounts;
  assert.equal(c.email, PEOPLE.C.email);
  assert.equal(c.label, PEOPLE.C.name);
  assert.equal(c.orgUuid, PEOPLE.C.ws, "the workspace cookie is recorded");
  assert.equal(c.cookieCount, 4, "chatgpt.com and auth.openai.com cookies, not cf_clearance or oai-did");
  assert.equal(v.state.accounts.length, 1, "Claude's list is separate");
  assert.equal(v.state.accounts[0].email, PEOPLE.K.email);
  assert.ok(!stored().includes("ACCESS-TOKEN"), "the session endpoint's token is never kept");
  ids.C = c.id;
});

test("Add account for ChatGPT clears only ChatGPT's jar and auto-saves the next login", async () => {
  const v = await message(chrome, "addAccount", { service: "chatgpt" });
  assert.equal(v.addingService, "chatgpt");
  assert.equal(v.adding, false, "Claude is not adding");
  assert.equal(chrome._calls.tabsUpdated.at(-1).url, "https://chatgpt.com/auth/login");
  assert.equal(jarValue("__Secure-next-auth.session-token.0"), undefined);
  assert.equal(jarValue("cf_clearance", ".chatgpt.com"), "CF", "Cloudflare stays");
  assert.equal(jarValue("sessionKey"), "CLAUDE-K", "Claude is untouched");

  gptLogin("D");
  await new Promise((r) => setTimeout(r, 3300));
  const after = await message(chrome, "getState");
  assert.equal(after.state.services.chatgpt.accounts.length, 2);
  assert.equal(after.addingService, null);
  ids.D = after.state.services.chatgpt.accounts.find((a) => a.email === PEOPLE.D.email).id;
});

test("switching ChatGPT accounts swaps every chunk and never touches claude.ai", async () => {
  gptLogin("D", 2); // chatgpt.com rotated D's token
  const reloads = chrome._calls.management.length;
  let v = await message(chrome, "switchTo", { service: "chatgpt", id: ids.C });
  assert.equal(v.state.services.chatgpt.activeId, ids.C);
  assert.equal(jarValue("__Secure-next-auth.session-token.0"), "GPT-C-0-1");
  assert.equal(jarValue("__Secure-next-auth.session-token.1"), "GPT-C-1-1");
  assert.equal(jarValue("login-hint"), "hint-C", "the login page's cookie moved with ChatGPT");
  assert.equal(jarValue("sessionKey"), "CLAUDE-K");
  assert.equal(chrome._calls.management.length, reloads, "Claude in Chrome is not restarted");

  v = await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
  assert.equal(jarValue("__Secure-next-auth.session-token.0"), "GPT-D-0-2", "the rotated token was kept");
  assert.equal(v.live.chatgpt.liveUnsaved, false);
});

test("a ChatGPT switch leaves the API dashboard and admin console signed in, unless asked", async () => {
  chrome._setLive("__session", "PLATFORM-KEEP", "platform.openai.com");
  chrome._setLive("oai-access-token", "ADMIN-KEEP", "admin.openai.com");
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.C });
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
  assert.equal(jarValue("__session"), "PLATFORM-KEEP");
  assert.equal(jarValue("oai-access-token"), "ADMIN-KEEP");
  assert.equal(jarValue("oai-did"), "did-D", "the device id is whatever the site last set");
  let v = await message(chrome, "getState");
  assert.ok(!stored().includes("PLATFORM-KEEP"), "the dashboard login is never saved");

  // Whole site: the dashboards are part of the account from now on.
  v = await turnOn("chatgpt", { wholeSite: true });
  assert.equal(v.state.services.chatgpt.settings.wholeSite, true);
  await message(chrome, "refreshActive", { service: "chatgpt" });
  assert.ok(stored().includes("PLATFORM-KEEP"));
  await turnOn("chatgpt", { wholeSite: false });
  await message(chrome, "refreshActive", { service: "chatgpt" });
  assert.ok(!stored().includes("PLATFORM-KEEP"), "narrowed again on the next save");
  for (const [k, c] of chrome._jar) if (/KEEP/.test(c.value)) chrome._jar.delete(k);
});

test("Grok: grok.com, x.ai and Grok Build web cookies travel together", async () => {
  chrome._grant(SERVICES.grok.origins);
  const on = await turnOn("grok");
  assert.equal(on.state.services.grok.settings.follow, true, "follow is on by default");
  grokLogin("G");
  let v = await message(chrome, "addCurrent", { service: "grok", label: "Grok main" });
  const [g] = v.state.services.grok.accounts;
  assert.equal(g.label, "Grok main");
  assert.equal(g.email, PEOPLE.G.email);
  ids.G = g.id;

  await message(chrome, "addAccount", { service: "grok" });
  assert.equal(chrome._calls.tabsUpdated.at(-1).url, SERVICES.grok.login);
  assert.equal(jarValue("sso", ".x.ai"), undefined, "x.ai sign-in cleared too");
  grokLogin("H");
  v = await message(chrome, "addCurrent", { service: "grok", label: "" });
  ids.H = v.state.services.grok.accounts.find((a) => a.email === PEOPLE.H.email).id;

  await message(chrome, "switchTo", { service: "grok", id: ids.G });
  assert.equal(jarValue("sso", ".grok.com"), "GROK-G");
  assert.equal(jarValue("sso", ".x.ai"), "GROK-G-x");
  assert.equal(jarValue("WorkosCursorSessionToken"), "GROK-G-build");
  assert.equal(jarValue("acct"), "GROK-G-acct");
  assert.equal(jarValue("__Secure-next-auth.session-token.0"), "GPT-D-0-2", "ChatGPT untouched");
});

test("a Grok login whose email can't be read is still saved, and found again by its cookie", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).includes("grok.com") || String(url).includes("x.ai")
      ? { ok: false, text: async () => "" }
      : realFetch(url);
  try {
    await message(chrome, "addAccount", { service: "grok" });
    chrome._setLive("sso", "GROK-Z", ".grok.com");
    let v = await message(chrome, "addCurrent", { service: "grok", label: "" });
    const z = v.state.services.grok.accounts.at(-1);
    assert.equal(z.label, "Grok 3");
    assert.equal(z.email, null);
    v = await message(chrome, "addCurrent", { service: "grok", label: "Renamed" });
    assert.equal(v.state.services.grok.accounts.length, 3, "same session: updated, not duplicated");
    assert.equal(v.state.services.grok.accounts.at(-1).label, "Renamed");
    await message(chrome, "remove", { service: "grok", id: z.id });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("each service guards its own login cookies from the exclusion list", async () => {
  for (const exclude of [["__Secure-next-auth.*"], ["*"], ["_account"]]) {
    await assert.rejects(turnOn("chatgpt", { exclude }), /can't be excluded/);
  }
  await assert.rejects(turnOn("grok", { exclude: ["ss*"] }), /can't be excluded/);
  const v = await turnOn("grok", { exclude: ["cf_*"] });
  assert.deepEqual(v.state.services.grok.settings.exclude, ["cf_*"]);
});

test("logging out on chatgpt.com flags that account only", async () => {
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.C });
  for (const [k, c] of chrome._jar) {
    if (c.name.startsWith("__Secure-next-auth.session-token")) {
      chrome._jar.delete(k);
      chrome._events.onCookie.forEach((fn) => fn({ cookie: c, removed: true, cause: "expired_overwrite" }));
    }
  }
  await new Promise((r) => setTimeout(r, 650));
  const v = await message(chrome, "getState");
  assert.equal(v.state.services.chatgpt.accounts.find((a) => a.id === ids.C).needsRelogin, true);
  assert.ok(!v.state.accounts[0].needsRelogin, "Claude is not flagged");
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
});

test("the bridge's First Chair report: follow Codex's sign-in only when asked, keep names and emails only", async () => {
  chrome._nativeAvailable = true;
  await message(chrome, "setSettings", { settings: { bridgeEnabled: true } });
  const port = chrome._port();
  port._emit({ type: "hello", version: "0.2.0", cswapFound: true, firstchairFound: true });
  port._emit({
    type: "cli",
    service: "chatgpt",
    found: true,
    active: { email: PEOPLE.C.email, token: "ACCESS-TOKEN" },
    profiles: [{ profile: "personal", email: PEOPLE.C.email, usedPercent: 38, status: "ready", key: "ACCESS-TOKEN" }]
  });
  await new Promise((r) => setTimeout(r, 30));
  let v = await message(chrome, "getState");
  assert.equal(v.state.services.chatgpt.activeId, ids.D, "follow turned off: the browser stays put");
  assert.deepEqual(v.bridge.cli.chatgpt.profiles, [
    { profile: "personal", email: PEOPLE.C.email, orgUuid: null, usedPercent: 38, status: "ready" }
  ]);
  assert.ok(!JSON.stringify(await chrome.storage.session.get(null)).includes("ACCESS-TOKEN"));

  await turnOn("chatgpt", { follow: true });
  port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email }, profiles: [] });
  port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.C.email }, profiles: [] });
  await new Promise((r) => setTimeout(r, 60));
  v = await message(chrome, "getState");
  assert.equal(v.state.services.chatgpt.activeId, ids.C, "the browser followed Codex");
  assert.equal(jarValue("__Secure-next-auth.session-token.0"), "GPT-C-0-1");

  port._emit({ type: "cli", service: "grok", found: true, active: { email: "nobody@example.net" }, profiles: [] });
  await turnOn("grok", { follow: true });
  await assert.rejects(message(chrome, "followNow", { service: "grok" }), /No browser session saved for nobody/);
  port._emit({ type: "error", message: "firstchair failed: boom" });
  await new Promise((r) => setTimeout(r, 20));
  v = await message(chrome, "getState");
  assert.equal(v.bridge.error, null, "First Chair trouble is not a cswap error");
  assert.match(v.bridge.cliError, /firstchair failed/);
});

test("reverse sync: a ChatGPT click asks First Chair to switch Codex, and the echo is ignored", async () => {
  const port = chrome._port();
  await turnOn("chatgpt", { reverseSync: true });
  const answered = (async () => {
    for (let i = 0; i < 100; i++) {
      const req = port.sent.find((m) => m.cmd === "use" && !m.answered);
      if (req) {
        req.answered = true;
        port._emit({ type: "result", reqId: req.reqId, cmd: "use", ok: true, profile: "home", already: false, stale: 2 });
        return req;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    return null;
  })();
  const v = await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
  const req = await answered;
  assert.deepEqual(
    { service: req.service, email: req.email, workspace: req.workspace },
    { service: "chatgpt", email: PEOPLE.D.email, workspace: PEOPLE.D.ws },
    "the workspace goes along, so First Chair picks the right one of an email's profiles"
  );
  assert.match(v.note, /Codex switched to dev.tester@example.org \(First Chair home\)/);
  assert.match(v.note, /2 open Codex terminals keep the old login until you restart it/);

  // First Chair reports the switch we asked for: the browser stays on D.
  port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email }, profiles: [] });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await message(chrome, "getState")).state.services.chatgpt.activeId, ids.D);

  // Claude clicks never reach First Chair, and a Codex-only setting leaves cswap alone.
  const before = port.sent.filter((m) => m.cmd === "use").length;
  await message(chrome, "switchTo", { id: (await message(chrome, "getState")).state.accounts[0].id });
  assert.equal(port.sent.filter((m) => m.cmd === "use").length, before);
  assert.ok(!port.sent.some((m) => m.cmd === "switch"));
  await turnOn("chatgpt", { reverseSync: false });
});

test("a running Codex that writes its old login back doesn't drag the browser along; Switch back repairs it", async () => {
  const port = chrome._port();
  await turnOn("chatgpt", { follow: true });
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
  // First Chair switched Codex from C to D; a Codex still running put C back.
  port._emit({
    type: "cli",
    service: "chatgpt",
    found: true,
    active: { email: PEOPLE.C.email },
    profiles: [],
    reverted: { email: PEOPLE.C.email, target: PEOPLE.D.email, profile: "home", token: "ACCESS-TOKEN" }
  });
  await new Promise((r) => setTimeout(r, 40));
  let v = await message(chrome, "getState");
  assert.equal(v.state.services.chatgpt.activeId, ids.D, "the browser held still");
  assert.match(v.bridge.followNotes.chatgpt, /still running put cleo.sample@example.com back/);
  assert.deepEqual(v.bridge.cli.chatgpt.reverted, { email: PEOPLE.C.email, target: PEOPLE.D.email, profile: "home", repairable: false });

  const answered = (async () => {
    for (let i = 0; i < 100; i++) {
      const req = port.sent.find((m) => m.cmd === "use" && !m.answered);
      if (req) {
        req.answered = true;
        port._emit({ type: "result", reqId: req.reqId, cmd: "use", ok: true, profile: "home", already: false });
        return req;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    return null;
  })();
  v = await message(chrome, "reapplyCli", { service: "chatgpt" });
  assert.equal((await answered).email, PEOPLE.D.email, "First Chair is asked to put D back");
  assert.match(v.note, /Codex is back on dev.tester@example.org/);
  await assert.rejects(message(chrome, "reapplyCli", { service: "claude" }), /cswap/);
});

test("the bridge switching back after an old terminal wrote its login back shows on the tab", async () => {
  const port = chrome._port();
  await turnOn("chatgpt", { follow: true });
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
  const at = Date.now() / 1000;
  port._emit({
    type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email }, profiles: [], reverted: null,
    repaired: { email: PEOPLE.C.email, target: PEOPLE.D.email, at }
  });
  await new Promise((r) => setTimeout(r, 40));
  const v = await message(chrome, "getState");
  assert.deepEqual(v.bridge.cli.chatgpt.repaired, { email: PEOPLE.C.email, target: PEOPLE.D.email, at: at * 1000 });
  const line = cliLine(v, "chatgpt", SERVICES.chatgpt);
  assert.equal(line.level, "ok");
  assert.match(line.text, /terminal still on cleo.sample@example.com wrote it back; switched back. Restart that terminal/);

  // Written back again too soon after: held, with the terminal named.
  port._emit({
    type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.C.email }, profiles: [],
    reverted: { email: PEOPLE.C.email, target: PEOPLE.D.email, profile: "home", repairable: true }
  });
  await new Promise((r) => setTimeout(r, 40));
  const held = await message(chrome, "getState");
  assert.equal(held.state.services.chatgpt.activeId, ids.D, "the browser held still");
  assert.match(cliLine(held, "chatgpt", SERVICES.chatgpt).text, /still on cleo.sample@example.com keeps writing it back/);
  port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email }, profiles: [] });
  await new Promise((r) => setTimeout(r, 40));
});

test("Codex in another workspace of the same email isn't shown as in sync", async () => {
  const port = chrome._port();
  await turnOn("chatgpt", { follow: false });
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
  const report = (workspace) =>
    port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email, workspace }, profiles: [] });
  report(PEOPLE.D.ws);
  await new Promise((r) => setTimeout(r, 30));
  let v = await message(chrome, "getState");
  assert.deepEqual(v.bridge.cli.chatgpt.active, { email: PEOPLE.D.email, orgUuid: PEOPLE.D.ws });
  await turnOn("chatgpt", { follow: true });
  v = await message(chrome, "getState");
  assert.equal(cliLine(v, "chatgpt", SERVICES.chatgpt).level, "ok");
  report("ws-elsewhere");
  await new Promise((r) => setTimeout(r, 30));
  v = await message(chrome, "getState");
  assert.equal(cliLine(v, "chatgpt", SERVICES.chatgpt).level, "warn");
  report("../not a workspace");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await message(chrome, "getState")).bridge.cli.chatgpt.active.orgUuid, null);
});

test("Codex on a workspace the browser has no login for isn't followed into another one", async () => {
  const port = chrome._port();
  await turnOn("chatgpt", { follow: true });
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.C });
  port._emit({
    type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email, workspace: "ws-not-saved" }, profiles: []
  });
  await new Promise((r) => setTimeout(r, 40));
  const v = await message(chrome, "getState");
  assert.equal(v.state.services.chatgpt.activeId, ids.C, "the browser stays put");
  assert.match(v.bridge.followNotes.chatgpt, /No browser session saved for dev.tester@example.org in the workspace Codex is on/);
  // The saved workspace: followed.
  port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email, workspace: PEOPLE.D.ws }, profiles: [] });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await message(chrome, "getState")).state.services.chatgpt.activeId, ids.D);
});

test("a First Chair error about one service shows on that tab only", async () => {
  const port = chrome._port();
  port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email }, profiles: [] });
  port._emit({ type: "cli", service: "grok", found: true, active: { email: PEOPLE.G.email }, profiles: [] });
  await new Promise((r) => setTimeout(r, 30));
  port._emit({ type: "error", service: "grok", message: "firstchair failed: auth sync grok: exit 3" });
  await new Promise((r) => setTimeout(r, 30));
  const v = await message(chrome, "getState");
  assert.equal(v.bridge.cliErrors.grok, "firstchair failed: auth sync grok: exit 3");
  assert.equal(v.bridge.cliErrors.chatgpt, undefined);
  port._emit({ type: "cli", service: "grok", found: true, active: { email: PEOPLE.G.email }, profiles: [] });
  await new Promise((r) => setTimeout(r, 30));
});

test("ChatGPT's and Grok's CLI reports arriving together both stick", async () => {
  const port = chrome._port();
  port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email }, profiles: [] });
  port._emit({ type: "cli", service: "grok", found: true, active: { email: PEOPLE.G.email }, profiles: [] });
  await new Promise((r) => setTimeout(r, 60));
  const { bridge } = await message(chrome, "getState");
  assert.equal(bridge.cli.chatgpt.active.email, PEOPLE.D.email);
  assert.equal(bridge.cli.grok.active.email, PEOPLE.G.email);
  // A CLI check failure belongs to the ChatGPT and Grok tabs, not cswap's, and a good report clears it.
  port._emit({ type: "error", message: "cli check failed: TypeError" });
  await new Promise((r) => setTimeout(r, 20));
  let v = await message(chrome, "getState");
  assert.equal(v.bridge.error, null);
  assert.equal(v.bridge.cliErrors.grok, "cli check failed: TypeError");
  port._emit({ type: "cli", service: "grok", found: true, active: { email: PEOPLE.G.email }, profiles: [] });
  await new Promise((r) => setTimeout(r, 20));
  v = await message(chrome, "getState");
  assert.equal(v.bridge.cliErrors.grok, undefined);
  assert.equal(v.bridge.cliErrors.chatgpt, "cli check failed: TypeError");
});

test("a manual Grok login as someone else is never saved into the active account", async () => {
  await message(chrome, "switchTo", { service: "grok", id: ids.G });
  const before = JSON.stringify(chrome.storage.local.data.cmc_state.services.grok.accounts.find((a) => a.id === ids.G));
  // Logged in by hand as a third person whose email grok.com doesn't give.
  chrome._setLive("sso", "GROK-Z-manual", ".grok.com");
  const v = await message(chrome, "switchTo", { service: "grok", id: ids.H });
  const after = JSON.stringify(chrome.storage.local.data.cmc_state.services.grok.accounts.find((a) => a.id === ids.G));
  assert.equal(after, before, "G's saved login is untouched");
  assert.ok(!stored().includes("GROK-Z-manual"));
  assert.equal(v.state.services.grok.activeId, ids.H);
});

test("lock, backup and handover carry every service", async () => {
  await message(chrome, "enableLock", { passphrase: "services pass 1" });
  for (const s of SECRETS) assert.ok(!stored().includes(s), `${s} encrypted at rest`);
  const { file } = await message(chrome, "exportBackup", { passphrase: "backup pass 456" });
  await message(chrome, "remove", { service: "grok", id: ids.H });
  const v = await message(chrome, "importBackup", { text: file, passphrase: "backup pass 456" });
  assert.match(v.note, /1 new, 4 updated/);
  assert.equal(v.state.services.grok.accounts.length, 2);
  assert.equal(v.state.services.chatgpt.accounts.length, 2);
  assert.equal(v.state.accounts.length, 1);

  // Another Lockstep copy counts all of them.
  const reply = await new Promise((resolve) =>
    chrome._events.onExternal({ type: "lockstep:count" }, { id: "edkkekeommhnneecpbpmkbegggemifmb" }, resolve)
  );
  assert.equal(reply.count, 5);
});

test("a backup with ChatGPT or Grok accounts can't be read by 0.2, and 0.2 can't take them over", async () => {
  await message(chrome, "unlock", { passphrase: "services pass 1" }).catch(() => {});
  const { file } = await message(chrome, "exportBackup", { passphrase: "backup pass 789" });
  assert.equal(JSON.parse(file).format, "lockstep-backup", "0.2 only reads claude-account-switcher-backup");
  const old = await new Promise((resolve) =>
    chrome._events.onExternal({ type: "lockstep:handover" }, { id: "edkkekeommhnneecpbpmkbegggemifmb" }, resolve)
  );
  assert.equal(old.ok, false);
  assert.match(old.error, /Update the other Lockstep copy to 0.3/);
  const ok = await new Promise((resolve) =>
    chrome._events.onExternal({ type: "lockstep:handover", services: true }, { id: "edkkekeommhnneecpbpmkbegggemifmb" }, resolve)
  );
  assert.equal(ok.ok, true);
});

test("a site granted while the popup closed still turns its tab on", async () => {
  await turnOn("grok", { enabled: false });
  assert.equal((await message(chrome, "getState")).state.services.grok.settings.enabled, false);
  chrome._events.onPermissionAdded({ origins: SERVICES.grok.origins });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await message(chrome, "getState")).state.services.grok.settings.enabled, true);
});

test("taking the site permission away turns that tab off", async () => {
  chrome._granted.delete(SERVICES.grok.origins[0]);
  chrome._events.onPermissionRemoved();
  await new Promise((r) => setTimeout(r, 20));
  const v = await message(chrome, "getState");
  assert.equal(v.state.services.grok.settings.enabled, false);
  assert.equal(v.state.services.grok.accounts.length, 2, "its saved accounts are kept");
  assert.ok(!("grok" in v.live));
});

test("ChatGPT renewals are saved as they happen, split token and all, and a late one goes to its own account", async () => {
  await turnOn("chatgpt", { follow: false, reverseSync: false });
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.C });
  // chatgpt.com renews C's session; both chunks change.
  chrome._setLive("__Secure-next-auth.session-token.0", "GPT-C-0-renewed", ".chatgpt.com");
  chrome._setLive("__Secure-next-auth.session-token.1", "GPT-C-1-renewed", ".chatgpt.com");
  await new Promise((r) => setTimeout(r, 3300));
  await message(chrome, "getState");
  // Lost without going through Lockstep: only the immediate save keeps C alive.
  for (const [k, c] of chrome._jar) if (c.name.startsWith("__Secure-next-auth.session-token")) chrome._jar.delete(k);
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.C });
  assert.equal(jarValue("__Secure-next-auth.session-token.0"), "GPT-C-0-renewed");
  assert.equal(jarValue("__Secure-next-auth.session-token.1"), "GPT-C-1-renewed");

  // A reply for C lands its renewal just after switching to D.
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.D });
  const dToken = jarValue("__Secure-next-auth.session-token.0");
  chrome._setLive("__Secure-next-auth.session-token.0", "GPT-C-0-late", ".chatgpt.com");
  chrome._setLive("__Secure-next-auth.session-token.1", "GPT-C-1-late", ".chatgpt.com");
  await new Promise((r) => setTimeout(r, 3300));
  await message(chrome, "getState");
  assert.equal(jarValue("__Secure-next-auth.session-token.0"), dToken, "D's own session is back");
  assert.match(jarValue("__Secure-next-auth.session-token.1"), /^GPT-D-1/);
  await message(chrome, "switchTo", { service: "chatgpt", id: ids.C });
  assert.equal(jarValue("__Secure-next-auth.session-token.0"), "GPT-C-0-late", "C kept its renewal");
});

test("one email in two ChatGPT workspaces is two accounts, sharing one login", async () => {
  const box = () => chrome.storage.local.data.cmc_state.services.chatgpt;
  const before = box().accounts.length;
  // The same person (D) signed in, on the team workspace, saved as an older copy
  // with no workspace recorded, as the County account was.
  gptLogin("D");
  let v = await message(chrome, "addCurrent", { service: "chatgpt", label: "dev (team)" });
  const team = v.state.services.chatgpt.accounts.find((a) => a.label === "dev (team)");
  assert.equal(team.orgUuid, PEOPLE.D.ws);
  // Switch the site to D's personal workspace (same login cookies) and save that too.
  chrome._setLive("_account", "ws-personal-d", "chatgpt.com", { httpOnly: false });
  v = await message(chrome, "addCurrent", { service: "chatgpt", label: "dev (personal)" });
  const accounts = v.state.services.chatgpt.accounts.filter((a) => a.email === PEOPLE.D.email);
  assert.deepEqual(accounts.map((a) => a.orgUuid).sort(), [PEOPLE.D.ws, "ws-personal-d"].sort(),
    "saving the second workspace kept the first");
  assert.ok(box().accounts.length >= before + 1);

  // The site renews the login while on the personal workspace: both copies get it.
  gptLogin("D", 7);
  chrome._setLive("_account", "ws-personal-d", "chatgpt.com", { httpOnly: false });
  await new Promise((r) => setTimeout(r, 3400));
  const after = box().accounts.filter((a) => a.email === PEOPLE.D.email);
  assert.equal(new Set(after.map((a) => a.sessionHash)).size, 1, "one renewed login, shared");
  const teamNow = after.find((a) => a.orgUuid === PEOPLE.D.ws);
  assert.ok(teamNow, "the team account kept its workspace");

  // Switching to the team account puts its workspace cookie back.
  await message(chrome, "switchTo", { service: "chatgpt", id: teamNow.id });
  assert.equal(jarValue("_account", "chatgpt.com"), PEOPLE.D.ws);
  assert.equal(box().activeId, teamNow.id);
});

test("a personal ChatGPT workspace matches Codex's personal login", async () => {
  const port = chrome._port();
  await turnOn("chatgpt", { follow: true });
  // D's personal workspace, as chatgpt.com marks it: _account=personal.
  gptLogin("D", 9);
  chrome._setLive("_account", "personal", "chatgpt.com", { httpOnly: false });
  let v = await message(chrome, "addCurrent", { service: "chatgpt", label: "dev (own)" });
  const own = v.state.services.chatgpt.accounts.find((a) => a.label === "dev (own)");
  assert.equal(own.orgUuid, "personal");
  const team = v.state.services.chatgpt.accounts.find((a) => a.email === PEOPLE.D.email && a.orgUuid === PEOPLE.D.ws);
  await message(chrome, "switchTo", { service: "chatgpt", id: team.id });
  // Codex moves to D's personal login: the browser follows to the personal account.
  port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE.D.email, workspace: "personal" }, profiles: [] });
  await new Promise((r) => setTimeout(r, 80));
  v = await message(chrome, "getState");
  assert.equal(v.state.services.chatgpt.activeId, own.id, `follow note: ${v.bridge.followNotes?.chatgpt}; cli: ${JSON.stringify(v.bridge.cli?.chatgpt?.active)}`);
  assert.equal(jarValue("_account", "chatgpt.com"), "personal");
});

test("naming a Grok session that grok.com didn't name lets the Grok CLI match it", async () => {
  const port = chrome._port();
  chrome._grant(SERVICES.grok.origins);
  await turnOn("grok", { follow: true });
  // A new session grok.com gives no email for (as on the real site today).
  grokLogin("Z");
  let v = await message(chrome, "addCurrent", { service: "grok", label: "unnamed grok" });
  const unnamed = v.state.services.grok.accounts.find((a) => a.label === "unnamed grok");
  assert.equal(unnamed.email ?? null, null);
  v = await message(chrome, "edit", { service: "grok", id: unnamed.id, email: "zed@example.net" });
  assert.equal(v.state.services.grok.accounts.find((a) => a.id === unnamed.id).email, "zed@example.net");
  // Grok Build reports that email: the saved session is found, nothing to add.
  port._emit({ type: "cli", service: "grok", found: true, active: { email: "zed@example.net" }, profiles: [] });
  await new Promise((r) => setTimeout(r, 80));
  v = await message(chrome, "getState");
  assert.equal(v.state.services.grok.activeId, unnamed.id);
  assert.doesNotMatch(v.bridge.followNotes?.grok || "", /No browser session/);
});

test("First Chair's automatic Codex switch is recorded with who made it and why", async () => {
  const port = chrome._port();
  const report = (who, lastSwitch = null) =>
    port._emit({ type: "cli", service: "chatgpt", found: true, active: { email: PEOPLE[who].email }, profiles: [], lastSwitch });
  report("C");
  await new Promise((r) => setTimeout(r, 30));
  report("D", { email: PEOPLE.D.email, profile: "work", at: Date.now() / 1000, source: "auto", reason: "codex 91% >= 90%" });
  await new Promise((r) => setTimeout(r, 60));
  report("C"); // and something outside First Chair moved it back
  await new Promise((r) => setTimeout(r, 60));
  const moves = (await message(chrome, "events")).events.filter((e) => e.kind === "cli-moved" && e.service === "chatgpt");
  const auto = moves.filter((e) => e.to === PEOPLE.D.email).at(-1);
  assert.equal(auto.by, "First Chair (automatic)");
  assert.equal(auto.reason, "codex 91% >= 90%");
  assert.equal(auto.cli, "Codex");
  assert.equal(moves.at(-1).to, PEOPLE.C.email);
  assert.equal(moves.at(-1).by, "outside First Chair");
});

test("a ChatGPT login the site ended while saved is caught at the switch", async () => {
  await message(chrome, "setSettings", { settings: { services: { chatgpt: { follow: false } } } });
  const v0 = await message(chrome, "getState", { service: "chatgpt" });
  const box = v0.state.services.chatgpt;
  const other = box.accounts.find((a) => a.id !== box.activeId && !a.needsRelogin);
  assert.ok(other, "a second ChatGPT account to switch to");
  // Its saved token is the one the fake site now refuses.
  deadGpt.add(other.email === PEOPLE.C.email ? "C" : "D");
  const v = await message(chrome, "switchTo", { service: "chatgpt", id: other.id });
  assert.equal(v.state.services.chatgpt.accounts.find((a) => a.id === other.id).needsRelogin, true);
  const last = (await message(chrome, "events")).events.filter((e) => e.kind === "switch").at(-1);
  assert.equal(last.service, "chatgpt");
  assert.equal(last.result, "site rejected the saved login");
  deadGpt.clear();
});

test("no cookie value ever reached the console", () => {
  const all = logged.join("\n");
  for (const s of SECRETS) assert.ok(!all.includes(s), `${s} leaked to the console`);
});
