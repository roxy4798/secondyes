// Registers SecondYes operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// Every action wraps the page's own code, so the assistant and the manual UI share
// one set of rules: engine.p62r2-20261230.js (policy evaluate), data.p62r2-20261230.js
// (sample policy, decision and queue), signer.p62r2-20261230.js (receipt verify),
// the sandbox backend in _worker.js (GET /api/quote, POST /api/verify-receipt),
// and window.SecondYesPage from app.p62r2-20261230.js (live page state and staging a
// request on the decision card). No business rule is copied here.
// Operations refuse bad input by returning {ok: false, reason} before changing
// anything; they throw only on unexpected failures.
// This is a sample demo: sandbox only, no real money moves, paymentSent is false.
import "./engine.p62r2-20261230.js";
import "./data.p62r2-20261230.js";
import "./signer.p62r2-20261230.js";

const E = globalThis.SecondYesEngine;
const D = globalThis.SecondYesData;
const S = globalThis.SecondYesSigner;

/** Format integer cents the way the page shows amounts. */
function money(cents) {
  return "$" + (cents / 100).toFixed(2);
}

/**
 * The sandbox catalog: the sample decision plus the queue, exactly the entries
 * _worker.js quotes. Prices are never invented or fetched live.
 *
 * :return: Catalog entries with payee, tool, quotedCents and amountCents.
 */
function catalog() {
  return [D.decision, ...D.queue].map((r) => ({
    id: r.id,
    title: r.title,
    payee: r.payee,
    tool: r.tool,
    currency: r.currency || "USD",
    quotedCents: r.quotedCents,
    amountCents: r.amountCents,
  }));
}

/** Find one catalog entry by exact payee and tool, or undefined. */
function catalogEntry(payee, tool) {
  return catalog().find((r) => r.payee === payee && r.tool === tool);
}

/** The sample policy the page evaluates with, fresh from the data module. */
function policy() {
  return E.createPolicy(D.policy);
}

/** Plain words for one evaluation reason, as the decision card explains it. */
function reasonText(reason, req) {
  if (reason === "above-limit") return money(req.amountCents) + " is over the " + money(D.policy.limitCents) + " limit";
  if (reason === "new-payee") return req.payee + " is a new payee";
  if (reason === "price-changed") return "the price changed from " + money(req.quotedCents) + " to " + money(req.amountCents);
  return "the request is not valid";
}

/** Evaluate one request with the page engine and explain the verdict plainly. */
function evaluateRequest(req) {
  const verdict = E.evaluate(policy(), req);
  return {
    action: verdict.action,
    reasons: verdict.reasons,
    explanation: verdict.action === "auto"
      ? "This matches the owner's rules, so the agent may proceed without asking first. In this sample nothing is paid either way."
      : "The agent must stop and ask the owner first: " + verdict.reasons.map((r) => reasonText(r, req)).join("; ") + ". Nothing is paid until the owner says yes.",
  };
}

/**
 * POST to the sandbox backend on this origin, when there is one.
 *
 * :param path: The /api path.
 * :param body: The JSON body.
 * :return: {status, json} for any HTTP answer (json null when the body
 *   was not a JSON object), or null when no backend answered at all
 *   (for example the static files served on their own, or Node tests
 *   with no page origin). Callers must use the status: 422 is a real
 *   refusal verdict, while 429/413/5xx mean the backend is
 *   unavailable and say nothing about the request itself.
 */
async function backendPost(path, body) {
  const origin = globalThis.location && globalThis.location.origin;
  if (!origin || !/^https?:$/.test(globalThis.location.protocol || "")) return null;
  try {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), 5000) : null;
    const response = await fetch(new URL(path, origin).href, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctl ? ctl.signal : undefined,
    });
    if (timer) clearTimeout(timer);
    const json = await response.json().catch(() => null);
    return {
      status: response.status,
      json: json && typeof json === "object" ? json : null,
    };
  } catch (error) {
    return null;
  }
}

/**
 * GET a read-only sandbox quote. A read action must never POST before the
 * visitor consents to anything: the quote is deterministic catalog data, so
 * it travels as a plain GET with the catalog pair in the query string.
 *
 * :param payee: Catalog payee.
 * :param tool: Catalog tool paired with that payee.
 * :return: Same {status, json} or null shape as backendPost.
 */
