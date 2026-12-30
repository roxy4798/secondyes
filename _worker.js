/* SecondYes backend — Cloudflare Pages advanced mode (_worker.js).
 *
 * SANDBOX ONLY, no real money, ever. There is no real-money payment
 * rail. Two routes do fetch externally, and only those two:
 * GET /api/testnet reads the Base Sepolia public RPC, and
 * POST /api/testnet-execute (valid catalog receipt required) uses the
 * Base Vibenet devnet RPC + faucet to send worthless test ETH.
 * Every response says realMoney:false.
 *
 * Routes:
 *   GET  /api/health          liveness + honest capability labels
 *   GET  /api/quote?payee=..&tool=..  deterministic sandbox catalog quote (read;
 *                             the read_quote action uses this, never a POST
 *                             before visitor consent)
 *   POST /api/quote           same quote, kept for the Judge checks
 *   POST /api/verify-receipt  server-side ECDSA P-256 receipt verification
 *   POST /api/execute         sandbox execution of a verified receipt,
 *                             idempotent per canonical terms + fingerprint,
 *                             nonce replay refused within this isolate
 *   GET  /api/log             hash-linked execution log (this isolate only)
 *   GET  /api/testnet         Base Sepolia read-only chain check
 *   POST /api/testnet-execute Base Vibenet devnet transfer of worthless
 *                             test ETH; body {receipt} with a valid
 *                             catalog receipt is required before any drip
 *   *    (anything else)      delegated to env.ASSETS (the static site)
 *
 * A verified receipt proves a key signed the exact terms; it does not
 * prove who owns that key, and whoever holds a receipt can present it
 * until expiry. Wording everywhere must stay at that strength.
 *
 * Receipt format is byte-compatible with the p54 frontend
 * (engine.p62r2-20261230.js + signer.p62r2-20261230.js):
 *   receipt = { v:2, terms, canonical, signature, publicKeyB64,
 *               fingerprint, createdAt? }
 *   terms   = { v:2, amountCents, currency, payee, tool, expiry, nonce }
 *   canonical = length-prefixed join of
 *               ["secondyes", v, amountCents, currency, payee, tool,
 *                expiry, nonce]  e.g. "9:secondyes|1:2|3:980|..."
 *   signature = base64 raw ECDSA P-256 / SHA-256 signature (64 bytes)
 *   publicKeyB64 = base64 SPKI public key (91 bytes)
 *   fingerprint = first 8 bytes of SHA-256(SPKI), hex (16 chars)
 *
 * Storage honesty: executions + spent nonces + the hash-linked log +
 * testnet spends live in module-scope Maps, i.e. one worker isolate's
 * memory. That is ephemeral and NOT shared across isolates/colos and
 * NOT durable across restarts, so replay refusal, the log, rate
 * limits, drip caps and the testnet cache are per-isolate only and
 * must never be claimed as global. executionId is content-addressed
 * (hash of canonical terms + signer fingerprint), so the same signed
 * terms always map to the same executionId even in a fresh isolate;
 * the `replayed` flag / `recordedAt` / chain position can differ
 * there. A production version must move this to a Durable Object
 * (atomic check-and-set) or D1 with a unique constraint — KV alone is
 * eventually consistent and not enough. That needs a deploy-time
 * binding this file cannot create, so until then every response keeps
 * the honest label (storage:"ephemeral-isolate-memory", durable:false).
 *
 * Receipt spend is one registry across both execute routes: one
 * signed receipt buys at most one sandbox execution record and at
 * most one faucet drip in this isolate, however often it is
 * presented; repeats return the same record/result (idempotent
 * replay), and the same key+nonce under different terms is refused
 * on both routes. A receipt is self-mintable — anyone can generate a
 * key and sign catalog terms — so the gate proves a signed yes for
 * exact catalog terms, never identity. Faucet abuse is bounded, not
 * eliminated, by per-isolate drip caps (global / per-IP /
 * per-fingerprint per hour, see constants) plus the 3/minute/IP
 * route limit; rotating IPs or isolates raises the effective total,
 * and no wording may claim otherwise.
 */

const BUILD_MARKER = "p68-20261230";
const VERSION = "secondyes-worker-5-" + BUILD_MARKER;
const MAX_BODY_BYTES = 16384; // same cap the checker UI uses
const MAX_CENTS = 100000000; // same cap as engine/signer
const MAX_STORE_ENTRIES = 1000; // full execution records retained
const MAX_TOMBSTONES = 20000; // evicted-execution + spent-nonce hashes
const PER_IP_STORE_CAP = 25; // full records per IP before self-eviction
const PER_FP_STORE_CAP = 25; // full records per signer fingerprint
const NONCE_TOMBSTONE_TTL_SECS = 172800; // 48h past receipt expiry, like the page signer
const QUOTE_BUCKET_SECS = 300;
const QUOTE_TTL_SECS = 900; // ~ the frontend's 14m59s hold
const EXECUTE_MAX_WINDOW_SECS = 900; // execute only inside the quote window
/* Faucet drip caps per isolate per rolling hour. A receipt is
 * self-mintable, so these caps — not the signature — are what bound
 * amplification in this isolate. Sized so Judge runs (one drip each)
 * fit comfortably while IP rotation inside one isolate does not. */
const DRIP_CAP_GLOBAL_PER_HOUR = 30;
const DRIP_CAP_PER_IP_PER_HOUR = 10;
const DRIP_CAP_PER_FP_PER_HOUR = 6;
const TESTNET_QUEUE_CAP = 4; // running + waiting; beyond -> 503
const TESTNET_DEADLINE_MS = 40000; // total per run, inside Judge's 45s
const EXECUTE_QUEUE_CAP = 100;
const TESTNET_READ_CACHE_MS = 20000; // /api/testnet upstream coalescing

/* Deterministic sandbox catalog — mirrors data.p62r2-20261230.js exactly.
 * Unknown payee/tool pairs are refused (422); prices are never invented
 * and never fetched live. quotedCents is the earlier quote, amountCents
 * is the current sandbox amount the owner would sign. */
const CATALOG = Object.freeze([
  Object.freeze({ payee: "corner-shop", tool: "shop.checkout", currency: "USD", quotedCents: 900, amountCents: 980 }),
  Object.freeze({ payee: "design-tool", tool: "billing.renew", currency: "USD", quotedCents: 1800, amountCents: 1800 }),
  Object.freeze({ payee: "m-alvarez", tool: "stripe.refund", currency: "USD", quotedCents: 7500, amountCents: 7500 }),
  Object.freeze({ payee: "airline", tool: "travel.rebook", currency: "USD", quotedCents: 33100, amountCents: 34218 }),
]);

/* Sandbox policy mirrors data.p62r2-20261230.js and is fixed server-side:
 * callers cannot pass their own policy, so nobody can dictate "auto"
 * for themselves. */
const DEFAULT_POLICY = Object.freeze({
  limitCents: 5000,
  knownPayees: Object.freeze(["corner-shop", "design-tool"]),
  askOnPriceChange: true,
});

const enc = new TextEncoder();

/* ---- ephemeral sandbox store (see header note) ---- */
const executionsByReceiptHash = new Map(); // receiptHash -> {record, ip, fingerprint, expiry}
const executionTombstones = new Map(); // receiptHash -> minimal evicted record
const spentNonces = new Map(); // sha256(fingerprint:nonce) -> {receiptHash, retainUntilEpochSec}
const testnetSpends = new Map(); // receiptHash -> partial/success spend (never serialized raw)
const dripEvents = []; // {atMs, ip, fingerprint} rolling hour, this isolate
const chainLog = []; // public hash-linked log entries (no nonce/fingerprint)
let chainHead = "0".repeat(64); // legacy entry hash chain (Judge recomputes it)
let publicChainHead = "0".repeat(64); // public log chain, recomputable from /api/log
let chainTotal = 0; // executions ever recorded in this isolate

/* Promise-chain mutexes. Sandbox execute serializes its critical
 * section so concurrent executes cannot fork the hash chain;
 * testnet-execute serializes whole runs so the same receipt cannot
 * drip twice concurrently and faucet use stays one at a time. */
let executeQueue = Promise.resolve();
let executeActive = 0; // running + waiting
function withExecuteLock(fn) {
  const run = executeQueue.then(fn, fn);
  executeQueue = run.catch(() => {});
  return run;
}
let testnetQueue = Promise.resolve();
let testnetActive = 0; // running + waiting, capped by TESTNET_QUEUE_CAP
function withTestnetLock(fn) {
  const run = testnetQueue.then(fn, fn);
  testnetQueue = run.catch(() => {});
  return run;
}

/* Rate limiting: token bucket per ip + route class, per isolate.
 * Classes keep health/read traffic from eating the execute budget and
 * keep testnet-execute (faucet) far stricter than everything else.
 * Only cf-connecting-ip is trusted (Cloudflare sets it and strips
 * client copies); x-forwarded-for is never read, so rotating it
 * cannot mint fresh buckets behind another proxy or in preview.
 * Without a cf header every caller shares one "unknown-shared"
 * bucket per class: stricter, never looser. Bucket storage is capped
 * per class; when a class is full, refilled (idle) buckets go first,
 * then the least-recently-updated bucket in that class — a new
 * legitimate IP is admitted instead of failing closed, at the price
 * that an evicted IP's counter resets. That trade is bounded by the
 * per-class cap: resetting yourself costs filling the whole class. */
