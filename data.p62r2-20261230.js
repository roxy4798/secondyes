/* Sample data module — the UI renders from here, nothing is hardcoded in markup.
   In production this is replaced by the merchant/agent API response. */
(function (root) {
  "use strict";
  /* Loaded twice on the main page (classic script, then module import
     from site-actions.js): the second run must not rebuild the global.
     In the bridge, where nothing loaded it first, this still runs. */
  if (root.SecondYesData) return;
  root.SecondYesData = {
    policy: { limitCents: 5000, knownPayees: ["corner-shop", "design-tool"], askOnPriceChange: true },
    decision: {
      id: "REQ-1042", title: "Weekly groceries", payee: "corner-shop", tool: "shop.checkout",
      quotedCents: 900, amountCents: 980, currency: "USD",
      say: "The oats cost more than last week. Still okay?",
      why: "Two bags of oats went from $4.50 to $4.90 each. Everything else is the same."
    },
    queue: [
      { id: "REQ-1043", title: "Customer refund", payee: "m-alvarez", tool: "stripe.refund", quotedCents: 7500, amountCents: 7500, say: "This customer was charged $75.00 twice. I want to refund the second charge.", why: "The customer was charged twice, so the agent wants to refund the second charge." },
      { id: "REQ-1044", title: "Flight change", payee: "airline", tool: "travel.rebook", quotedCents: 33100, amountCents: 34218, say: "The fare went from $331.00 to $342.18 after I quoted it. New total below.", why: "The fare rose after the quote, so the total changed before booking." },
      { id: "REQ-1041", title: "Design tool renewal", payee: "design-tool", tool: "billing.renew", quotedCents: 1800, amountCents: 1800, say: "Same $18.00 as last month, under your $50 limit. Already paid.", why: "It matched your rules, so it went through without asking." }
    ]
  };
})(typeof window !== "undefined" ? window : globalThis);