async function backendGetQuote(payee, tool) {
  const origin = globalThis.location && globalThis.location.origin;
  if (!origin || !/^https?:$/.test(globalThis.location.protocol || "")) return null;
  try {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), 5000) : null;
    const url = new URL("/api/quote", origin);
    url.searchParams.set("payee", payee);
    url.searchParams.set("tool", tool);
    const response = await fetch(url.href, {
      method: "GET",
      signal: ctl ? ctl.signal : undefined,
    });
    if (timer) clearTimeout(timer);
    const json = await response.json().catch(() => null);
    return {
      status: response.status,
      json: json && typeof json === "object" ? json : null,
    };
  } catch (error) {
    return null;
  }
}

/** True when an HTTP status means "backend unavailable", not a verdict. */
function backendUnavailable(status) {
  return status === 404 || status === 405 || status === 413 ||
    status === 429 || status >= 500;
}

/**
 * Read-only check for a sandbox payment request. The confirmation dialog in
 * site.js calls this before it opens, and the action calls it first, so a
 * refused call changes nothing and opens no dialog.
 *
 * :param args: payee, tool, amountCents and quotedCents from the visitor's agent.
 * :return: {ok: true, entry, evaluation} or {ok: false, reason, field}.
 */
/** Live page session state for one catalog entry, or null off-page. */
function sessionRequest(entry) {
  const page = globalThis.SecondYesPage && globalThis.SecondYesPage.getState
    ? globalThis.SecondYesPage.getState() : null;
  if (!page || !Array.isArray(page.requests)) return null;
  return page.requests.find((r) => r.payee === entry.payee && r.tool === entry.tool) || null;
}

export function checkSandboxPayment(args) {
  const entry = args && catalogEntry(args.payee, args.tool);
  if (!entry) {
    return { ok: false, field: "payee", reason: "That payee and tool pair is not in the SecondYes sandbox catalog, so nothing was staged and nothing is paid. Read a quote first and use its exact payee and tool." };
  }
  if (!Number.isInteger(args.amountCents) || !Number.isInteger(args.quotedCents)) {
    return { ok: false, field: "amountCents", reason: "The amount and quoted total must be whole numbers of cents from this turn's website_read_quote result. Nothing was staged and nothing is paid." };
  }
  const evaluation = evaluateRequest(entry);
  const session = sessionRequest(entry);
  /* Staging is only honest for a request that is still pending and
     still needs the owner's yes. Auto, approved, stopped and expired
     requests are refused with their real status, never staged as
     awaiting-owner-yes. */
  if (evaluation.action === "auto" || (session && session.status === "already-paid-under-rules")) {
    return { ok: false, status: "already-handled-under-rules", field: "payee",
      reason: "The " + money(entry.amountCents) + " " + entry.title.toLowerCase() + " already matched the owner's rules and went through in this sample. It does not need a yes, so nothing was staged and nothing is awaiting an answer." };
  }
  if (session && session.status !== "pending") {
    const words = { approved: "already approved and signed", stopped: "already stopped", expired: "already expired unpaid" };
    return { ok: false, status: "already-" + session.status, field: "payee",
      reason: "The " + money(session.amountCents) + " " + entry.title.toLowerCase() + " was " + (words[session.status] || session.status) + " in this session. Nothing was staged and nothing is awaiting a yes." };
  }
  if (session && session.amountCents !== entry.amountCents) {
    return { ok: false, status: "price-moved-in-session", field: "amountCents",
      reason: "The decision card total for " + entry.payee + " is now " + money(session.amountCents) + ", not the catalog total " + money(entry.amountCents) + ". The agent must ask again for the new total, so nothing was staged at the old total and nothing is paid." };
  }
  if (args.amountCents !== entry.amountCents) {
    return { ok: false, field: "amountCents", reason: "The amount " + money(args.amountCents || 0) + " does not match the current sandbox total " + money(entry.amountCents) + " for " + entry.payee + ". A changed price needs a fresh yes for the exact new total: read a fresh quote and ask again. Nothing was staged and nothing is paid." };
  }
  if (args.quotedCents !== entry.quotedCents) {
    return { ok: false, field: "quotedCents", reason: "The quoted total does not match the sandbox quote " + money(entry.quotedCents) + " for " + entry.payee + ". Read a fresh quote in this turn and pass its exact numbers. Nothing was staged and nothing is paid." };
  }
  /* The dialog must name the exact card total at this moment. */
  const liveEntry = session
    ? { ...entry, quotedCents: session.quotedCents, amountCents: session.amountCents }
    : entry;
  return { ok: true, entry: liveEntry, evaluation: evaluateRequest(liveEntry) };
}