const RATE_LIMITS = Object.freeze({
  health: 600,
  read: 180,
  quote: 180,
  verify: 180,
  bridge: 60, // quote/verify arriving from the /bridge frame
  execute: 60,
  "testnet-execute": 3,
  unknown: 180,
});
const RATE_BUCKET_CAPS = Object.freeze({
  health: 1000, read: 2000, quote: 2000, verify: 2000, bridge: 1000,
  execute: 2000, "testnet-execute": 2000, unknown: 500,
});
function clientIp(request) {
  const cf = request.headers.get("cf-connecting-ip") || "";
  return /^[0-9a-fA-F:.]{2,45}$/.test(cf) ? cf : "unknown-shared";
}
function routeClass(request, path) {
  if (path === "/api/health") return "health";
  if (path === "/api/testnet-execute") return "testnet-execute";
  if (path === "/api/execute") return "execute";
  if (path === "/api/verify-receipt" || path === "/api/quote") {
    // Bridge-frame traffic gets its own smaller class so an embedding
    // site cannot spend the visitor's main quote/verify budget. The
    // referer can be omitted by a direct caller, so this is quota
    // separation, not a security boundary; the bridge frame also
    // caps itself (bridge/bridge-actions.js).
    try {
      const ref = new URL(request.headers.get("referer") || "");
      if (ref.pathname === "/bridge" || ref.pathname.startsWith("/bridge/"))
        return "bridge";
    } catch (e) {}
    return path === "/api/quote" ? "quote" : "verify";
  }
  if (path === "/api/log" || path === "/api/testnet") return "read";
  return "unknown";
}
const rateBuckets = new Map(); // `${ip}|${class}` -> {tokens, updatedMs}
function rateCheck(request, path) {
  const cls = routeClass(request, path);
  const limit = RATE_LIMITS[cls];
  const ip = clientIp(request);
  const key = ip + "|" + cls;
  const nowMs = Date.now();
  const refillPerMs = limit / 60000;
  let b = rateBuckets.get(key);
  if (!b) {
    const cap = RATE_BUCKET_CAPS[cls];
    const suffix = "|" + cls;
    let classCount = 0;
    for (const k of rateBuckets.keys()) if (k.endsWith(suffix)) classCount++;
    if (classCount >= cap) {
      // Prune idle (fully refilled) buckets of this class first.
      for (const [k, v] of rateBuckets) {
        if (!k.endsWith(suffix)) continue;
        if (Math.min(limit, v.tokens + (nowMs - v.updatedMs) * refillPerMs) >= limit) {
          rateBuckets.delete(k); classCount--;
        }
        if (classCount < cap) break;
      }
      // Still full: evict least-recently-updated buckets of this class
      // so a new IP is not locked out by bucket stuffing.
      while (classCount >= cap) {
        let lruKey = null, lruMs = Infinity;
        for (const [k, v] of rateBuckets) {
          if (k.endsWith(suffix) && v.updatedMs < lruMs) { lruMs = v.updatedMs; lruKey = k; }
        }
        if (!lruKey) break;
        rateBuckets.delete(lruKey); classCount--;
      }
    }
    b = { tokens: limit, updatedMs: nowMs };
    rateBuckets.set(key, b);
  }
  b.tokens = Math.min(limit, b.tokens + (nowMs - b.updatedMs) * refillPerMs);
  b.updatedMs = nowMs;
  if (b.tokens < 1) {
    return {
      limited: true, limit: limit, remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil((1 - b.tokens) / (refillPerMs * 1000))),
    };
  }
  b.tokens -= 1;
  return { limited: false, limit: limit, remaining: Math.floor(b.tokens), retryAfterSec: 0 };
}
function applyRateHeaders(res, rate) {
  res.headers.set("x-ratelimit-limit", String(rate.limit));
  res.headers.set("x-ratelimit-remaining", String(rate.remaining));
  if (rate.limited) res.headers.set("retry-after", String(rate.retryAfterSec));
  return res;
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "x-frame-options": "DENY",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "cross-origin-resource-policy": "same-origin",
      "cross-origin-opener-policy": "same-origin",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
    },
  });
}

function fail(status, error, extra) {
  return json(Object.assign(
    { ok: false, mode: "sandbox", realMoney: false, error: error },
    extra || {}
  ), status);
}

function isCents(n) {
  return typeof n === "number" && Number.isFinite(n) &&
    Math.floor(n) === n && n >= 0 && n <= MAX_CENTS;
}
function isText(s, max) {
  return typeof s === "string" && s.length > 0 && s.length <= (max || 128);
}

function catalogEntry(payee, tool) {
  for (const e of CATALOG) if (e.payee === payee && e.tool === tool) return e;
  return null;
}

/* Mirror of engine.evaluate (p54). */
function evaluate(policy, req) {
  const reasons = [];
  if (req.amountCents > policy.limitCents) reasons.push("above-limit");
  if (policy.knownPayees.indexOf(req.payee) === -1) reasons.push("new-payee");
  if (policy.askOnPriceChange && req.quotedCents !== undefined &&
      req.amountCents !== req.quotedCents) reasons.push("price-changed");
  return { action: reasons.length ? "ask" : "auto", reasons: reasons };
}

/* Canonical terms — identical construction to engine.canonicalTerms and
 * signer.canonicalFromTerms (length prefix = JS string length). */
function canonicalTerms(t) {
  return ["secondyes", t.v, t.amountCents, t.currency, t.payee, t.tool,
          t.expiry, t.nonce]
    .map((v) => { const s = String(v); return s.length + ":" + s; })
    .join("|");
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return Array.from(new Uint8Array(digest))
    .map((x) => x.toString(16).padStart(2, "0")).join("");
}

/* Length-prefixed field join, same anti-ambiguity shape as canonical
 * terms, so no field value can smuggle a boundary into a hash. */
function hashFields(fields) {
  return fields
    .map((v) => { const s = String(v); return s.length + ":" + s; })
    .join("|");
}

/* Idempotency identity of a receipt: canonical terms + signer
 * fingerprint. The signature bytes are deliberately excluded, so a
 * retry that re-signs the same terms with the same key (ECDSA
 * signatures differ every time) maps to the same execution instead of
 * looking like a nonce replay. The signature is still verified first. */
async function receiptHashFor(canonical, fingerprint) {
  return sha256Hex(hashFields(["secondyes-receipt", canonical, fingerprint]));
}

function unb64(s) {
  const bin = atob(s);
  const b = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
  return b;
}
function b64encode(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
/* Canonical base64 only, exact byte count: unpadded or otherwise
 * non-canonical encodings of the same bytes are refused, so one
 * signature/key has exactly one accepted text form. */
function isCanonicalB64(s, bytes) {
  if (typeof s !== "string") return false;
  const groups = Math.ceil(bytes / 3), pad = groups * 3 - bytes;
  if (s.length !== groups * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return false;
  if (pad === 0 && s.indexOf("=") !== -1) return false;
  if (pad > 0 && s.slice(-pad) !== "=".repeat(pad)) return false;
  try {
    const raw = unb64(s);
    return raw.length === bytes && b64encode(raw) === s;
  } catch (e) { return false; }
}
/* Spent-nonce identity is a hash, so raw nonces are never stored in
 * the registry or shown in the public log. */
async function nonceKeyHashFor(fingerprint, nonce) {
  return sha256Hex(hashFields(["secondyes-nonce", fingerprint, nonce]));
}

const TERMS_KEYS = ["v", "amountCents", "currency", "payee", "tool",
                    "expiry", "nonce"];

/* Server-side receipt verification. Same checks and error codes as
 * signer.verifyReceipt, plus two stricter server rules that can only
 * reject more: unknown terms keys are refused (they are not covered by
 * the signature, so they must not be smuggled in), and the decoded
 * signature/SPKI must be exactly 64/91 bytes for P-256. */
async function verifyReceipt(receipt, nowEpochSec) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
      receipt.v !== 2 || !receipt.terms ||
      typeof receipt.terms !== "object" || Array.isArray(receipt.terms))
    return { ok: false, error: "bad-receipt-schema" };
  for (const k of Object.keys(receipt))
    if (["v","terms","canonical","signature","publicKeyB64","fingerprint","createdAt"].indexOf(k) === -1)
      return { ok: false, error: "bad-receipt-schema" };
  const t = receipt.terms;
  for (const k of Object.keys(t))
    if (TERMS_KEYS.indexOf(k) === -1)
      return { ok: false, error: "bad-terms-schema" };
  if (t.v !== 2 || !Number.isInteger(t.amountCents) ||
      t.amountCents <= 0 || t.amountCents > MAX_CENTS ||
      typeof t.currency !== "string" || !/^[A-Z]{3}$/.test(t.currency) ||
      !isText(t.payee) || !isText(t.tool) ||
      !Number.isInteger(t.expiry) || t.expiry <= 0 ||
      t.expiry > nowEpochSec + 86400 ||
      typeof t.nonce !== "string" || t.nonce.length < 16 ||
      t.nonce.length > 64 ||
      [t.payee, t.tool, t.nonce, t.currency].some(
        (s) => typeof s === "string" && s.isWellFormed && !s.isWellFormed()))
    return { ok: false, error: "bad-terms-schema" };
  /* createdAt is not covered by the signature, so validate its shape
   * strictly: integer epoch seconds, or the ISO-8601 string the page
   * sends. Objects/arrays/garbage/far-future values are refused. */
  if (receipt.createdAt !== undefined) {
    let createdEpochSec = null;
    if (Number.isInteger(receipt.createdAt)) {
      createdEpochSec = receipt.createdAt;
    } else if (typeof receipt.createdAt === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(receipt.createdAt)) {
      const parsed = Date.parse(receipt.createdAt);
      if (Number.isFinite(parsed)) createdEpochSec = Math.floor(parsed / 1000);
    }
    if (createdEpochSec === null || createdEpochSec < 1577836800 ||
        createdEpochSec > nowEpochSec + 300 ||
        createdEpochSec > t.expiry + 300)
      return { ok: false, error: "bad-created-at" };
  }
  if (t.expiry <= nowEpochSec) return { ok: false, error: "receipt-expired" };
  if (!isCanonicalB64(receipt.signature, 64) ||
      !isCanonicalB64(receipt.publicKeyB64, 91))
    return { ok: false, error: "bad-key-or-signature" };
  let sigBytes, spkiBytes;
  try {
    sigBytes = unb64(receipt.signature);
    spkiBytes = unb64(receipt.publicKeyB64);
  } catch (e) {
    return { ok: false, error: "bad-key-or-signature" };
  }
  if (sigBytes.length !== 64 || spkiBytes.length !== 91)
    return { ok: false, error: "bad-key-or-signature" };
  if (typeof receipt.fingerprint !== "string" ||
      !/^[0-9a-f]{16}$/.test(receipt.fingerprint))
    return { ok: false, error: "bad-fingerprint" };
  try {
    const digest = await crypto.subtle.digest("SHA-256", spkiBytes);
    const fp = Array.from(new Uint8Array(digest).slice(0, 8))
      .map((x) => x.toString(16).padStart(2, "0")).join("");
    if (fp !== receipt.fingerprint)
      return { ok: false, error: "fingerprint-mismatch" };
  } catch (e) {
    return { ok: false, error: "bad-public-key" };
  }
  const canonical = canonicalTerms(t);
  if (receipt.canonical !== canonical)
    return { ok: false, error: "terms-tampered" };
  let ok = false;
  try {
    const key = await crypto.subtle.importKey(
      "spki", spkiBytes, { name: "ECDSA", namedCurve: "P-256" },
      false, ["verify"]);
    ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, key, sigBytes,
      enc.encode(canonical));
  } catch (e) {
    ok = false;
  }
  return ok
    ? { ok: true, error: null, canonical: canonical }
    : { ok: false, error: "bad-signature" };
}

