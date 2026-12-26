# ACME demo store

ACME is a small Next.js store that shows a RefRef integration from the Project side. It sends its facts to a local RefRef through the `/v1` API: referral capture with the landing script, signup with identification, purchases, subscription renewals, and paid history. It shows the Referral Widget on its dashboard and grants bonus storage from a RefRef webhook. Users, sessions, and the demo billing ledger live in the memory of one server process; ACME is not a real store.

## Run it

Follow the [isolated demo instructions](../../README.md#local-setup-and-isolated-demo) after admission. Use only synthetic accounts and unique throwaway passwords: the demo keeps passwords in memory and is not a production authentication service. Never point it at private or production data.

For local source development in an admitted workspace:

1. Start the API, redirect service, core with the referral worker, and Assets using a [fresh disposable database](../../README.md#local-development-with-pnpm).
2. Run `pnpm demo:setup` only on that demo. It creates the ACME Project, a referral Program with published reward terms, a Workspace API key, and the Project client secret.
3. Supply the demo settings to the ACME process. Never put secrets in `NEXT_PUBLIC_*`. To change Project or Program, start a new process with its own settings and a clean browser context. Neither cookies nor HTTP routes configure or reset the store.

   | Variable                        | Value                                                              |
   | ------------------------------- | ------------------------------------------------------------------ |
   | `REFREF_PROJECT_ID`             | The Project ID                                                     |
   | `REFREF_PROGRAM_ID`             | The referral Program ID                                            |
   | `REFREF_API_KEY`                | The Workspace API key (server only)                                |
   | `REFREF_CLIENT_SECRET`          | The Project client secret; it signs only the Widget JWT            |
   | `REFREF_WEBHOOK_SECRET`         | Optional: the secret of a webhook endpoint for `/refref/webhook`   |
   | `REFREF_API_URL`                | The API for server calls, default `http://localhost:3001`          |
   | `NEXT_PUBLIC_REFREF_API_URL`    | The API for the browser, default `http://localhost:3001`           |
   | `NEXT_PUBLIC_REFREF_ASSETS_URL` | The Assets server for the browser, default `http://localhost:3005` |

   Use the HTTP origins above or their `127.0.0.1` equivalents. Only the server API also accepts `http://api:3001` inside the isolated demo network.

4. Run `pnpm -F @refref/acme dev` and open `http://localhost:3003`.

To see a referral: sign up as a first user, copy the sharing link from the Widget on the dashboard, open it in a private window, select **Use my referral link**, sign up as a second user, and buy a plan. The Console then shows the referral and the Rewards of the Program's rules. `node --env-file=../.local/demo.env scripts/demo-check.mjs` (in the repository root) checks the HTTP flow against the running demo.

## Sessions and retries

- A signup that cannot confirm enrollment, the sharing code or the signup event returns 503 without signing you in. Submit the same email and password again. The original account, creation time and first capture choice are kept. If the signup already finished, log in instead; submitting another signup does not replace the account.
- Invalid login credentials return 401. With the correct password but unfinished registration, login returns 409 and links back to signup. A session is usable only for a completed signup in this demo's Project and Program. It expires after 24 hours. Logging out invalidates the server session; signing in again loads a fresh dashboard and Widget.
- If a purchase response is lost, select the same plan again in the same tab. The tab keeps the request ID for that account and plan until the invoice is confirmed. A different plan or account cannot reuse the ID (409). A new ID means a new invoice, not a retry. The store reports success only after RefRef accepts the purchase and its paid history.
- Closing a tab can lose an outstanding request ID. Restarting ACME loses the accounts, sessions, invoices and deduplication state. Do not retry across a restart or run multiple store processes.

## What ACME sends

ACME names each user as an individual participant `{ kind: "individual", externalId: <user ID> }`, and the user is also the actor of its own facts. A Project whose participants are groups, such as accounts or workspaces, sends `kind: "group"` and its own group ID, with the user as the actor. RefRef stores no name or email for the participant.

- **Capture.** With an incoming referral and explicit opt-in, submitting signup loads `/scripts/attribution.js` from Assets. It exchanges the handoff with the configured browser API and sets a first-party `refref_handle` cookie. Loading and capture have a combined three-second wait. Refusal or unavailable capture does not block account creation. Without opt-in, ACME discards the handoff and cookie without loading the script.
- **Signup** (`POST /api/signup`). ACME enrolls the participant in the Program (`POST /v1/enrollments`) and creates its sharing code (`POST /v1/referral-codes`), then sends the signup (`POST /v1/track/events`). Only an explicit `referralConsent: true` and a valid `refref_handle` cookie enable `identify: { handle }`. The cookie is cleared on sign-in. Later facts carry no browser data. If a signup with identification is interrupted, allow the same referral again to retry. Without permission, ACME refuses to resend the original handle (409) rather than changing a possibly accepted event.
- **Widget** (`GET /api/refref/token`). ACME signs a 15-minute Widget JWT with the client secret: `sub` is the user ID, `participantKind` is `individual`, `programId` is the Program, the audience is `refref-widget`, and `scope` is `widget:read`.
- **Purchase** (`POST /api/purchase`, `{ planId, requestId }`). The amounts come from the server's catalog: USD 9.99, 29.99, or 99.99. The first invoice of a plan starts a subscription (`POST /v1/subscriptions/facts`); later invoices of the same plan renew it, and RefRef keeps its origin. Each invoice is a `purchase` event, followed by one complete paid-history proof (`POST /v1/evidence/paid-history`) from the demo ledger: its coverage starts at the user's creation time and lists every invoice of the user since then.
- **Webhook** (`POST /refref/webhook`). Create a webhook endpoint for this URL in the Console and set its secret as `REFREF_WEBHOOK_SECRET`. The route verifies the Standard Webhooks signature on the raw body, with five minutes of tolerance. A `reward.earned` custom Reward of the `storage_mb` unit for an ACME user grants its quantity as bonus storage, once per Reward ID, and answers 204, which RefRef records as the fulfillment. Another `reward.earned` gets 202, so RefRef records no fulfillment; an unknown user gets 404, so RefRef retries. A `reward.voided` of a granted Reward calls `POST /v1/rewards/{id}/revocation` and then takes the storage back. The dashboard shows the bonus storage.

  For the isolated demo, create a custom rule for 500 `storage_mb` (not the cash seed), a separate endpoint at `http://acme:3003/refref/webhook` subscribed to earned and voided with `on_delivery`, and put that endpoint's secret in the private demo env file **only**. Recreate just ACME before signing up. The receiver checks the signed event ID, both Project IDs, the Program and the registered beneficiary. Malformed events get 400, an out-of-scope storage Reward gets 403, and an unknown or unfinished account gets 404. A failed or mismatched revocation receipt gets 502 while the bonus remains. ACME stores grants and voids in memory; a restart loses this history. Do not use it as a production ledger.

## Checks

```bash
pnpm -F @refref/acme type:check
pnpm -F @refref/acme lint
pnpm -F @refref/acme test:run
pnpm -F @refref/acme build
```

Next.js uses `experimental.useTypeScriptCli: false` because this workspace aliases the `typescript` package to TypeScript 6, which has no `typescript/bin/tsc`.
