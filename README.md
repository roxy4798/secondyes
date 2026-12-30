# SecondYes

Your agent asks before it pays.

Live: https://nodlatch.pages.dev/

An AI agent can shop, book, and pay for you. SecondYes stops it at the exact
moment money would move and asks for one clear Yes or No, with the exact
amount, payee, and reason on screen.

Example in the demo: groceries were quoted at $9.00 and came back at $9.80,
up $0.80. The $9.80 is held, not paid. Your limit is $50 and the hold lasts
15 minutes. If the price moves by one cent, the old Yes dies and the agent
must ask again. Silence means no.

## What works

- One decision at a time, Yes and No given equal weight. Deny requires a reason.
- Approving signs the exact terms (amount, payee, tool, expiry, nonce) with a
  WebCrypto ECDSA P-256 key that stays on your device.
- The signed receipt is portable. Anyone can verify it in a browser, with no
  account and no SecondYes server. Tampering with the amount or payee fails.
- A policy engine decides ask vs auto. The agent cannot raise its own limit.
- Judge Mode runs nine live checks in about 60 seconds, including a real
  testnet execution with worthless tokens.
- Open agentic web layer: `agent-manifest.json`, `secondyes.network.json`,
  and the reference runtime in `runtime/`, so other agents can call SecondYes.
- Optional bring-your-own-key model access. Without a key, the demo runs on
  clearly labelled rules. A key stays in tab memory and is cleared after use.

## Honest limits

This is a working demo, not a payment product. There is no merchant, no real
user, and no real-money transaction yet. The backend executes in a sandbox
and on a testnet with worthless tokens, and says so on screen.

## Run it

Serve this folder with any static server, for example:

```sh
python3 -m http.server 8000
```

Then open http://localhost:8000/. The `_worker.js` and `_headers` files are
for Cloudflare Pages, where the live site runs.

## License

MIT for the SecondYes code in this repository. The reference runtime in
`runtime/` keeps its own Apache-2.0 license in `runtime/LICENSE.txt`.