/* Duplicate object keys at any depth are refused instead of letting
 * JSON.parse silently keep the last value. Small scanner over the
 * raw text (string escapes and \uXXXX keys decoded for comparison);
 * it only answers dup/not-dup, JSON.parse still does real parsing. */
function hasDuplicateJsonKeys(text) {
  let i = 0;
  const n = text.length;
  function ws() { while (i < n && " \t\n\r".indexOf(text[i]) !== -1) i++; }
  function parseString() {
    // text[i] === '"'; returns decoded string or null on malformed
    let out = "";
    i++;
    while (i < n) {
      const c = text[i++];
      if (c === '"') return out;
      if (c === "\\") {
        const e = text[i++];
        if (e === "u") {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(parseInt(hex, 16)); i += 4;
        } else if ('"/\\bfnrt'.indexOf(e) !== -1) {
          out += { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }[e] || e;
        } else return null;
      } else out += c;
    }
    return null;
  }
  function parseValue() {
    ws();
    if (i >= n) return false;
    const c = text[i];
    if (c === "{") {
      i++; ws();
      const keys = new Set();
      if (text[i] === "}") { i++; return false; }
      for (;;) {
        ws();
        if (text[i] !== '"') return false;
        const key = parseString();
        if (key === null) return false;
        if (keys.has(key)) return true;
        keys.add(key);
        ws();
        if (text[i] !== ":") return false;
        i++;
        if (parseValue()) return true;
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return false; }
        return false;
      }
    }
    if (c === "[") {
      i++; ws();
      if (text[i] === "]") { i++; return false; }
      for (;;) {
        if (parseValue()) return true;
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return false; }
        return false;
      }
    }
    if (c === '"') { parseString(); return false; }
    while (i < n && ",}] \t\n\r".indexOf(text[i]) === -1) i++;
    return false;
  }
  try { return parseValue(); } catch (e) { return false; }
}

async function readJsonBody(request) {
  const ct = request.headers.get("content-type") || "";
  if (!/^application\/json(\s*;.*)?$/i.test(ct))
    return { error: fail(415, "expected-application-json") };
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES)
    return { error: fail(413, "body-too-large") };
  let text = "";
  if (request.body && request.body.getReader) {
    const reader = request.body.getReader();
    const dec = new TextDecoder();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch (e) {}
        return { error: fail(413, "body-too-large") };
      }
      text += dec.decode(value, { stream: true });
    }
    text += dec.decode();
  } else {
    text = await request.text();
    if (enc.encode(text).length > MAX_BODY_BYTES)
      return { error: fail(413, "body-too-large") };
  }
  if (hasDuplicateJsonKeys(text))
    return { error: fail(400, "duplicate-json-key") };
  try {
    return { value: JSON.parse(text) };
  } catch (e) {
    return { error: fail(400, "invalid-json") };
  }
}

/* Body is either {receipt} (only key) or the receipt object directly.
 * Unknown wrapper fields are refused instead of silently ignored.
 * Returns {receipt} or {error: Response}. With requireWrapper, only
 * the {receipt} shape is accepted (testnet-execute). */
function receiptFromBody(body, requireWrapper) {
  if (body && typeof body === "object" && !Array.isArray(body) &&
      "receipt" in body) {
    if (Object.keys(body).length !== 1 ||
        !body.receipt || typeof body.receipt !== "object" ||
        Array.isArray(body.receipt))
      return { error: fail(400, "invalid-receipt-request",
        { hint: "send {receipt} with no other fields" }) };
    return { receipt: body.receipt };
  }
  if (requireWrapper)
    return { error: fail(400, "receipt-required",
      { hint: "send {receipt}: a valid signed catalog receipt is required before any devnet drip" }) };
  return { receipt: body };
}

/* Shared gate for both execute routes: signature verifies, terms are
 * exactly a catalog entry at the catalog amount, and expiry is inside
 * the quote window (<=900s). Returns {receiptHash, entry} or
 * {error: Response}. extraFields are merged into every refusal. */
async function catalogReceiptGate(receipt, nowEpochSec, extraFields) {
  const result = await verifyReceipt(receipt, nowEpochSec);
  if (!result.ok)
    return { error: fail(422, result.error,
      Object.assign({ verified: false }, extraFields)) };
  const t = receipt.terms;
  const entry = catalogEntry(t.payee, t.tool);
  if (!entry || entry.currency !== t.currency ||
      entry.amountCents !== t.amountCents)
    return { error: fail(422, "not-a-sandbox-quote",
      Object.assign({ verified: true }, extraFields)) };
  if (t.expiry - nowEpochSec > EXECUTE_MAX_WINDOW_SECS)
    return { error: fail(422, "expiry-too-far-for-sandbox-execute",
      Object.assign({ verified: true,
        maxWindowSecs: EXECUTE_MAX_WINDOW_SECS }, extraFields)) };
  return {
    entry: entry,
    canonical: result.canonical,
    receiptHash: await receiptHashFor(result.canonical, receipt.fingerprint),
  };
}

function handleHealth() {
  return json({
    ok: true,
    service: "secondyes",
    version: VERSION,
    build: BUILD_MARKER,
    mode: "sandbox",
    realMoney: false,
    paymentRail: null,
    devnetRail: "Base Vibenet (worthless test ETH)",
    testnetReadRail: "Base Sepolia (read-only)",
    serverTimeEpochSec: Math.floor(Date.now() / 1000),
    endpoints: {
      "GET /api/health": "this document",
      "GET /api/quote?payee=corner-shop&tool=shop.checkout": "deterministic sandbox catalog quote (read-only)",
      "POST /api/quote": "same deterministic sandbox catalog quote",
      "POST /api/verify-receipt": "ECDSA P-256 receipt verification",
      "POST /api/execute": "sandbox execution, idempotent per canonical terms + fingerprint",
      "GET /api/log": "hash-linked sandbox execution log (one isolate only, ephemeral)",
      "GET /api/testnet": "Base Sepolia read-only chain check, sends nothing",
      "POST /api/testnet-execute": "Base Vibenet devnet transfer of worthless test ETH; valid catalog receipt in {receipt} required",
    },
    capabilities: {
      quote: "deterministic-sandbox-catalog-v1 (no live prices)",
      verify: "ECDSA P-256 / SHA-256 over canonical terms; proves a key signed, not who owns that key",
      sandboxExecute: "sandbox record only; no payment is sent; one receipt records at most one execution in this isolate, repeats return the same record",
      devnetExecute: "real signed transfer on Base Vibenet devnet with worthless test ETH, gated by a valid catalog receipt; one receipt drips at most once in this isolate; state can reset",
      receiptGate: "a receipt is self-mintable (anyone can generate a key and sign catalog terms); it proves a signed yes for exact terms, never identity",
      faucetCapsPerIsolatePerHour: {
        global: DRIP_CAP_GLOBAL_PER_HOUR,
        perIp: DRIP_CAP_PER_IP_PER_HOUR,
        perFingerprint: DRIP_CAP_PER_FP_PER_HOUR,
        note: "per isolate only; rotating IPs or isolates raises the effective total",
      },
      externalFetch: "only /api/testnet (Base Sepolia RPC) and /api/testnet-execute (Base Vibenet RPC + faucet)",
      storage: "ephemeral-isolate-memory",
      durable: false,
    },
  });
}

