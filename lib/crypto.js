/**
 * Passphrase encryption for saved sessions (WebCrypto only, no dependencies).
 *
 * PBKDF2-SHA-256 turns the passphrase into 256 raw bits, which become an
 * AES-GCM-256 key. Every encryption uses a fresh 12-byte random IV.
 *
 * The raw key bits are what we park in chrome.storage.session while unlocked:
 * that area only accepts JSON, lives in memory and is cleared when the browser
 * closes, so a CryptoKey object could not be stored there anyway.
 */

/** OWASP's current PBKDF2-SHA-256 figure; the plan's floor is 310,000. */
export const PBKDF2_ITERATIONS = 600_000;
export const MIN_ITERATIONS = 310_000;
export const MIN_PASSPHRASE = 8;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    bin += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function fromB64(text) {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function checkPassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE} characters.`);
  }
}

/** Passphrase + salt -> 32 raw key bytes. */
export async function deriveKeyBytes(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS) {
    throw new Error("Refusing a key derivation weaker than 310,000 iterations.");
  }
  const base = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, [
    "deriveBits"
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    256
  );
  return new Uint8Array(bits);
}

export function importAesKey(rawBytes) {
  return crypto.subtle.importKey("raw", rawBytes, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt"
  ]);
}

/** Any JSON value -> { iv, ct } (both base64). */
export async function encryptJson(key, value) {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    enc.encode(JSON.stringify(value))
  );
  return { iv: toB64(iv), ct: toB64(ct) };
}

/** { iv, ct } -> the original JSON value. Throws on a wrong key or tampering. */
export async function decryptJson(key, box) {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64(box.iv) },
    key,
    fromB64(box.ct)
  );
  return JSON.parse(dec.decode(plain));
}

/** Hex SHA-256, used to recognise a live sessionKey without storing it in clear. */
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
