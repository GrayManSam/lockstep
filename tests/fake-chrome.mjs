/* A small in-memory stand-in for the chrome.* APIs background.js uses. */

function area() {
  const data = {};
  const listeners = [];
  return {
    data,
    async get(key) {
      if (key == null) return structuredClone(data);
      const keys = Array.isArray(key) ? key : [key];
      const out = {};
      for (const k of keys) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(obj) {
      Object.assign(data, structuredClone(obj));
      listeners.forEach((fn) => fn(obj));
    },
    async remove(key) {
      for (const k of Array.isArray(key) ? key : [key]) delete data[k];
    },
    onChanged: { addListener: (fn) => listeners.push(fn) }
  };
}

export function makeChrome() {
  const jar = new Map(); // domain|path|name -> cookie
  const events = { onMessage: null, onExternal: null, onUpdated: [], onCookie: [], onCommand: [] };
  const calls = { reloads: 0, management: [], tabsUpdated: [], tabsCreated: [], uninstallSelf: 0 };
  let port = null;

  const cookieKey = (c) => `${c.domain}|${c.path}|${c.name}`;

  const chrome = {
    _jar: jar,
    _events: events,
    _calls: calls,
    _port: () => port,
    _nativeAvailable: false,

    /** Puts a cookie in the jar the way a website login would. */
    _setLive(name, value, domain = ".claude.ai", extra = {}) {
      const cookie = {
        name, value, domain, path: "/", secure: true, httpOnly: true,
        sameSite: "lax", hostOnly: !domain.startsWith("."), session: false,
        expirationDate: Date.now() / 1000 + 86400 * 30, storeId: "0", ...extra
      };
      jar.set(cookieKey(cookie), cookie);
      events.onCookie.forEach((fn) => fn({ cookie: structuredClone(cookie), removed: false }));
    },

    runtime: {
      id: "testextensionid",
      lastError: undefined,
      getURL: (p) => `chrome-extension://testextensionid/${p}`,
      onMessage: { addListener: (fn) => (events.onMessage = fn) },
      onMessageExternal: { addListener: (fn) => (events.onExternal = fn) },
      getManifest: () => ({ version: "0.2.0" }),
      /** Another extension: set chrome._otherCopy = (id, msg) => reply to stand one in. */
      async sendMessage(id, msg) {
        if (!chrome._otherCopy) throw new Error("Could not establish connection. Receiving end does not exist.");
        return chrome._otherCopy(id, structuredClone(msg));
      },
      connectNative() {
        if (!chrome._nativeAvailable) throw new Error("Specified native messaging host not found.");
        const msgL = [];
        const discL = [];
        port = {
          sent: [],
          postMessage: (m) => port.sent.push(structuredClone(m)),
          disconnect: () => {},
          onMessage: { addListener: (fn) => msgL.push(fn) },
          onDisconnect: { addListener: (fn) => discL.push(fn) },
          _emit: (m) => msgL.forEach((fn) => fn(m)),
          _drop: () => discL.forEach((fn) => fn()) // the host exited or crashed
        };
        return port;
      },
      openOptionsPage() {}
    },

    storage: { local: area(), session: area() },

    cookies: {
      async getAll({ domain, name }) {
        return [...jar.values()]
          .filter((c) => c.domain.replace(/^\./, "").endsWith(domain))
          .filter((c) => !name || c.name === name)
          .map((c) => structuredClone(c));
      },
      async get({ url, name }) {
        const host = new URL(url).hostname;
        const c = [...jar.values()].find((x) => x.name === name && x.domain.replace(/^\./, "") === host);
        return c ? structuredClone(c) : null;
      },
      async set(d) {
        if (d.expirationDate && d.expirationDate < Date.now() / 1000) return null;
        if (d.sameSite === "no_restriction" && !d.secure) throw new Error("bad samesite");
        const host = new URL(d.url).hostname;
        const cookie = {
          name: d.name, value: d.value, path: d.path || "/",
          domain: d.domain || host, hostOnly: !d.domain,
          secure: Boolean(d.secure), httpOnly: Boolean(d.httpOnly),
          sameSite: d.sameSite || "unspecified",
          session: !d.expirationDate, expirationDate: d.expirationDate, storeId: d.storeId || "0"
        };
        jar.set(cookieKey(cookie), cookie);
        events.onCookie.forEach((fn) => fn({ cookie, removed: false }));
        return cookie;
      },
      async remove({ url, name }) {
        const host = new URL(url).hostname;
        for (const [k, c] of jar) {
          if (c.name === name && c.domain.replace(/^\./, "") === host) jar.delete(k);
        }
        return { name };
      },
      onChanged: { addListener: (fn) => events.onCookie.push(fn) }
    },

    tabs: {
      async query() {
        return [{ id: 1, windowId: 1, url: "https://claude.ai/new" }];
      },
      async reload() {
        calls.reloads++;
      },
      async update(id, props) {
        calls.tabsUpdated.push(props);
      },
      async create(props) {
        calls.tabsCreated.push(props);
      },
      onUpdated: { addListener: (fn) => events.onUpdated.push(fn) }
    },
    windows: { update: async () => {} },

    action: {
      setBadgeText: async ({ text }) => {
        chrome._badge = text;
      },
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
      setTitle: async () => {}
    },

    management: {
      async get(id) {
        if (chrome._installed?.[id]) return { id, enabled: true, ...chrome._installed[id] };
        if (id !== "fcoeoabgfenejglbffodgkkbkcdhcgfn") throw new Error("not installed");
        return { id, enabled: true };
      },
      async getSelf() {
        return { id: chrome.runtime.id, installType: chrome._installType || "normal" };
      },
      async uninstallSelf() {
        calls.uninstallSelf++;
      },
      async setEnabled(id, enabled) {
        calls.management.push([id, enabled]);
      }
    },

    commands: { onCommand: { addListener: (fn) => events.onCommand.push(fn) } },

    /** Optional site access: chrome._grant(origins) stands in for the user saying yes. */
    _granted: new Set(),
    _grant(origins) {
      origins.forEach((o) => chrome._granted.add(o));
    },
    permissions: {
      async contains({ origins = [] }) {
        return origins.every((o) => chrome._granted.has(o));
      },
      onRemoved: { addListener: (fn) => (events.onPermissionRemoved = fn) },
      onAdded: { addListener: (fn) => (events.onPermissionAdded = fn) }
    }
  };
  return chrome;
}

/** Sends a popup message to the service worker and waits for the reply. */
/** A message from another extension; resolves with its reply, or "refused" if the handler declined. */
export function external(chrome, senderId, msg) {
  return new Promise((resolve) => {
    const open = chrome._events.onExternal(msg, { id: senderId }, resolve);
    if (open !== true) resolve("refused");
  });
}

export function message(chrome, type, payload = {}) {
  return new Promise((resolve, reject) => {
    const keepOpen = chrome._events.onMessage(
      { type, ...payload },
      { id: chrome.runtime.id, url: chrome.runtime.getURL("popup.html") },
      (res) => (res.ok ? resolve(res.data) : reject(Object.assign(new Error(res.error), res)))
    );
    if (keepOpen === false) reject(new Error("handler refused the message"));
  });
}