async function handleQuote(request) {
  let b;
  if (request.method === "GET") {
    // Read-only form for the read_quote action: catalog pair in the
    // query string, no body, nothing changes. Unknown or repeated
    // parameters are refused, same strictness as the POST body.
    const params = new URL(request.url).searchParams;
    const allowed = ["payee", "tool", "amountCents", "currency"];
    for (const key of params.keys()) {
      if (allowed.indexOf(key) === -1 || params.getAll(key).length !== 1)
        return fail(400, "invalid-quote-request",
          { hint: "send ?payee=..&tool=.. with optional amountCents and currency; no other parameters, policy is fixed server-side" });
    }
    b = { payee: params.get("payee"), tool: params.get("tool") };
    if (params.has("currency")) b.currency = params.get("currency");
    if (params.has("amountCents")) {
      const raw = params.get("amountCents");
      b.amountCents = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
    }
  } else {
    const body = await readJsonBody(request);
    if (body.error) return body.error;
    b = body.value;
  }
  if (!b || typeof b !== "object" || Array.isArray(b) ||
      !isText(b.payee) || !isText(b.tool) ||
      Object.keys(b).some((k) =>
        ["payee", "tool", "amountCents", "currency"].indexOf(k) === -1))
    return fail(400, "invalid-quote-request",
      { hint: "send {payee, tool, amountCents?, currency?}; no other fields, policy is fixed server-side" });
  const entry = catalogEntry(b.payee, b.tool);
  if (!entry)
    return fail(422, "unknown-sandbox-quote", {
      hint: "sandbox catalog only; prices are never invented or fetched",
      catalog: CATALOG.map((e) => ({ payee: e.payee, tool: e.tool })),
    });
  if (b.currency !== undefined && b.currency !== entry.currency)
    return fail(422, "currency-not-in-sandbox",
      { currency: entry.currency });
  if (b.amountCents !== undefined) {
    if (!isCents(b.amountCents) || b.amountCents === 0)
      return fail(400, "invalid-amount");
    if (b.amountCents !== entry.amountCents)
      return fail(409, "quote-amount-mismatch", {
        quotedCents: entry.quotedCents,
        amountCents: entry.amountCents,
        currency: entry.currency,
        hint: "the sandbox amount is fixed; sign this amount or do not sign",
      });
  }
  const policy = DEFAULT_POLICY;

  const now = Math.floor(Date.now() / 1000);
  // Bucketed expiry: identical requests inside one bucket get identical
  // responses; the quote is valid for 10-15 minutes.
  const expiresAt = Math.floor(now / QUOTE_BUCKET_SECS) * QUOTE_BUCKET_SECS
    + QUOTE_TTL_SECS;
  // quoteId binds the expiry too, so an id from an earlier bucket
  // cannot be presented as this quote.
  const quoteId = "q_" + (await sha256Hex(hashFields(
    ["secondyes-quote", entry.payee, entry.tool, entry.currency,
     entry.quotedCents, entry.amountCents, expiresAt]))).slice(0, 24);

  return json({
    ok: true,
    mode: "sandbox",
    realMoney: false,
    live: false,
    source: "deterministic-sandbox-catalog-v1",
    quote: {
      quoteId: quoteId,
      payee: entry.payee,
      tool: entry.tool,
      currency: entry.currency,
      quotedCents: entry.quotedCents,
      amountCents: entry.amountCents,
      priceChanged: entry.amountCents !== entry.quotedCents,
      expiresAtEpochSec: expiresAt,
    },
    evaluation: evaluate(policy, entry),
    // What a key on the signer's device signs if they say yes. The
    // nonce is deliberately not server-chosen: the signer's device
    // generates it, then signs canonicalTerms({...signableTerms, nonce}).
    signableTerms: {
      v: 2,
      amountCents: entry.amountCents,
      currency: entry.currency,
      payee: entry.payee,
      tool: entry.tool,
      expiry: expiresAt,
      nonce: null,
    },
    note: "Sandbox quote. No live price was checked and no payment " +
          "rail is connected.",
  });
}

async function handleVerifyReceipt(request) {
  const body = await readJsonBody(request);
  if (body.error) return body.error;
  const parsed = receiptFromBody(body.value);
  if (parsed.error) return parsed.error;
  const receipt = parsed.receipt;
  const now = Math.floor(Date.now() / 1000);
  const result = await verifyReceipt(receipt, now);
  if (!result.ok)
    return fail(422, result.error, { verified: false });
  const t = receipt.terms;
  return json({
    ok: true,
    verified: true,
    mode: "sandbox",
    realMoney: false,
    fingerprint: receipt.fingerprint,
    terms: {
      amountCents: t.amountCents,
      currency: t.currency,
      payee: t.payee,
      tool: t.tool,
      expiry: t.expiry,
      nonce: t.nonce,
    },
    note: "Signature covers exactly these terms. It proves a key " +
          "signed, not who owns that key. Verification alone spends " +
          "nothing and executes nothing.",
  });
}

/* Pruning and fair eviction. Full execution records are capped
 * (globally and per IP/fingerprint); making room evicts the oldest
 * record of the heaviest owner — an attacker filling the store
 * evicts their own records, not a legitimate user's — and the
 * evicted receipt keeps a tombstone, so presenting it again returns
 * the same executionId as a replay instead of executing twice.
 * Spent-nonce hashes are retained 48h past receipt expiry (the page
 * signer's horizon), so a nonce cannot be recycled the moment its
 * first receipt expires. Tombstone registries are themselves capped:
 * beyond MAX_TOMBSTONES the oldest-retained entries go first, which
 * is the documented residual bound of replay memory in one isolate.
 * Testnet spends are never evicted unexpired: their count is bounded
 * by the drip caps, and evicting one would allow a second drip. */