/**
 * Describes the site's operations as actions the agents can call.
 *
 * Each action wraps a function the page already uses. The runtime validates
 * arguments against inputSchema before execute runs, and asks the visitor to
 * confirm "irreversible" actions first.
 */
class SiteActions {
  /** Register every site action with the runtime. */
  static registerActions(actions) {
    for (const definition of SiteActions.definitions()) actions.register(definition);
  }

  /** Every action definition, in manifest order. The bridge shares the reads. */
  static definitions() {
    return [
      SiteActions.getPaymentStateAction(),
      SiteActions.readQuoteAction(),
      SiteActions.evaluatePaymentRequestAction(),
      SiteActions.verifyReceiptAction(),
      SiteActions.requestSandboxPaymentAction(),
    ];
  }

  /** Read the sample policy, the held decision and the queue with verdicts. */
  static getPaymentStateAction() {
    return {
      name: "get_payment_state",
      description: "Read the SecondYes sample state: the owner's rules (limit, known payees, ask on price change), the payment on hold, and the queue, each with its ask-or-auto verdict. Call it before answering about the held payment, the queue or the rules, and again in each turn that needs it. Sample data, sandbox only, nothing is paid.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: SiteActions.getPaymentState,
    };
  }

  static getPaymentState() {
    const page = globalThis.SecondYesPage && globalThis.SecondYesPage.getState
      ? globalThis.SecondYesPage.getState()
      : null;
    const sessionById = new Map(
      page && Array.isArray(page.requests) ? page.requests.map((r) => [r.id, r]) : [],
    );
    /* Held decision and queue read the same live session state as the
       card: current amount, status and answer. Off-page (bridge), the
       catalog is labelled as sample catalog, not session state. */
    const withVerdict = (r) => {
      const s = sessionById.get(r.id);
      const req = s ? { ...r, quotedCents: s.quotedCents, amountCents: s.amountCents } : r;
      return {
        id: req.id, title: req.title, payee: req.payee, tool: req.tool,
        quotedCents: req.quotedCents, quoted: money(req.quotedCents),
        amountCents: req.amountCents, amount: money(req.amountCents),
        evaluation: evaluateRequest(req),
        status: s ? s.status : "sample-catalog",
        decided: s ? s.decided : null,
        holdExpiresEpochSec: s ? s.holdExpiresEpochSec : null,
        receiptSigned: s ? s.receiptSigned : false,
      };
    };
    return {
      ok: true,
      mode: "sandbox",
      sampleData: true,
      realMoney: false,
      paymentSent: false,
      sessionStateAvailable: !!page,
      policy: {
        limitCents: D.policy.limitCents,
        limit: money(D.policy.limitCents),
        knownPayees: [...D.policy.knownPayees],
        askOnPriceChange: D.policy.askOnPriceChange,
      },
      heldDecision: withVerdict(D.decision),
      queue: D.queue.map(withVerdict),
      pageState: page,
      note: "Sample demo. A stopped payment is not paid until the owner taps yes on the decision card and signs the exact amount, payee and tool.",
    };
  }

