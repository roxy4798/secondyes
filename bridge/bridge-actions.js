// The actions this site shares with other agent sites, through its action bridge.
// The build names this file in bridge/agent-manifest.json. When another site's
// assistant calls this site, the bridge loads it in a hidden frame on this site's
// origin, which has no page. Only the names in the manifest's
// "actions.agentTools" reach a partner's agents.
//
// Shared: the four reads. They return only what the public page already shows
// (sample policy, held decision, queue, sandbox quotes, ask-or-auto verdicts)
// or check a receipt the caller supplies, so every site may call them.
// Not shared: request_sandbox_payment. Staging a request belongs on this
// site's own page, where the owner answers it; a partner's visitor is pointed
// to the decision card instead. Nothing here can pay: paymentSent is false.
//
// Quota: the bridge frame runs on this origin with the visitor's IP, so a
// hostile embedding site must not be able to burn the visitor's backend
// rate-limit budget through it. Calls from one bridge frame are capped
// below (backend-backed reads stricter); over quota the action refuses
// locally and no backend request is made. This is per frame: a page that
// embeds many frames gets one quota per frame, and the server-side
// per-IP limits in _worker.js remain the real boundary.
import { actionDefinitions } from "../site-actions.js";

const BRIDGE_WINDOW_MS = 60000;
const BRIDGE_TOTAL_PER_WINDOW = 60;
const BRIDGE_BACKEND_PER_WINDOW = 20;
// read_quote (GET /api/quote) and verify_receipt (POST) reach /api on
// this origin; the other reads are local sample data and never touch
// the backend. A read never POSTs before the visitor consents.
const BACKEND_BACKED = new Set(["read_quote", "verify_receipt"]);
let bridgeCalls = []; // timestamps, total
let bridgeBackendCalls = []; // timestamps, backend-backed subset

function bridgeQuota(name) {
  const now = Date.now();
  bridgeCalls = bridgeCalls.filter((t) => now - t < BRIDGE_WINDOW_MS);
  bridgeBackendCalls = bridgeBackendCalls.filter((t) => now - t < BRIDGE_WINDOW_MS);
  const backend = BACKEND_BACKED.has(name);
  if (bridgeCalls.length >= BRIDGE_TOTAL_PER_WINDOW ||
      (backend && bridgeBackendCalls.length >= BRIDGE_BACKEND_PER_WINDOW)) {
    const oldest = backend && bridgeBackendCalls.length >= BRIDGE_BACKEND_PER_WINDOW
      ? bridgeBackendCalls[0] : bridgeCalls[0];
    return {
      ok: false,
      error: "bridge-rate-limited",
      mode: "sandbox",
      realMoney: false,
      paymentSent: false,
      retryAfterSec: Math.max(1, Math.ceil((BRIDGE_WINDOW_MS - (now - oldest)) / 1000)),
      reason: "This bridge frame has used its shared-read quota for this minute, so no backend request was made. Wait, then retry. Nothing was paid.",
    };
  }
  bridgeCalls.push(now);
  if (backend) bridgeBackendCalls.push(now);
  return null;
}

/**
 * Shares this site's reads with the partner sites that call its network.
 *
 * Each read runs here, in a hidden frame on this site's origin, with this
 * site's own engine, data and signer code. It cannot see the page or what one
 * visitor did on it: get_payment_state reports pageState null from the bridge.
 */
class BridgeActions {
  /**
   * Every site on the web. Each shared read returns only facts the public
   * page shows, or verifies a receipt the caller already holds. The
   * per-frame quota above bounds how much of a visitor's backend budget
   * any one embedding page can spend through this frame.
   */
  static EVERY_SITE = ["*"];

  /** Register the shared reads, with the page actions' names and inputs. */
  static registerActions(actions) {
    for (const definition of actionDefinitions()) {
      if (definition.effect !== "read") continue;
      const execute = definition.execute;
      actions.register({
        ...definition,
        availability: "bridge",
        callerOrigins: BridgeActions.EVERY_SITE,
        execute: async (args, context) => {
          const refused = bridgeQuota(definition.name);
          if (refused) return refused;
          return execute(args, context);
        },
      });
    }
  }
}

// The bridge calls the module's registerActions export.
export const registerActions = BridgeActions.registerActions;