function pruneStore(nowEpochSec) {
  for (const [hash, held] of executionsByReceiptHash)
    if (held.expiry <= nowEpochSec) executionsByReceiptHash.delete(hash);
  for (const [hash, tomb] of executionTombstones)
    if (tomb.retainUntilEpochSec <= nowEpochSec) executionTombstones.delete(hash);
  for (const [key, spent] of spentNonces)
    if (spent.retainUntilEpochSec <= nowEpochSec) spentNonces.delete(key);
  while (chainLog.length &&
      (chainLog[0].expiry <= nowEpochSec || chainLog.length > MAX_STORE_ENTRIES))
    chainLog.shift();
  for (const [hash, spend] of testnetSpends)
    if (spend.retainUntilEpochSec <= nowEpochSec) testnetSpends.delete(hash);
  const cutoffMs = Date.now() - 3600000;
  while (dripEvents.length && dripEvents[0].atMs <= cutoffMs) dripEvents.shift();
}
function trimTombstones(map) {
  while (map.size > MAX_TOMBSTONES) {
    let oldestKey = null, oldestUntil = Infinity;
    for (const [k, v] of map)
      if (v.retainUntilEpochSec < oldestUntil) { oldestUntil = v.retainUntilEpochSec; oldestKey = k; }
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}
function evictExecution(receiptHash) {
  const held = executionsByReceiptHash.get(receiptHash);
  if (!held) return;
  executionsByReceiptHash.delete(receiptHash);
  executionTombstones.set(receiptHash, {
    executionId: held.record.executionId,
    status: held.record.status,
    amountCents: held.record.amountCents,
    currency: held.record.currency,
    payee: held.record.payee,
    tool: held.record.tool,
    expiry: held.record.expiry,
    receiptHash: receiptHash,
    chainEntry: held.record.chainEntry,
    publicChainEntry: held.record.publicChainEntry,
    recordedAtEpochSec: held.record.recordedAtEpochSec,
    retainUntilEpochSec: held.expiry + NONCE_TOMBSTONE_TTL_SECS,
  });
  trimTombstones(executionTombstones);
}
/* Make room for one new full record from this ip/fingerprint without
 * ever refusing a legitimate execute for store pressure: evict from
 * the owner who is over their per-owner cap, else from the heaviest
 * owner overall. Returns false only if nothing can be evicted. */
function ensureStoreRoom(ip, fingerprint) {
  for (;;) {
    let ipCount = 0, fpCount = 0;
    const byIp = new Map(), byFp = new Map();
    for (const held of executionsByReceiptHash.values()) {
      byIp.set(held.ip, (byIp.get(held.ip) || 0) + 1);
      byFp.set(held.fingerprint, (byFp.get(held.fingerprint) || 0) + 1);
      if (held.ip === ip) ipCount++;
      if (held.fingerprint === fingerprint) fpCount++;
    }
    const overIp = ipCount >= PER_IP_STORE_CAP;
    const overFp = fpCount >= PER_FP_STORE_CAP;
    const overGlobal = executionsByReceiptHash.size >= MAX_STORE_ENTRIES;
    if (!overIp && !overFp && !overGlobal) return true;
    let hasHeavyOwner = false;
    for (const held of executionsByReceiptHash.values())
      if (byIp.get(held.ip) >= PER_IP_STORE_CAP ||
          byFp.get(held.fingerprint) >= PER_FP_STORE_CAP) hasHeavyOwner = true;
    let victimHash = null, victimAt = Infinity;
    for (const [hash, held] of executionsByReceiptHash) {
      const eligible = overIp ? held.ip === ip
        : overFp ? held.fingerprint === fingerprint
        : hasHeavyOwner
          ? (byIp.get(held.ip) >= PER_IP_STORE_CAP ||
             byFp.get(held.fingerprint) >= PER_FP_STORE_CAP)
          : true; // global pressure, no heavy owner: oldest overall
      if (eligible && held.record.recordedAtEpochSec < victimAt) {
        victimAt = held.record.recordedAtEpochSec; victimHash = hash;
      }
    }
    if (!victimHash) return false;
    evictExecution(victimHash);
  }
}

async function handleExecute(request) {
  const body = await readJsonBody(request);
  if (body.error) return body.error;
  const parsed = receiptFromBody(body.value);
  if (parsed.error) return parsed.error;
  const receipt = parsed.receipt;
  const now = Math.floor(Date.now() / 1000);
  const ip = clientIp(request);

  // Sandbox execution only for catalog terms at the catalog amount,
  // inside the quote window: a valid signature over arbitrary terms
  // must not become a pretend payment to an arbitrary payee.
  const gate = await catalogReceiptGate(receipt, now,
    { executed: false, paymentSent: false });
  if (gate.error) return gate.error;
  const t = receipt.terms;
  const receiptHash = gate.receiptHash;
  const executionId = "exec_" + receiptHash.slice(0, 24);
  const nonceHash = await nonceKeyHashFor(receipt.fingerprint, t.nonce);

  if (executeActive >= EXECUTE_QUEUE_CAP) {
    const res = fail(503, "execute-queue-full",
      { verified: true, executed: false, paymentSent: false });
    res.headers.set("retry-after", "2");
    return res;
  }
  executeActive++;
  try {
  /* Critical section, serialized by mutex: checks, entry hashes
   * (read chain heads only here, after earlier executes finished)
   * and writes happen in one queue slot, so concurrent executes in
   * this isolate cannot both create an execution, both spend the
   * nonce, or fork the hash chains. Across isolates this still does
   * not hold; that needs the shared store named in the header. */
  return await withExecuteLock(async () => {
  const lockedNow = Math.floor(Date.now() / 1000);
  if (t.expiry <= lockedNow)
    return fail(422, "receipt-expired",
      { verified: true, executed: false, paymentSent: false });
  pruneStore(lockedNow);
  const existing = executionsByReceiptHash.get(receiptHash);
  if (existing) {
    return json({
      ok: true, mode: "sandbox", realMoney: false, paymentSent: false,
      executed: true, replayed: true,
      execution: existing.record,
      storage: "ephemeral-isolate-memory", durable: false,
      note: "Same signed terms and signer key as before: same sandbox " +
            "execution returned, nothing executed twice in this " +
            "server instance, no payment sent.",
    }, 200);
  }
  const tomb = executionTombstones.get(receiptHash);
  if (tomb) {
    const { retainUntilEpochSec, ...minimal } = tomb;
    return json({
      ok: true, mode: "sandbox", realMoney: false, paymentSent: false,
      executed: true, replayed: true,
      execution: Object.assign(minimal, { evicted: true }),
      storage: "ephemeral-isolate-memory", durable: false,
      note: "This receipt already executed in this server instance; " +
            "its full record was evicted under store pressure, so " +
            "the same execution is returned from its tombstone and " +
            "nothing executed twice. No payment sent.",
    }, 200);
  }
  const nonceOwner = spentNonces.get(nonceHash);
  if (nonceOwner && nonceOwner.receiptHash !== receiptHash)
    return fail(409, "nonce-replay",
      { verified: true, executed: false, paymentSent: false });
  // Store pressure evicts the heaviest owner's oldest record into a
  // tombstone; it never refuses this execute with store-full.
  ensureStoreRoom(ip, receipt.fingerprint);

  const prev = chainHead;
  const publicPrev = publicChainHead;
  const record = {
    executionId: executionId,
    status: "sandbox-executed",
    amountCents: t.amountCents,
    currency: t.currency,
    payee: t.payee,
    tool: t.tool,
    nonce: t.nonce,
    expiry: t.expiry,
    fingerprint: receipt.fingerprint,
    receiptHash: receiptHash,
    recordedAtEpochSec: lockedNow,
    chainPrev: prev,
  };
  // Legacy entry hash covers every entry field, timestamp included
  // (the Judge check recomputes exactly this). It contains the nonce
  // and fingerprint, so it is only returned to the receipt presenter.
  record.chainEntry = await sha256Hex(hashFields([
    "secondyes-log-entry", prev, record.executionId, record.status,
    record.amountCents, record.currency, record.payee, record.tool,
    record.nonce, record.expiry, record.fingerprint,
    record.receiptHash, record.recordedAtEpochSec,
  ]));
  // Public log entry hash covers only fields /api/log returns (no
  // nonce, no fingerprint), so anyone can recompute the public chain
  // from the log response alone.
  record.publicChainPrev = publicPrev;
  record.publicChainEntry = await sha256Hex(hashFields([
    "secondyes-public-log-entry", publicPrev, record.executionId,
    record.status, record.amountCents, record.currency, record.payee,
    record.tool, record.expiry, record.receiptHash,
    record.recordedAtEpochSec,
  ]));
  executionsByReceiptHash.set(receiptHash,
    { record: record, ip: ip, fingerprint: receipt.fingerprint, expiry: t.expiry });
  spentNonces.set(nonceHash, {
    receiptHash: receiptHash,
    retainUntilEpochSec: t.expiry + NONCE_TOMBSTONE_TTL_SECS,
  });
  trimTombstones(spentNonces);
  chainLog.push({
    executionId: record.executionId, status: record.status,
    amountCents: record.amountCents, currency: record.currency,
    payee: record.payee, tool: record.tool,
    expiry: record.expiry, receiptHash: record.receiptHash,
    recordedAtEpochSec: record.recordedAtEpochSec,
    prev: publicPrev, entry: record.publicChainEntry,
  });
  chainHead = record.chainEntry;
  publicChainHead = record.publicChainEntry;
  chainTotal++;

  return json({
    ok: true, mode: "sandbox", realMoney: false, paymentSent: false,
    executed: true, replayed: false,
    execution: record,
    storage: "ephemeral-isolate-memory", durable: false,
    note: "Sandbox execution record only, in this server instance. " +
          "No real-money payment rail is connected and no money moved.",
  }, 201);
  });
  } finally {
    executeActive--;
  }
}

function handleLog() {
  pruneStore(Math.floor(Date.now() / 1000));
  const entries = chainLog.slice(-50);
  // Anchor is the hash the first returned entry points back to, so
  // anchor -> entries -> head verifies from this response alone.
  const anchor = entries.length ? entries[0].prev : publicChainHead;
  return json({ ok: true, mode: "sandbox", realMoney: false,
    storage: "ephemeral-isolate-memory", durable: false,
    anchor: anchor, head: publicChainHead,
    count: chainLog.length, totalCount: chainTotal,
    returned: entries.length,
    truncated: chainLog.length > entries.length,
    entries: entries,
    hashFields: ["secondyes-public-log-entry", "prev", "executionId",
      "status", "amountCents", "currency", "payee", "tool", "expiry",
      "receiptHash", "recordedAtEpochSec"],
    note: "Hash-linked sandbox execution log within this one server " +
          "instance only. Each entry hash is SHA-256 over the " +
          "length-prefixed hashFields values in order, so editing a " +
          "returned entry breaks its hash and the chain from anchor " +
          "to head can be recomputed from this response. Nonces and " +
          "signer fingerprints are not published here. The head is " +
          "not signed, the log is not shared across isolates, older " +
          "entries are pruned, and it resets when the isolate " +
          "restarts. It is not tamper-proof against the server " +
          "operator." });
}

let testnetReadCache = null; // {expiresAtMs, body}
let testnetReadInFlight = null;
async function handleTestnet() {
  // Cross-origin <img> hits and refresh storms share one upstream
  // read per cache window instead of burning two RPC calls each.
  if (testnetReadCache && testnetReadCache.expiresAtMs > Date.now())
    return json(Object.assign({}, testnetReadCache.body, { cached: true }));
  if (testnetReadInFlight) {
    const shared = await testnetReadInFlight;
    return json(Object.assign({}, shared.body, { cached: true }), shared.status);
  }
  const run = handleTestnetOnce();
  testnetReadInFlight = run;
  try {
    const result = await run;
    if (result.status === 200)
      testnetReadCache = { expiresAtMs: Date.now() + TESTNET_READ_CACHE_MS, body: result.body };
    return json(Object.assign({}, result.body, { cached: false }), result.status);
  } finally {
    if (testnetReadInFlight === run) testnetReadInFlight = null;
  }
}
async function handleTestnetOnce() {
  // Read-only Base Sepolia public RPC, server-side. No wallet, no funds,
  // no transaction. Proves the rail endpoint answers; sends nothing.
  const rpc = "https://sepolia.base.org";
  const call = async (method) => {
    const r = await fetch(rpc, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: [] }),
      signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error("rpc-http-" + r.status);
    const j = await r.json();
    return j && j.result;
  };
  const hexInt = (v) =>
    (typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v))
      ? parseInt(v, 16) : null;
  try {
    const chainId = hexInt(await call("eth_chainId"));
    const blockNumber = hexInt(await call("eth_blockNumber"));
    if (chainId === null || blockNumber === null ||
        !Number.isFinite(chainId) || !Number.isFinite(blockNumber))
      return { status: 502, body: { ok: false, mode: "sandbox",
        realMoney: false, error: "testnet-rpc-invalid-result",
        network: "Base Sepolia", chainId: chainId,
        blockNumber: blockNumber, sentTransaction: false } };
    if (chainId !== 84532)
      return { status: 502, body: { ok: false, mode: "sandbox",
        realMoney: false, error: "testnet-chain-mismatch",
        network: "Base Sepolia", chainId: chainId,
        blockNumber: blockNumber, sentTransaction: false } };
    return { status: 200, body: { ok: true, mode: "testnet-read-only",
      realMoney: false, network: "Base Sepolia", chainId: chainId,
      blockNumber: blockNumber, rpc: rpc,
      sentTransaction: false,
      note: "Read-only check that the testnet rail answers. No wallet, no funds, no transaction was sent. Sandbox execution above still moves no money." } };
  } catch (e) {
    console.error("testnet-rpc-unreachable", String(e && e.message || e).slice(0, 200));
    return { status: 502, body: { ok: false, mode: "sandbox",
      realMoney: false, error: "testnet-rpc-unreachable",
      network: "Base Sepolia", sentTransaction: false } };
  }
}

