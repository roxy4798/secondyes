/* SecondYes policy engine — pure, no DOM. Same code runs in browser and Node tests.
   v2 terms: canonical form is length-prefixed, so a payee/tool containing a
   delimiter can never collide with different terms. */
(function (root) {
  "use strict";
  /* Loaded twice on the main page (classic script, then module import
     from site-actions.js): the second run must not rebuild the global.
     In the bridge, where nothing loaded it first, this still runs. */
  if (root.SecondYesEngine) return;
  var MAX_CENTS = 100000000;
  function isCents(n) { return typeof n === "number" && isFinite(n) && Math.floor(n) === n && n >= 0 && n <= MAX_CENTS; }
  function isText(s, max) { return typeof s === "string" && s.length > 0 && s.length <= (max || 128); }
  function createPolicy(opts) {
    opts = opts || {};
    if (!isCents(opts.limitCents)) throw new Error("invalid-limit");
    var payees = (Array.isArray(opts.knownPayees) ? opts.knownPayees : []).filter(function (p) { return isText(p); });
    return { limitCents: opts.limitCents, knownPayees: payees.slice(), askOnPriceChange: opts.askOnPriceChange !== false };
  }
  function evaluate(policy, req) {
    if (!policy || !isCents(policy.limitCents) || !Array.isArray(policy.knownPayees) || !req || !isCents(req.amountCents) || req.amountCents===0 || !isText(req.payee) ||
        (req.quotedCents !== undefined && !isCents(req.quotedCents)))
      return { action: "ask", reasons: ["invalid-request"] };
    var reasons = [];
    if (req.amountCents > policy.limitCents) reasons.push("above-limit");
    if (policy.knownPayees.indexOf(req.payee) === -1) reasons.push("new-payee");
    if (policy.askOnPriceChange && req.quotedCents !== undefined && req.amountCents !== req.quotedCents)
      reasons.push("price-changed");
    return { action: reasons.length ? "ask" : "auto", reasons: reasons };
  }
  function trySetLimit(policy, actor, newLimitCents) {
    if (!policy || !isCents(policy.limitCents)) return { ok: false, error: "invalid-policy", limitCents: 0 };
    if (actor !== "owner") return { ok: false, error: "agent-cannot-change-limit", limitCents: policy.limitCents };
    if (!isCents(newLimitCents)) return { ok: false, error: "invalid-limit", limitCents: policy.limitCents };
    policy.limitCents = newLimitCents;
    return { ok: true, limitCents: policy.limitCents };
  }
  function makeTerms(req, expiryEpochSec, nonce) {
    /* Bounds match the receipt verifier (signer + server): currency is
       exactly three uppercase letters and the nonce is 16-64 chars, so
       makeTerms can no longer mint terms its own verifier rejects.
       Expiry far-future stays a verify-time rule (<=24h ahead there),
       because canonical-form tests use fixed future expiries. */
    if (!req || !isCents(req.amountCents) || req.amountCents === 0 || !isText(req.payee) || !isText(req.tool) ||
        typeof (req.currency || "USD") !== "string" || !/^[A-Z]{3}$/.test(req.currency || "USD") ||
        !Number.isInteger(expiryEpochSec) || expiryEpochSec <= 0 || expiryEpochSec > 4102444800 ||
        !isText(nonce, 64) || nonce.length < 16 ||
        [req.payee, req.tool, nonce].some(function (s) { return s.isWellFormed && !s.isWellFormed(); })) throw new Error("invalid-terms");
    return { v: 2, amountCents: req.amountCents, currency: req.currency || "USD",
             payee: req.payee, tool: req.tool, expiry: expiryEpochSec, nonce: nonce };
  }
  function lp(v) { var s = String(v); return s.length + ":" + s; }
  function canonicalTerms(t) {
    return ["secondyes", t.v, t.amountCents, t.currency, t.payee, t.tool, t.expiry, t.nonce].map(lp).join("|");
  }
  function createNonceRegistry(storage) {
    var spent = Object.create(null);
    try { var loaded = storage ? storage.load() : null; if (loaded && typeof loaded === "object") Object.keys(loaded).forEach(function(k){ spent[k]=true; }); } catch (e) { spent = Object.create(null); }
    return {
      spend: function (nonce) {
        if (!isText(nonce, 64)) return { ok: false, error: "invalid-nonce" };
        if (Object.prototype.hasOwnProperty.call(spent,nonce)) return { ok: false, error: "nonce-replay" };
        spent[nonce] = true;
        try { if (storage) storage.save(spent); } catch (e) { delete spent[nonce]; return { ok: false, error: "nonce-store-failed" }; }
        return { ok: true };
      },
      has: function (nonce) { return Object.prototype.hasOwnProperty.call(spent,nonce); }
    };
  }
  function createDecision(req, expiryEpochSec) {
    if (!req || !isCents(req.amountCents) || req.amountCents===0 || !isText(req.payee) || !isText(req.tool)) throw new Error("invalid-decision");
    return { req: Object.assign({},req), state: "pending", note: null,
             expiry: Number.isInteger(expiryEpochSec) && expiryEpochSec > 0 && expiryEpochSec <= 4102444800 ? expiryEpochSec : null };
  }
  function expire(d, nowEpochSec) {
    if (d.state === "pending" && d.expiry !== null && nowEpochSec >= d.expiry) { d.state = "expired"; return true; }
    return false;
  }
  function decide(d, verdict, note, nowEpochSec) {
    if (verdict !== "yes" && verdict !== "no") return { ok: false, error: "invalid-verdict" };
    if (typeof nowEpochSec === "number" && expire(d, nowEpochSec)) return { ok: false, error: "expired" };
    if (d.state !== "pending") return { ok: false, error: "already-" + d.state };
    if (verdict === "no" && !(typeof note === "string" && note.trim())) return { ok: false, error: "reason-required" };
    d.state = verdict === "yes" ? "approved" : "denied";
    d.note = note || null;
    return { ok: true, state: d.state };
  }
  function priceMove(d, newAmountCents) {
    if (!isCents(newAmountCents) || newAmountCents === 0) return { ok: false, error: "invalid-amount", reopened: false };
    var was = d.state;
    if (was === "denied" || was === "expired") return { ok: true, reopened: false, was: was };
    if (newAmountCents === d.req.amountCents) return { ok: true, reopened: false, was: was };
    d.req = Object.assign({}, d.req, { amountCents: newAmountCents });
    if (was === "approved") { d.state = "pending"; return { ok: true, reopened: true, was: was }; }
    return { ok: true, reopened: false, was: was };
  }
  var api = { createPolicy, evaluate, trySetLimit, makeTerms, canonicalTerms,
              createNonceRegistry, createDecision, decide, expire, priceMove, isCents };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.SecondYesEngine = api;
})(typeof window !== "undefined" ? window : globalThis);
