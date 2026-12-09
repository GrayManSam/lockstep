#!/usr/bin/env node
/**
 * Renders the README screenshots from the real popup and options pages, with a
 * stand-in chrome.* API and made-up accounts (example.com addresses only).
 *
 *   node tools/screenshots.mjs [path-to-chromium]
 *
 * Writes docs/assets/popup.png, popup-locked.png, popup-chatgpt.png, popup-grok.png, options.png,
 * options-history.png, options-sync.png, popup-clean.png,
 * popup-clean2.png (Personal active, for the promo video), popup-gptclean.png.
 */

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, "docs/assets");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };

const people = [
  ["Work", "ada.work@example.com", 3, "#d97757"],
  ["Personal", "ada@example.org", 1, "#6a9fb5"],
  ["Side project", "builds@example.net", 2, "#8a7bbd"],
  ["Research", "lab@example.com", 4, "#5fa87c"],
  ["Writing", "pages@example.org", 5, "#c9a227"],
  ["Client A", "client-a@example.com", 6, "#c2687f"],
  ["Old trial", "trial@example.net", null, "#a2795d"]
];
const accounts = people.map(([label, email, num, color], i) => ({
  id: `p${i}`,
  label,
  email,
  org: `${email}'s Organization`,
  color,
  savedAt: Date.UTC(2026, 11, 7 - i),
  needsRelogin: label === "Old trial"
}));
const cswapAccounts = people
  .filter((p) => p[2] != null)
  .map(([, email, number]) => ({ number, email, orgUuid: null, orgName: null, disabled: false }))
  .concat([{ number: 7, email: "nina@example.com", orgUuid: null, orgName: null, disabled: false }]);

const gptAccounts = [
  ["Work", "ada.work@example.com", "#5fa87c"],
  ["Personal", "ada@example.org", "#6a9fb5"],
  ["Team trial", "team@example.net", "#c9a227"]
].map(([label, email, color], i) => ({
  id: `g${i}`,
  label,
  email,
  name: label,
  color,
  savedAt: Date.UTC(2026, 11, 7 - i),
  needsRelogin: false
}));

function view({ locked = false, active = "p0" } = {}) {
  const on = accounts.find((a) => a.id === active);
  const cswapNumber = people.find((p) => p[1] === on.email)?.[2] ?? 3;
  return {
    state: {
      activeId: active,
      lockEnabled: true,
      settings: {
        exclude: ["cf_clearance", "__cf_bm"],
        bridgeEnabled: true,
        followCswap: true,
        restartCic: true,
        cicExtensionId: "fcoeoabgfenejglbffodgkkbkcdhcgfn",
        reverseSync: false
      },
      accounts,
      services: {
        chatgpt: {
          activeId: "g0",
          accounts: gptAccounts,
          settings: { enabled: true, follow: true, exclude: ["cf_clearance", "__cf_bm", "_cfuvid"] }
        },
        grok: { activeId: null, accounts: [], settings: { enabled: false, follow: false, exclude: ["cf_clearance", "__cf_bm", "_cfuvid"] } }
      }
    },
    live: { claude: { loggedIn: true, liveUnsaved: false }, chatgpt: { loggedIn: true, liveUnsaved: false } },
    loggedIn: true,
    liveUnsaved: false,
    unlocked: !locked,
    adding: false,
    bridge: {
      connected: true,
      hostVersion: "0.3.0",
      cswap: { number: cswapNumber, email: on.email },
      cli: {
        chatgpt: {
          found: true,
          active: { email: "ada.work@example.com" },
          profiles: [
            { profile: "work", email: "ada.work@example.com", usedPercent: 38, status: "ready" },
            { profile: "home", email: "ada@example.org", usedPercent: 4, status: "ready" },
            { profile: "spare", email: "spare@example.com", usedPercent: null, status: null }
          ]
        }
      },
      accounts: cswapAccounts,
      lastFollow: { label: "Work", note: "Switched to Work. Restarted Claude in Chrome." }
    }
  };
}

// The options page's sign-in history, as it reads after a busy morning. Made up.
const at = (h, m) => new Date(2026, 11, 9, h, m).getTime();
const events = [
  { t: at(8, 2), kind: "cli-moved", service: "claude", cli: "cswap", to: "ada.work@example.com", number: 3 },
  { t: at(8, 2), kind: "switch", service: "claude", source: "cli", from: "Personal", to: "Work", result: "ok" },
  { t: at(8, 40), kind: "cli-moved", service: "chatgpt", cli: "Codex", to: "ada@example.org", by: "First Chair (automatic)", reason: "work: active over 5h line" },
  { t: at(8, 40), kind: "switch", service: "chatgpt", source: "cli", from: "Work", to: "Personal", result: "ok" },
  { t: at(9, 15), kind: "switch", service: "claude", source: "user", from: "Work", to: "Old trial", result: "site rejected the saved login" },
  { t: at(9, 16), kind: "add-account", service: "claude", from: "Old trial" },
  { t: at(9, 17), kind: "saved", service: "claude", account: "Old trial", during: "add account" }
];

