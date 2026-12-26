# @refref/better-auth

Server SDK for **classic** installations. Use this private local package with Better Auth `^1.7.32` and Node.js `^20.19.0 || >=22.12.0`. It is not a new publication of `0.1.0`. For native projects with participants, milestones and `refref_handle`, use `@refrefhq/better-auth` instead.

For strict TypeScript consumers, Better Auth's public types also reference `bun:sqlite` on Node. Install the optional type peers with `npm install -D @types/node@24.13.3 bun-types@1.3.8` (use `@types/node@22.20.5` on Node 22). Set `compilerOptions.types` to `["node", "bun-types/sqlite"]` alongside any other required types. No Bun runtime or `skipLibCheck` is required.

Choose the base **before** sending any data:

| Installation | Example `apiUrl` | Calls |
| --- | --- | --- |
| Direct classic | `https://classic.example.org` | `/v1/track/signup` and `/v1/track/purchase` (major) |
| Partner gateway | `https://partner.example.org/tracking` | Same paths under `/tracking`, plus `/v1/referrals/resolve` and frozen purchase |

Use the explicit operator URL, not a URL from a request. No credentials in the URL, query, fragment, redirects or hosted default. HTTPS is required by default, including when `NODE_ENV` is unset. HTTP is allowed only on loopback or a private IPv4 address with `NODE_ENV=development` or `NODE_ENV=test`. Keep the key and all callbacks on the server. Select the key for the installation, project, program and operation; a frozen-purchase key is not a classic signup key.

## Automatic signup, manual purchase

```ts
import { betterAuth } from "better-auth";
import { refrefAnalytics, RefRefAPIClient } from "@refref/better-auth";

const apiKey = process.env.REFREF_CLASSIC_KEY!;
const apiUrl = "https://partner.example.org/tracking";
const productId = process.env.REFREF_PRODUCT_ID!;
const programId = process.env.REFREF_PROGRAM_ID!;
export const auth = betterAuth({
  plugins: [refrefAnalytics({ apiKey, apiUrl, productId, programId })],
});
const client = new RefRefAPIClient(apiKey, apiUrl);
export function paid(userId: string, orderId: string, orderAmount: number) {
  return client.trackPurchase({
    productId, programId, timestamp: new Date().toISOString(),
    payload: { userId, orderId, orderAmount, currency: "USD" },
  });
}
```

The `user.create.after` database hook sends one signup on account creation, not on sign-in. It sends the user ID, email, name, timestamp, product, optional program and the selected code. Pass the incoming headers to `auth.api.signUpEmail` for direct server calls. The default cookie is `refref-refcode`; set `cookieName: "refref_refcode"` for the older manual cookie. No other cookie is tried. `disableSignupTracking: true` disables the hook. An async `customSignupTrack(data)` replaces the POST, including on failure. Tracking failures do not abort signup; diagnostics omit the payload. Keep callback diagnostics equally private.

## Manual signup instead of the plugin

```ts
import { extractRefcodeFromRequest, RefRefAPIClient } from "@refref/better-auth";

const direct = new RefRefAPIClient(
  process.env.REFREF_DIRECT_KEY!, "https://classic.example.org",
);
export async function accountCreated(request: Request, userId: string) {
  const result = await direct.trackSignup({
    timestamp: new Date().toISOString(), productId: process.env.REFREF_PRODUCT_ID!,
    payload: { userId, refcode: extractRefcodeFromRequest(request, "refref_refcode") },
  });
  return result.success ? result.data?.eventId : undefined;
}
```

Use **one** signup mechanism per account: do not pair manual signup with automatic tracking or install both signup plugins. There is no `auth.api.refrefClient` endpoint. Without `programId`, a direct signup may retain attribution without a program award; the partner gateway can infer the program from the code. Switching bases is a change in behavior, not a retry strategy.

`trackPurchase` above uses major units. For a frozen purchase, call `resolveReferral({ productId, programId, customerExternalId, code }, { signal })` on the partner base. Preserve the accepted `ReferralSnapshotV1` and send the complete `MinorPurchaseRequest` including `orderAmountMinor`, currency, customer and that snapshot. Inspect `result.success` before using `result.data`. The SDK checks scope, rewards and exact amounts against the frozen terms. An event receipt is not a payout. The client never retries an ambiguous POST; reconcile a missing receipt before resending. Requests time out after five seconds and responses are limited to 256 KiB. Tenant-defined `custom_*` facts belong to the native API with their own `sourceEventId`, not a classic `/track/event` route.