const Eth=(()=>{

const P=0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N=0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX=0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY=0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const mod=(a,m)=>((a%m)+m)%m;
function inv(a,m){let x=mod(a,m),y=m,u=1n,v=0n;while(x!==0n){const q=y/x;const t=y-q*x;y=x;x=t;const s=v-q*u;v=u;u=s;}return mod(v,m);}
function add(p,q){if(!p)return q;if(!q)return p;const[x1,y1]=p,[x2,y2]=q;
  if(x1===x2&&(y1+y2)%P===0n)return null;
  const l=x1===x2?mod(3n*x1*x1*inv(2n*y1,P),P):mod((y2-y1)*inv(x2-x1,P),P);
  const x3=mod(l*l-x1-x2,P);return[x3,mod(l*(x1-x3)-y1,P)];}
function mul(k,p){let r=null,a=p||[GX,GY];k=mod(k,N);while(k>0n){if(k&1n)r=add(r,a);a=add(a,a);k>>=1n;}return r;}
const hex=b=>[...b].map(x=>x.toString(16).padStart(2,"0")).join("");
const unhex=h=>{h=h.replace(/^0x/,"");if(h.length%2)h="0"+h;const b=new Uint8Array(h.length/2);for(let i=0;i<b.length;i++)b[i]=parseInt(h.slice(i*2,i*2+2),16);return b;};
const bigBytes=(n,len)=>{const b=new Uint8Array(len);for(let i=len-1;i>=0;i--){b[i]=Number(n&255n);n>>=8n;}return b;};
const bytesBig=b=>b.reduce((a,x)=>(a<<8n)+BigInt(x),0n);
/* keccak-256 (Keccak-f[1600], rate 1088, suffix 01) */
const RC=[0x0000000000000001n,0x0000000000008082n,0x800000000000808an,0x8000000080008000n,0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,0x8000000000008009n,0x000000000000008an,0x0000000000000088n,0x0000000080008009n,0x000000008000000an,0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x000000000000800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,0x8000000080008008n];
const ROT=[0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const M64=(1n<<64n)-1n;
const rol=(x,n)=>n===0?x:((x<<BigInt(n))|(x>>BigInt(64-n)))&M64;
function keccakF(s){for(let round=0;round<24;round++){
  const C=[],D=[];for(let x=0;x<5;x++)C[x]=s[x]^s[x+5]^s[x+10]^s[x+15]^s[x+20];
  for(let x=0;x<5;x++)D[x]=C[(x+4)%5]^rol(C[(x+1)%5],1);
  for(let x=0;x<5;x++)for(let y=0;y<5;y++)s[x+5*y]^=D[x];
  const B=new Array(25).fill(0n);
  for(let x=0;x<5;x++)for(let y=0;y<5;y++)B[y+5*((2*x+3*y)%5)]=rol(s[x+5*y],ROT[x+5*y]);
  for(let x=0;x<5;x++)for(let y=0;y<5;y++)s[x+5*y]=B[x+5*y]^((~B[(x+1)%5+5*y])&B[(x+2)%5+5*y]);
  s[0]^=RC[round];}return s;}
function keccak256(data){const rate=136,s=new Array(25).fill(0n);
  const padded=[...data,1];while(padded.length%rate!==rate-1)padded.push(0);padded.push(0x80);
  for(let off=0;off<padded.length;off+=rate){
    for(let i=0;i<rate;i++){const lane=(i/8)|0;s[lane]^=BigInt(padded[off+i])<<BigInt(8*(i%8));}
    keccakF(s);}
  const out=new Uint8Array(32);
  for(let i=0;i<32;i++)out[i]=Number((s[(i/8)|0]>>BigInt(8*(i%8)))&255n);
  return out;}
function addressFromPriv(priv){const[x,y]=mul(priv);return "0x"+hex(keccak256(new Uint8Array([...bigBytes(x,32),...bigBytes(y,32)])).slice(12));}
function signHash(priv,hash){const z=mod(bytesBig(hash),N);
  for(;;){const k=mod(bytesBig(crypto.getRandomValues(new Uint8Array(32))),N-1n)+1n;
    const[x]=mul(k);const r=mod(x,N);if(r===0n)continue;
    let s=mod(inv(k,N)*(z+r*priv),N);if(s===0n)continue;
    let v=(yParity(x,k));if(s>N/2n){s=N-s;v^=1;}
    return{r,s,v};}}
function yParity(x,k){const pt=mul(k);return Number(pt[1]&1n)^(x>=N?2:0);}
function rlp(item){
  if(Array.isArray(item)){const payload=item.map(rlp);const len=payload.reduce((a,b)=>a+b.length,0);
    return new Uint8Array([...lenPrefix(len,0xc0),...payload.flatMap(b=>[...b])]);}
  const b=item instanceof Uint8Array?item:unhex(item);
  if(b.length===1&&b[0]<0x80)return b;
  return new Uint8Array([...lenPrefix(b.length,0x80),...b]);}
function lenPrefix(len,offset){if(len<56)return[offset+len];
  const lb=[];let n=len;while(n>0){lb.unshift(n&255);n>>=8;}return[offset+55+lb.length,...lb];}
const numBytes=n=>{n=BigInt(n);if(n===0n)return new Uint8Array(0);const b=[];while(n>0n){b.unshift(Number(n&255n));n>>=8n;}return new Uint8Array(b);};
/* EIP-1559 transfer. tx={chainId,nonce,maxPriorityFeePerGas,maxFeePerGas,gasLimit,to,value} */
function signTx(priv,tx){
  const fields=[numBytes(tx.chainId),numBytes(tx.nonce),numBytes(tx.maxPriorityFeePerGas),
    numBytes(tx.maxFeePerGas),numBytes(tx.gasLimit),unhex(tx.to),numBytes(tx.value),
    new Uint8Array(0),[]];
  const unsigned=new Uint8Array([2,...rlp(fields)]);
  const hash=keccak256(unsigned);
  const{r,s,v}=signHash(priv,hash);
  const signed=new Uint8Array([2,...rlp([...fields,numBytes(v),bigBytes(r,32),bigBytes(s,32)])]);
  return "0x"+hex(signed);}
function newWallet(){let priv;do{priv=bytesBig(crypto.getRandomValues(new Uint8Array(32)));}while(priv===0n||priv>=N);
  return{priv,address:addressFromPriv(priv)};}
return{keccak256,addressFromPriv,signTx,newWallet,hex,unhex};})();


/* Drip-cap check over the rolling hour. Returns retryAfterSec > 0
 * when any cap (global / per-IP / per-fingerprint, this isolate) is
 * full. Checked before a receipt's nonce is spent, and the drip
 * event is recorded at the moment the faucet is actually called. */
function dripCapRetryAfterSec(ip, fingerprint) {
  const cutoffMs = Date.now() - 3600000;
  while (dripEvents.length && dripEvents[0].atMs <= cutoffMs) dripEvents.shift();
  let ipCount = 0, fpCount = 0, oldestRelevant = Infinity;
  for (const e of dripEvents) {
    if (e.ip === ip) ipCount++;
    if (e.fingerprint === fingerprint) fpCount++;
  }
  const full = dripEvents.length >= DRIP_CAP_GLOBAL_PER_HOUR ||
    ipCount >= DRIP_CAP_PER_IP_PER_HOUR ||
    fpCount >= DRIP_CAP_PER_FP_PER_HOUR;
  if (!full) return 0;
  for (const e of dripEvents) {
    const relevant =
      (dripEvents.length >= DRIP_CAP_GLOBAL_PER_HOUR) ||
      (ipCount >= DRIP_CAP_PER_IP_PER_HOUR && e.ip === ip) ||
      (fpCount >= DRIP_CAP_PER_FP_PER_HOUR && e.fingerprint === fingerprint);
    if (relevant) oldestRelevant = Math.min(oldestRelevant, e.atMs);
  }
  return Math.max(1, Math.ceil((oldestRelevant + 3600000 - Date.now()) / 1000));
}

function testnetPhaseError(spend, code) {
  const err = new Error(code);
  err.phase = spend.phase;
  err.sentTransaction = !!spend.sendAttempted;
  err.dripState = spend.dripState;
  err.txHash = spend.txHash || null;
  err.retryable = spend.phase !== "tx-reverted";
  return err;
}

async function handleTestnetExecute(request) {
  /* No receipt, no drip: the same catalog gate as /api/execute runs
   * before any faucet/RPC call. Honest strength: a receipt is
   * self-mintable, so the gate proves a signed yes for exact catalog
   * terms, never identity; amplification is bounded by the
   * per-isolate drip caps + 3/minute/IP, not eliminated. One receipt
   * drips at most once in this isolate: success is cached until at
   * least the receipt's expiry, partial progress is kept per
   * receiptHash so a retry resumes (balance/tx checks, same signed
   * raw tx) instead of dripping again, and the same key+nonce under
   * different terms is refused here and on /api/execute. Runs are
   * serialized with a bounded queue and a total deadline; a client
   * that goes away while queued, or a run past its deadline before
   * the drip, never drips. */
  const body = await readJsonBody(request);
  if (body.error) return body.error;
  const parsed = receiptFromBody(body.value, true);
  if (parsed.error) return parsed.error;
  const receipt = parsed.receipt;
  const now = Math.floor(Date.now() / 1000);
  const ip = clientIp(request);
  const gate = await catalogReceiptGate(receipt, now,
    { executed: false, paymentSent: false, sentTransaction: false });
  if (gate.error) return gate.error;
  const receiptHash = gate.receiptHash;
  const nonceHash = await nonceKeyHashFor(receipt.fingerprint, receipt.terms.nonce);

  pruneStore(now);
  const prior = testnetSpends.get(receiptHash);
  if (prior && prior.status === "success")
    return json(Object.assign({}, prior.body,
      { cached: true, replayed: true }), 200);
  const nonceOwner = spentNonces.get(nonceHash);
  if (nonceOwner && nonceOwner.receiptHash !== receiptHash)
    return fail(409, "nonce-replay",
      { verified: true, executed: false, paymentSent: false,
        sentTransaction: false, phase: "pre-drip" });

  if (testnetActive >= TESTNET_QUEUE_CAP) {
    const res = fail(503, "testnet-queue-full",
      { verified: true, executed: false, paymentSent: false,
        sentTransaction: false, phase: "pre-drip",
        note: "The devnet queue in this server instance is full; " +
              "nothing dripped. Retry shortly with the same receipt." });
    res.headers.set("retry-after", "5");
    return res;
  }
  testnetActive++;
  const deadlineMs = Date.now() + TESTNET_DEADLINE_MS;
  const signal = request.signal || null;
  const run = withTestnetLock(async () => {
    const lockedNow = Math.floor(Date.now() / 1000);
    if (receipt.terms.expiry <= lockedNow)
      return fail(422, "receipt-expired",
        { verified: true, executed: false, paymentSent: false,
          sentTransaction: false, phase: "pre-drip" });
    pruneStore(lockedNow);
    const lockedPrior = testnetSpends.get(receiptHash);
    if (lockedPrior && lockedPrior.status === "success")
      return json(Object.assign({}, lockedPrior.body,
        { cached: true, replayed: true }), 200);
    const lockedNonceOwner = spentNonces.get(nonceHash);
    if (lockedNonceOwner && lockedNonceOwner.receiptHash !== receiptHash)
      return fail(409, "nonce-replay",
        { verified: true, executed: false, paymentSent: false,
          sentTransaction: false, phase: "pre-drip" });
    // A fresh drip must fit the caps before the nonce is spent; a
    // resume of an already-dripped spend needs no new drip budget.
    const needsDrip = !lockedPrior || lockedPrior.dripState === "not-requested";
    if (needsDrip) {
      const retryAfterSec = dripCapRetryAfterSec(ip, receipt.fingerprint);
      if (retryAfterSec > 0) {
        const res = fail(429, "faucet-capacity",
          { verified: true, executed: false, paymentSent: false,
            sentTransaction: false, phase: "pre-drip",
            capsPerIsolatePerHour: {
              global: DRIP_CAP_GLOBAL_PER_HOUR,
              perIp: DRIP_CAP_PER_IP_PER_HOUR,
              perFingerprint: DRIP_CAP_PER_FP_PER_HOUR },
            note: "This server instance has reached its hourly " +
                  "devnet drip cap; nothing dripped and the receipt " +
                  "is not spent. Retry after the cap window or sign " +
                  "a fresh receipt later." });
        res.headers.set("retry-after", String(retryAfterSec));
        return res;
      }
    }
    if ((signal && signal.aborted) || Date.now() >= deadlineMs) {
      // Client left or deadline passed while queued: never drip.
      // Any earlier partial spend stays for a later retry to resume.
      const res = fail(503,
        signal && signal.aborted ? "client-aborted" : "testnet-deadline",
        { verified: true, executed: false, paymentSent: false,
          sentTransaction: !!(lockedPrior && lockedPrior.sendAttempted),
          phase: lockedPrior ? lockedPrior.phase : "pre-drip",
          txHash: lockedPrior ? lockedPrior.txHash : null,
          note: "Stopped before any new drip. Present the same " +
                "receipt again to resume; it will not drip twice." });
      res.headers.set("retry-after", "2");
      return res;
    }
    // Spend the nonce in the shared registry before any drip, so the
    // same key+nonce cannot be reused under different terms on
    // either route. Same receipt retries keep the same owner.
    spentNonces.set(nonceHash, {
      receiptHash: receiptHash,
      retainUntilEpochSec: receipt.terms.expiry + NONCE_TOMBSTONE_TTL_SECS,
    });
    trimTombstones(spentNonces);
    const spend = lockedPrior || {
      status: "partial", phase: "pre-drip", dripState: "not-requested",
      walletPriv: null, walletAddress: null, payTo: null,
      rawTx: null, txHash: null, sendAttempted: false,
      expiry: receipt.terms.expiry,
      retainUntilEpochSec: receipt.terms.expiry + 86400,
    };
    spend.retainUntilEpochSec = Math.max(spend.retainUntilEpochSec,
      receipt.terms.expiry + 86400);
    testnetSpends.set(receiptHash, spend);
    let result;
    try {
      result = await testnetExecuteOnce(receiptHash, receipt, spend, {
        deadlineMs: deadlineMs,
        signal: signal,
        reserveDrip: () => {
          const retryAfterSec = dripCapRetryAfterSec(ip, receipt.fingerprint);
          if (retryAfterSec > 0) {
            const err = testnetPhaseError(spend, "faucet-capacity");
            err.retryAfterSec = retryAfterSec;
            throw err;
          }
          dripEvents.push({ atMs: Date.now(), ip: ip,
            fingerprint: receipt.fingerprint });
        },
      });
    } catch (e) {
      // Upstream detail stays in server logs; callers get the honest
      // phase. sentTransaction is true once a signed tx send was
      // attempted, even if confirmation timed out.
      console.error("testnet-execute-failed",
        String(e && e.message || e).slice(0, 200),
        "phase=" + spend.phase);
      if (spend.dripState === "not-requested" && !spend.sendAttempted) {
        // Nothing reached the faucet: the receipt is not burned and
        // a retry may start clean (nonce owner is this receipt).
        testnetSpends.delete(receiptHash);
      }
      const status = e && e.message === "faucet-capacity" ? 429 : 502;
      const res = fail(status,
        e && e.message === "faucet-capacity"
          ? "faucet-capacity" : "testnet-execute-failed",
        { network: "Base Vibenet", verified: true, executed: false,
          paymentSent: false,
          sentTransaction: !!spend.sendAttempted,
          phase: spend.phase,
          dripState: spend.dripState,
          txHash: spend.txHash || null,
          retryable: spend.phase !== "tx-reverted",
          note: spend.sendAttempted
            ? "A signed devnet transaction was sent but is not " +
              "confirmed yet. Present the same receipt again to " +
              "check that transaction; no new drip will be made."
            : spend.dripState === "not-requested"
              ? "Nothing reached the faucet. Present the same " +
                "receipt again to retry."
              : "The faucet drip for this receipt was already " +
                "requested, so no second drip will be made. " +
                "Present the same receipt again to resume checking " +
                "the funded wallet, or sign a fresh receipt." });
      if (e && e.retryAfterSec)
        res.headers.set("retry-after", String(e.retryAfterSec));
      return res;
    }
    spend.status = "success";
    spend.phase = "confirmed";
    spend.body = result;
    spend.walletPriv = null;
    spend.rawTx = null;
    // Cached at least until the receipt expires (plus a day of
    // tombstone), never the old flat 300s that allowed re-drips
    // inside one receipt's 900s life.
    spend.retainUntilEpochSec = Math.max(
      receipt.terms.expiry, Math.floor(Date.now() / 1000) + 300) + 86400;
    return json(Object.assign({}, result,
      { cached: false, replayed: false }), 200);
  });
  run.catch(() => {}); // the race below may return before run settles
  const settle = () => { testnetActive--; };
  run.then(settle, settle);
  // Return by the deadline even if the run is still confirming: the
  // run keeps its queue slot, records its phase, and a retry with
  // the same receipt resumes instead of dripping again.
  let timer = null;
  const deadlineResponse = new Promise((resolve) => {
    timer = setTimeout(() => {
      const spend = testnetSpends.get(receiptHash);
      const res = fail(504, "testnet-deadline",
        { verified: true, executed: false, paymentSent: false,
          sentTransaction: !!(spend && spend.sendAttempted),
          phase: spend ? spend.phase : "pre-drip",
          dripState: spend ? spend.dripState : "not-requested",
          txHash: spend ? spend.txHash : null,
          retryable: true,
          note: "The devnet run passed its deadline in this server " +
                "instance. Present the same receipt again to resume " +
                "or read the cached result; it will not drip twice." });
      res.headers.set("retry-after", "2");
      resolve(res);
    }, Math.max(1, deadlineMs - Date.now()));
  });
  try {
    return await Promise.race([run, deadlineResponse]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function testnetExecuteOnce(receiptHash, receipt, spend, ctx) {
  /* Live execution on Base Vibenet, the official Base devnet.
     Ephemeral agent wallet generated here, permissionless faucet drip,
     real signed EIP-1559 transfer of worthless test ETH. State can
     reset without notice; this is a sandbox rail, never real money.
     Resumable: `spend` carries phase/wallet/rawTx across retries, so
     a timeout after the drip or after the tx send resumes checking
     the same wallet/transaction and never drips or pays twice. The
     wallet private key lives only in this in-memory spend object,
     is never returned or logged, and is dropped once the tx is
     signed (resending the same raw tx needs no key). */
  const remainingMs = () => ctx.deadlineMs - Date.now();
  const fetchBounded = async (url, opts, maxMs) => {
    const left = remainingMs();
    if (left <= 0) throw testnetPhaseError(spend, "testnet-deadline");
    return fetch(url, Object.assign({}, opts, {
      signal: AbortSignal.timeout(Math.max(1, Math.min(maxMs, left))),
    }));
  };
  const sleepBounded = async (ms) => {
    const left = remainingMs();
    if (left <= 0) throw testnetPhaseError(spend, "testnet-deadline");
    await new Promise((r) => setTimeout(r, Math.min(ms, left)));
  };
  const rpc = async (method, params) => {
    const r = await fetchBounded("https://rpc.vibes.base.org", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params }) },
      10000);
    if (!r.ok) throw testnetPhaseError(spend, method + " http-" + r.status);
    const j = await r.json().catch(() => null);
    if (!j || j.error) throw testnetPhaseError(spend, method + " rpc-error");
    return j.result;
  };
  const hexBig = (v) => {
    if (typeof v !== "string" || !/^0x[0-9a-fA-F]+$/.test(v))
      throw testnetPhaseError(spend, "rpc-invalid-hex-result");
    return BigInt(v);
  };
  const checkReceipt = async () => {
    const rcpt = await rpc("eth_getTransactionReceipt", [spend.txHash]);
    if (rcpt && rcpt.status === "0x0") {
      spend.phase = "tx-reverted";
      throw testnetPhaseError(spend, "devnet transaction reverted");
    }
    return rcpt && rcpt.status === "0x1" ? rcpt : null;
  };

  if (!spend.walletAddress) {
    const wallet = Eth.newWallet(), payTo = Eth.newWallet();
    spend.walletPriv = wallet.priv;
    spend.walletAddress = wallet.address;
    spend.payTo = payTo.address;
    spend.phase = "pre-drip";
  }
  if (!spend.rawTx) {
    if (spend.dripState === "not-requested") {
      if (ctx.signal && ctx.signal.aborted)
        throw testnetPhaseError(spend, "client-aborted");
      ctx.reserveDrip(); // records the drip event or throws capacity
      spend.dripState = "requested";
      spend.phase = "drip-requested";
      let drip;
      try {
        drip = await fetchBounded("https://api.vibes.base.org/api/vibenet/faucet/drip", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ address: spend.walletAddress }) }, 10000);
      } catch (e) {
        // The drip may or may not have landed; never drip this
        // receipt again, resume by polling the wallet balance.
        spend.dripState = "unknown";
        spend.phase = "drip-unknown";
        throw testnetPhaseError(spend, "faucet drip outcome unknown");
      }
      if (!drip.ok) {
        spend.dripState = "unknown";
        spend.phase = "drip-unknown";
        throw testnetPhaseError(spend,
          "faucet drip refused http-" + drip.status);
      }
      spend.dripState = "accepted";
      spend.phase = "drip-done";
    }
    if (spend.phase !== "funded") {
      let bal = 0n;
      for (let i = 0; i < 25 && bal === 0n; i++) {
        bal = hexBig(await rpc("eth_getBalance", [spend.walletAddress, "latest"]));
        if (bal === 0n) await sleepBounded(800);
      }
      if (bal === 0n)
        throw testnetPhaseError(spend, "drip did not land");
      spend.phase = "funded";
    }
    const nonce = Number(hexBig(await rpc("eth_getTransactionCount", [spend.walletAddress, "latest"])));
    const gasPrice = hexBig(await rpc("eth_gasPrice", []));
    spend.rawTx = Eth.signTx(spend.walletPriv, { chainId: 84538453, nonce: nonce,
      maxPriorityFeePerGas: gasPrice, maxFeePerGas: gasPrice * 2n,
      gasLimit: 21000, to: spend.payTo, value: 100000000000000n });
    spend.txHash = "0x" + Eth.hex(Eth.keccak256(Eth.unhex(spend.rawTx)));
    spend.phase = "tx-signed";
    spend.walletPriv = null; // raw tx resend needs no key
  }
  let rcpt = null;
  if (spend.sendAttempted) rcpt = await checkReceipt();
  if (!rcpt) {
    spend.sendAttempted = true;
    spend.phase = "tx-send-requested";
    try {
      const returned = await rpc("eth_sendRawTransaction", [spend.rawTx]);
      if (typeof returned !== "string" ||
          returned.toLowerCase() !== spend.txHash.toLowerCase())
        throw testnetPhaseError(spend, "rpc-invalid-tx-hash");
    } catch (e) {
      // Send outcome unknown (or already-known on resend): the same
      // signed tx may be on chain. Report sent, resume by checking
      // its hash; resending the identical raw tx cannot double-pay.
      spend.phase = "tx-send-unknown";
      rcpt = await checkReceipt().catch(() => null);
      if (!rcpt) throw testnetPhaseError(spend, "tx send outcome unknown");
    }
    spend.phase = "tx-sent-unconfirmed";
    for (let i = 0; i < 30 && !rcpt; i++) {
      rcpt = await checkReceipt();
      if (!rcpt) await sleepBounded(800);
    }
    if (!rcpt)
      throw testnetPhaseError(spend, "devnet transaction not confirmed");
  }
  spend.phase = "confirmed";
  const t = receipt.terms;
  return { ok: true, verified: true, executed: true,
    mode: "testnet-devnet", realMoney: false, paymentSent: false,
    sentTransaction: true, phase: "confirmed", dripCount: 1,
    network: "Base Vibenet (official Base devnet)", chainId: 84538453,
    receiptHash: receiptHash, fingerprint: receipt.fingerprint,
    catalogTerms: { amountCents: t.amountCents, currency: t.currency,
      payee: t.payee, tool: t.tool },
    agentWallet: spend.walletAddress, payTo: spend.payTo,
    amountTestEth: "0.0001", txHash: spend.txHash,
    blockNumber: Number(hexBig(rcpt.blockNumber)),
    status: "success",
    explorer: "https://chain.base.org/vibenet/explorer/tx/" + spend.txHash,
    storage: "ephemeral-isolate-memory", durable: false,
    note: "Real signed transaction on a devnet with worthless test ETH, " +
          "gated by the signed catalog receipt. Ephemeral wallet, " +
          "one faucet drip for this receipt in this server instance, " +
          "state can reset. No real money." };
}