function stub(variant) {
  const locked = variant === "-locked";
  const tab = { "-chatgpt": "chatgpt", "-grok": "grok", "-gptclean": "chatgpt" }[variant] || "claude";
  // Marketing shots: the log-out tip already dismissed.
  const tipSeen = ["-clean", "-clean2", "-gptclean"].includes(variant);
  return `<script>
    const VIEW = ${JSON.stringify(view({ locked, active: variant === "-clean2" ? "p1" : "p0" }))};
    window.chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: (msg, cb) =>
          setTimeout(() => cb({ ok: true, data: msg?.type === "events" ? { events: ${JSON.stringify(events)} } : VIEW }), 0),
        openOptionsPage() {}
      },
      storage: {
        session: { onChanged: { addListener() {} } },
        // The log-out tip shows, as on a first run; the tab is the one being shot.
        local: {
          get: async (k) =>
            k === "lockstep_tab" ? { lockstep_tab: "${tab}" } : k === "lockstep_tip_logout_seen" ? { lockstep_tip_logout_seen: ${tipSeen} } : {},
          set: async () => {}
        }
      },
      tabs: { query: async () => ${JSON.stringify(variant === "-grok" ? [{ url: "https://grok.com/" }] : [])} },
      permissions: { request: async () => false }
    };
  </script>${{
    "-history": "<style>main > section:not(:has(#events)) { display: none }</style>",
    "-sync": "<style>main > section:not(:has(#s-followCswap)):not(:has(#accounts)) { display: none } #status { display: none }</style>"
  }[variant] || ""}`;
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const shot = url.pathname.match(/^\/shot\/(popup|options)(-locked|-chatgpt|-grok|-history|-sync|-clean2|-clean|-gptclean)?\.html$/);
  if (shot) {
    const html = readFileSync(join(ROOT, `${shot[1]}.html`), "utf8").replace(
      "<head>",
      `<head><base href="/">${stub(shot[2] || "")}<style>html{background:#1f1e1d}</style>`
    );
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(html);
  }
  const file = join(ROOT, url.pathname);
  if (!file.startsWith(ROOT) || !existsSync(file)) {
    res.writeHead(404);
    return res.end();
  }
  res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});

const chromium =
  process.argv[2] ||
  ["chromium-browser", "chromium", "google-chrome"].find((bin) => {
    try {
      execFileSync("which", [bin], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
if (!chromium) throw new Error("No Chromium found; pass its path.");

// Chromium runs asynchronously: a synchronous call would block this server.
const run = promisify(execFile);

server.listen(Number(process.env.SHOT_PORT || 0), "127.0.0.1", async () => {
  const { port } = server.address();
  if (process.env.SHOT_SERVE) {
    // Pages only, for looking at them in a browser: http://127.0.0.1:<port>/shot/popup.html
    console.log(`serving http://127.0.0.1:${port}/shot/`);
    return;
  }
  mkdirSync(OUT, { recursive: true });
  const shots = [
    ["popup.html", "popup.png", "360,600"],
    ["popup-locked.html", "popup-locked.png", "360,330"],
    ["popup-chatgpt.html", "popup-chatgpt.png", "360,520"],
    ["popup-grok.html", "popup-grok.png", "360,260"],
    ["options.html", "options.png", "860,2250"],
    ["options-history.html", "options-history.png", "560,640"],
    ["options-sync.html", "options-sync.png", "860,1180"],
    ["popup-clean.html", "popup-clean.png", "360,600"],
    ["popup-clean2.html", "popup-clean2.png", "360,600"],
    ["popup-gptclean.html", "popup-gptclean.png", "360,470"]
  ];
  for (const [page, file, size] of shots) {
    await run(
      chromium,
      [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-device-scale-factor=2",
        `--window-size=${size}`,
        "--virtual-time-budget=2000",
        `--screenshot=${join(OUT, file)}`,
        `http://127.0.0.1:${port}/shot/${page}`
      ],
      { timeout: 60_000 }
    );
    console.log(`docs/assets/${file}`);
  }
  server.close();
});
