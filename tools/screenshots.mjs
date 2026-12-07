#!/usr/bin/env node
/**
 * Renders the README screenshots from the real popup and options pages, with a
 * stand-in chrome.* API and made-up accounts (example.com addresses only).
 *
 *   node tools/screenshots.mjs [path-to-chromium]
 *
 * Writes docs/assets/popup.png, docs/assets/popup-locked.png, docs/assets/options.png.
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

function view({ locked = false } = {}) {
  return {
    state: {
      activeId: "p0",
      lockEnabled: true,
      settings: {
        exclude: ["cf_clearance", "__cf_bm"],
        bridgeEnabled: true,
        followCswap: true,
        restartCic: true,
        cicExtensionId: "fcoeoabgfenejglbffodgkkbkcdhcgfn",
        reverseSync: false
      },
      accounts
    },
    loggedIn: true,
    liveUnsaved: false,
    unlocked: !locked,
    adding: false,
    bridge: {
      connected: true,
      hostVersion: "0.1.0",
      cswap: { number: 3, email: "ada.work@example.com" },
      accounts: cswapAccounts,
      lastFollow: { label: "Work", note: "Switched to Work. Restarted Claude in Chrome." }
    }
  };
}

function stub(locked) {
  return `<script>
    const VIEW = ${JSON.stringify(view({ locked }))};
    window.chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: (msg, cb) => setTimeout(() => cb({ ok: true, data: VIEW }), 0),
        openOptionsPage() {}
      },
      storage: {
        session: { onChanged: { addListener() {} } },
        local: { get: async () => ({}), set: async () => {} } // the log-out tip shows, as on a first run
      }
    };
  </script>`;
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const shot = url.pathname.match(/^\/shot\/(popup|options)(-locked)?\.html$/);
  if (shot) {
    const html = readFileSync(join(ROOT, `${shot[1]}.html`), "utf8").replace(
      "<head>",
      `<head><base href="/">${stub(Boolean(shot[2]))}<style>html{background:#1f1e1d}</style>`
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

server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address();
  mkdirSync(OUT, { recursive: true });
  const shots = [
    ["popup.html", "popup.png", "360,600"],
    ["popup-locked.html", "popup-locked.png", "360,330"],
    ["options.html", "options.png", "860,1500"]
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