const API_ROUTES = {
  "/api/health": { method: "GET", handler: handleHealth },
  "/api/quote": { methods: ["GET", "POST"], handler: handleQuote },
  "/api/verify-receipt": { method: "POST", handler: handleVerifyReceipt },
  "/api/execute": { method: "POST", handler: handleExecute },
  "/api/log": { method: "GET", handler: handleLog },
  "/api/testnet": { method: "GET", handler: handleTestnet },
  "/api/testnet-execute": { method: "POST", handler: handleTestnetExecute },
};

/* Normalize a path for blocking decisions only (ASSETS still gets
 * the original request): decode repeatedly (double-encoding),
 * backslashes become slashes, duplicate slashes collapse, and
 * dot segments resolve. Returns null on malformed encoding. */
function normalizedPath(path) {
  let decoded = path;
  for (let round = 0; round < 4; round++) {
    let next;
    try { next = decodeURIComponent(decoded); } catch (e) { return null; }
    if (next === decoded) break;
    decoded = next;
  }
  const segments = [];
  for (const seg of decoded.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { segments.pop(); continue; }
    segments.push(seg);
  }
  return "/" + segments.join("/");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let path = url.pathname;
    if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);

    if (path === "/api" || path.startsWith("/api/")) {
      // Rate limit every /api request before routing, so unknown
      // routes, wrong methods and OPTIONS cannot bypass it. Bucket
      // is ip + route class; retry-after is the real remaining wait.
      const rate = rateCheck(request, path);
      if (rate.limited)
        return applyRateHeaders(fail(429, "rate-limited"), rate);
      const route = API_ROUTES[path];
      if (!route)
        return applyRateHeaders(fail(404, "unknown-api-route"), rate);
      const routeMethods = route.methods || [route.method];
      if (routeMethods.indexOf(request.method) === -1) {
        const res = fail(405, "method-not-allowed");
        res.headers.set("allow", routeMethods.join(", "));
        return applyRateHeaders(res, rate);
      }
      try {
        return applyRateHeaders(await route.handler(request), rate);
      } catch (e) {
        // Fail closed: an internal error never looks like a success.
        console.error("internal-error",
          String(e && e.message || e).slice(0, 200));
        return applyRateHeaders(fail(500, "internal-error"), rate);
      }
    }

    const normalized = normalizedPath(path);
    if (normalized === null) return fail(404, "not-found");
    const segments = normalized.split("/").filter(Boolean);
    // Worker/config files and dotfiles are never static assets, in
    // any encoding or slash variant (/_worker.js, /%5fworker.js,
    // /\\_worker.js, /bridge/../_worker.js, /.git/...). The one
    // public dot-directory is .well-known.
    if (segments.some((s) => s.startsWith("_") ||
        (s.startsWith(".") && s !== ".well-known")))
      return fail(404, "not-found");
    // Case/encoding variants of API routes (/API/health,
    // /api%2fhealth) are API misses, not static files.
    const lower = normalized.toLowerCase();
    if (lower === "/api" || lower.startsWith("/api/"))
      return applyRateHeaders(fail(404, "unknown-api-route"),
        rateCheck(request, "/api/unknown"));
    if (request.method !== "GET" && request.method !== "HEAD") {
      const res = fail(405, "method-not-allowed");
      res.headers.set("allow", "GET, HEAD");
      return res;
    }
    if (env && env.ASSETS && typeof env.ASSETS.fetch === "function")
      return env.ASSETS.fetch(request);
    return fail(503, "assets-binding-missing");
  },
};