  /** Read one sandbox quote, from the backend when it answers. */
  static readQuoteAction() {
    const entries = catalog();
    return {
      name: "read_quote",
      description: "Read the current sandbox quote for one catalog payee and tool: quoted total, current total, whether the price changed, and the ask-or-auto verdict. Call it before quoting any price and again in the same turn before website_request_sandbox_payment. Only the catalog pairs exist; prices are never invented.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["payee", "tool"],
        properties: {
          payee: { type: "string", enum: [...new Set(entries.map((r) => r.payee))], description: "Catalog payee, from website_get_payment_state." },
          tool: { type: "string", enum: [...new Set(entries.map((r) => r.tool))], description: "Catalog tool paired with that payee, from website_get_payment_state." },
        },
      },
      execute: SiteActions.readQuote,
    };
  }

  static async readQuote(args) {
    const entry = args && catalogEntry(args.payee, args.tool);
    if (!entry) {
      return { ok: false, reason: "That payee and tool pair is not in the SecondYes sandbox catalog. Call website_get_payment_state and use an exact pair from it.", paymentSent: false };
    }
    const backend = await backendGetQuote(entry.payee, entry.tool);
    const localQuote = {
      quoteId: null,
      payee: entry.payee, tool: entry.tool, currency: entry.currency,
      quotedCents: entry.quotedCents, quoted: money(entry.quotedCents),
      amountCents: entry.amountCents, amount: money(entry.amountCents),
      priceChanged: entry.amountCents !== entry.quotedCents,
    };
    if (backend && backend.status === 200 && backend.json && backend.json.ok
        && backend.json.quote
        && backend.json.quote.amountCents === entry.amountCents
        && backend.json.quote.quotedCents === entry.quotedCents
        && backend.json.quote.payee === entry.payee
        && backend.json.quote.tool === entry.tool
        && backend.json.quote.currency === entry.currency) {
      return {
        ok: true, mode: "sandbox", sampleData: true, realMoney: false, paymentSent: false,
        source: "sandbox-backend GET /api/quote",
        quote: { ...localQuote, quoteId: backend.json.quote.quoteId || null },
        evaluation: evaluateRequest(entry),
      };
    }
    if (backend && !backendUnavailable(backend.status)) {
      // The backend answered, but its answer does not match the page
      // catalog (or it refused a catalog pair). That divergence must
      // be visible, never covered by a silent local fallback.
      return {
        ok: false, mode: "sandbox", sampleData: true, realMoney: false, paymentSent: false,
        error: "backend-quote-mismatch",
        backendStatus: backend.status,
        backendError: backend.json && backend.json.error || null,
        backendQuote: backend.json && backend.json.quote || null,
        catalogQuote: localQuote,
        reason: "The sandbox backend answered, but its quote does not match the page catalog for " + entry.payee + ". Do not quote either price or stage anything until this is resolved. Nothing was paid.",
      };
    }
    // No backend, or it is unavailable (429/413/5xx/no route): the
    // page catalog is the same deterministic data, labelled as local.
    return {
      ok: true, mode: "sandbox", sampleData: true, realMoney: false, paymentSent: false,
      source: backend
        ? "page sample catalog (sandbox backend unavailable, HTTP " + backend.status + ")"
        : "page sample catalog (sandbox backend did not answer)",
      backendStatus: backend ? backend.status : null,
      backendError: backend && backend.json && backend.json.error || null,
      quote: localQuote,
      evaluation: evaluateRequest(entry),
    };
  }

  /** Evaluate any amount/payee/quote against the owner's rules. Read only. */
  static evaluatePaymentRequestAction() {
    return {
      name: "evaluate_payment_request",
      description: "Check one payment request against the owner's rules and say whether the agent may proceed on its own (auto) or must stop and ask first (ask), with the reasons. Use it for amounts the visitor names. It changes nothing and pays nothing.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["amountCents", "payee"],
        properties: {
          amountCents: { type: "integer", minimum: 1, maximum: 100000000, description: "Request total in cents, from the visitor or a quote result. $9.80 is 980." },
          payee: { type: "string", minLength: 1, maxLength: 128, description: "Payee name the visitor gave." },
          quotedCents: { type: "integer", minimum: 0, maximum: 100000000, description: "Earlier quoted total in cents, when the visitor gave one. Any change from it means ask." },
        },
      },
      execute: SiteActions.evaluatePaymentRequest,
    };
  }

  static evaluatePaymentRequest(args) {
    // Defensive validation in execute, not only in inputSchema: a direct
    // caller must not get ok:true for a negative amount or a non-string
    // payee. Invalid values are refused without echoing them back.
    const refuse = (field, reason) => ({
      ok: false, field, reason,
      mode: "sandbox", sampleData: true, realMoney: false, paymentSent: false,
    });
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return refuse("args", "Give an amount in cents and a payee name to check. Nothing was evaluated and nothing is paid.");
    }
    if (!Number.isInteger(args.amountCents) || args.amountCents < 1 || args.amountCents > 100000000) {
      return refuse("amountCents", "The amount must be a whole number of cents from 1 to 100000000. Nothing was evaluated and nothing is paid.");
    }
    if (typeof args.payee !== "string" || args.payee.length < 1 || args.payee.length > 128 || args.payee.trim() === "") {
      return refuse("payee", "The payee must be a name of 1 to 128 characters. Nothing was evaluated and nothing is paid.");
    }
    if (args.quotedCents !== undefined &&
        (!Number.isInteger(args.quotedCents) || args.quotedCents < 0 || args.quotedCents > 100000000)) {
      return refuse("quotedCents", "The quoted total must be a whole number of cents from 0 to 100000000. Nothing was evaluated and nothing is paid.");
    }
    const req = { amountCents: args.amountCents, payee: args.payee };
    if (args.quotedCents !== undefined) req.quotedCents = args.quotedCents;
    return {
      ok: true, mode: "sandbox", sampleData: true, realMoney: false, paymentSent: false,
      request: { ...req, amount: money(req.amountCents) },
      limitCents: D.policy.limitCents,
      limit: money(D.policy.limitCents),
      knownPayee: D.policy.knownPayees.includes(req.payee),
      evaluation: evaluateRequest(req),
    };
  }

  /** Verify a signed receipt, on the backend when it answers, else in page code. */
  static verifyReceiptAction() {
    return {
      name: "verify_receipt",
      description: "Verify a SecondYes signed receipt the visitor pastes, the same check as section 07 on the page. Returns whether it verifies and the exact terms it covers. A changed amount, payee or tool fails. Changes nothing and pays nothing. Never ask for a private key.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["receiptText"],
        properties: {
          receiptText: { type: "string", minLength: 2, maxLength: 16384, description: "The receipt JSON text the visitor pasted, unchanged." },
        },
      },
      execute: SiteActions.verifyReceipt,
    };
  }

  static async verifyReceipt(args) {
    let receipt = null;
    const receiptText = args && typeof args.receiptText === "string" && args.receiptText.length <= 16384
      ? args.receiptText : null;
    try { receipt = receiptText === null ? null : JSON.parse(receiptText); } catch (error) { receipt = null; }
    if (!receipt || typeof receipt !== "object") {
      return { ok: false, verified: false, reason: "That text is not a SecondYes receipt. Paste the whole receipt JSON from the decision card.", paymentSent: false };
    }
    // Echo cap: claimed terms are caller-supplied text returned to a
    // model, so every string field is truncated and non-scalars become
    // null. A forged receipt must not bounce thousands of characters
    // back as unverifiedTerms.
    const capText = (value, max) => typeof value === "string"
      ? (value.length > max ? value.slice(0, max) + "\u2026" : value)
      : null;
    const claimedTerms = receipt.terms && typeof receipt.terms === "object" ? {
      amountCents: Number.isInteger(receipt.terms.amountCents) ? receipt.terms.amountCents : null,
      amount: Number.isInteger(receipt.terms.amountCents) &&
        receipt.terms.amountCents >= 0 && receipt.terms.amountCents <= 100000000
        ? money(receipt.terms.amountCents) : null,
      currency: capText(receipt.terms.currency, 16),
      payee: capText(receipt.terms.payee, 128),
      tool: capText(receipt.terms.tool, 128),
      expiry: Number.isInteger(receipt.terms.expiry)
        ? receipt.terms.expiry : capText(receipt.terms.expiry, 64),
    } : null;
    // Terms are only returned as `terms` once verified. Before that
    // they are the receipt's unverified claim, labelled as such, so a
    // model cannot quote forged terms as fact.
    const termsFields = (verified) => verified
      ? { terms: claimedTerms, unverifiedTerms: null }
      : { terms: null, unverifiedTerms: claimedTerms };
    const backend = await backendPost("/api/verify-receipt", { receipt });
    if (backend && backend.status === 200 && backend.json
        && backend.json.ok === true && backend.json.verified === true) {
      return {
        ok: true, verified: true, source: "sandbox-backend /api/verify-receipt",
        error: null, ...termsFields(true),
        mode: "sandbox", realMoney: false, paymentSent: false,
        note: "The receipt verifies for exactly these terms. It proves a key signed them, not who owns that key. Sandbox only: no real payment was sent.",
      };
    }
    if (backend && backend.status === 422 && backend.json) {
      // Only 422 is a verification verdict.
      return {
        ok: true, verified: false, source: "sandbox-backend /api/verify-receipt",
        error: backend.json.error || "verification-failed",
        ...termsFields(false),
        mode: "sandbox", realMoney: false, paymentSent: false,
        note: "The receipt does not verify. Its claimed terms are unverified and must not be quoted as fact. Nothing was paid on it.",
      };
    }
    // Backend unavailable (429/413/5xx/no route/no answer) or an
    // unexpected answer shape: that says nothing about the receipt.
    // Fall back to the page signer; if even that cannot run, report
    // verified:null instead of calling a good receipt invalid.
    const backendStatus = backend ? backend.status : null;
    let local = null;
    try { local = await S.verifyReceipt(receipt); } catch (error) { local = null; }
    if (!local || typeof local.ok !== "boolean") {
      return {
        ok: true, verified: null, source: "none (backend unavailable)",
        error: "backend-unavailable", backendStatus,
        ...termsFields(false),
        mode: "sandbox", realMoney: false, paymentSent: false,
        note: "The receipt could not be checked right now, so there is no verdict either way. Do not call it valid or invalid. Nothing was paid on it.",
      };
    }
    return {
      ok: true, verified: local.ok,
      source: "page signer verifyReceipt (section 07 check; backend unavailable)",
      error: local.ok ? null : local.error,
      backendStatus, backendError: "backend-unavailable",
      ...termsFields(local.ok),
      mode: "sandbox", realMoney: false, paymentSent: false,
      note: local.ok
        ? "The receipt verifies for exactly these terms (checked locally because the backend was unavailable). It proves a key signed them, not who owns that key. Sandbox only: no real payment was sent."
        : "The receipt does not verify (checked locally because the backend was unavailable). Its claimed terms are unverified and must not be quoted as fact. Nothing was paid on it.",
    };
  }

  /** Stage a sandbox payment request for the owner's yes. Ask-first, never pays. */
  static requestSandboxPaymentAction() {
    const entries = catalog();
    return {
      name: "request_sandbox_payment",
      description: "Ask the owner to approve one sandbox payment request and stage it on the decision card. First call website_read_quote in the same turn and pass its exact payee, tool, quotedCents and amountCents. The browser asks the visitor to confirm before this runs. It never pays: paymentSent stays false, and only the owner's own yes on the decision card signs the exact terms. Sandbox sample only.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["payee", "tool", "quotedCents", "amountCents"],
        properties: {
          payee: { type: "string", enum: [...new Set(entries.map((r) => r.payee))], description: "Catalog payee from this turn's website_read_quote result." },
          tool: { type: "string", enum: [...new Set(entries.map((r) => r.tool))], description: "Catalog tool from this turn's website_read_quote result." },
          quotedCents: { type: "integer", minimum: 0, maximum: 100000000, description: "Quoted total in cents from this turn's website_read_quote result." },
          amountCents: { type: "integer", minimum: 1, maximum: 100000000, description: "Current total in cents from this turn's website_read_quote result. The owner approves exactly this amount." },
        },
      },
      execute: SiteActions.requestSandboxPayment,
    };
  }

  static requestSandboxPayment(args) {
    const check = checkSandboxPayment(args);
    if (!check.ok) return { ...check, paymentSent: false, mode: "sandbox", realMoney: false };
    const entry = check.entry;
    let staged = false;
    if (globalThis.SecondYesPage && globalThis.SecondYesPage.stagePaymentRequest) {
      staged = globalThis.SecondYesPage.stagePaymentRequest(entry.payee, entry.tool) === true;
    }
    if (staged) {
      const after = sessionRequest(entry);
      if (!after || after.status !== "pending" || after.amountCents !== entry.amountCents) staged = false;
    }
    if (!staged) {
      // Not on the decision card means not staged: say so plainly
      // instead of reporting success the model could repeat.
      return {
        ok: false,
        status: "not-staged-open-decision-card",
        stagedOnDecisionCard: false,
        mode: "sandbox",
        sampleData: true,
        realMoney: false,
        paymentSent: false,
        request: {
          id: entry.id, title: entry.title, payee: entry.payee, tool: entry.tool,
          quotedCents: entry.quotedCents, quoted: money(entry.quotedCents),
          amountCents: entry.amountCents, amount: money(entry.amountCents),
        },
        evaluation: check.evaluation,
        reason: "The request was not staged, because the decision card is not available here. Nothing is paid and nothing is awaiting a yes yet.",
        nextStep: "Open the SecondYes decision card on the page and stage the request there. Only the owner's yes on that card signs the exact amount, payee and tool.",
      };
    }
    return {
      ok: true,
      status: "awaiting-owner-yes",
      stagedOnDecisionCard: true,
      mode: "sandbox",
      sampleData: true,
      realMoney: false,
      paymentSent: false,
      request: {
        id: entry.id, title: entry.title, payee: entry.payee, tool: entry.tool,
        quotedCents: entry.quotedCents, quoted: money(entry.quotedCents),
        amountCents: entry.amountCents, amount: money(entry.amountCents),
      },
      evaluation: check.evaluation,
      nextStep: "The request is on the decision card. Nothing is paid. The owner taps yes there to sign the exact amount, payee and tool, or no to stop it.",
    };
  }
}

// The runtime calls the module's registerActions export. The bridge shares the
// read definitions; site.js uses checkSandboxPayment for its dialog.
export const registerActions = SiteActions.registerActions;
export const actionDefinitions = SiteActions.definitions;
