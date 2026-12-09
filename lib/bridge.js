/**
 * Port to the local cswap bridge (native messaging host, see bridge/).
 *
 * Only account metadata crosses this port: numbers, emails, organization ids
 * and names, switch results. Never a cookie or a token, in either direction.
 * An open native port also keeps the MV3 service worker awake.
 */

export const BRIDGE_HOST = "io.github.graymansam.lockstep";
const STATUS_KEY = "cas_bridge";

let port = null;
let retryTimer = null;
let retryDelay = 2000;
let onMessage = () => {};

export async function bridgeStatus() {
  return (await chrome.storage.session.get(STATUS_KEY))[STATUS_KEY] || { connected: false };
}

// Bridge messages are handled concurrently: one read-modify-write at a time, or
// two updates in a row (ChatGPT's then Grok's CLI status) can drop each other.
let statusQueue = Promise.resolve();

/** patch: an object to merge, or a function from the current status to one. */
export function patchBridgeStatus(patch) {
  const run = statusQueue.then(async () => {
    const current = await bridgeStatus();
    const changes = typeof patch === "function" ? await patch(current) : patch;
    const next = { ...current, ...changes, at: Date.now() };
    await chrome.storage.session.set({ [STATUS_KEY]: next });
    return next;
  });
  statusQueue = run.catch(() => {});
  return run;
}

export function bridgeConnected() {
  return Boolean(port);
}

export function setBridgeHandler(fn) {
  onMessage = fn;
}

export function connectBridge() {
  if (port) return;
  clearTimeout(retryTimer);
  retryTimer = null;
  try {
    port = chrome.runtime.connectNative(BRIDGE_HOST);
  } catch (err) {
    port = null;
    patchBridgeStatus({ connected: false, error: err?.message || String(err) });
    scheduleRetry();
    return;
  }
  port.onMessage.addListener((msg) => {
    retryDelay = 2000;
    Promise.resolve(onMessage(msg)).catch((err) =>
      console.warn("[Lockstep] bridge message failed:", err?.message || err)
    );
  });
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message || "Bridge disconnected.";
    port = null;
    failPending("cswap bridge disconnected before it answered.");
    patchBridgeStatus({ connected: false, error });
    scheduleRetry();
  });
  patchBridgeStatus({ connected: true, error: null });
}

export function disconnectBridge() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (port) {
    port.disconnect();
    port = null;
  }
  failPending("cswap bridge turned off.");
  patchBridgeStatus({ connected: false, error: "Bridge turned off in settings." });
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connectBridge();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 60_000);
}

export function postBridge(msg) {
  if (!port) return false;
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

/** Sends a command and waits for the matching { type: "result", reqId }. */
const pending = new Map();
let nextReq = 1;

export function requestBridge(msg, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const reqId = nextReq++;
    if (!postBridge({ ...msg, reqId })) return reject(new Error("cswap bridge is not connected."));
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error("cswap bridge did not answer in time."));
    }, timeoutMs);
    pending.set(reqId, (result, error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    });
  });
}

/** A request whose port has gone can never be answered: fail it now, not in 30 seconds. */
function failPending(reason) {
  const waiting = [...pending.values()];
  pending.clear();
  for (const done of waiting) done(null, new Error(reason));
}

/** Returns true when the message answered a pending request. */
export function settleRequest(msg) {
  const done = pending.get(msg?.reqId);
  if (!done) return false;
  pending.delete(msg.reqId);
  done(msg);
  return true;
}
