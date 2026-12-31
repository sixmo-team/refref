# RefRef

RefRef runs referral and loyalty programs for your product. Your backend sends RefRef its signups and purchases. RefRef decides which referral each one belongs to, earns the Rewards that your Program defines, and tells your product about them.

This integration branch starts from the self-hosted **core edition**. For source changes, use [local development](#local-development-with-pnpm) in the current repository. Verified exports and disposable infrastructure are for the private stack and release checks. Do not install the original lock, reuse a live database or treat this branch as a released distribution.

[Website](https://refref.ai) · [Documentation](https://refref.ai/docs) · [Concepts](docs/concepts.md)

## What the core edition contains

- **Workspaces and Projects.** Console users with the roles owner, admin, and member, invitations, Workspace API keys, and a Live and a Sandbox Project for each product.
- **Referral capture.** A redirect service for share links and vanity links, a landing script that keeps the referral handle of a browser, and identification of that handle when the account is created.
- **Facts.** Events (`signup`, `purchase`, and your own `custom_*` types), refunds and other purchase adjustments, Subscriptions, and paid-history evidence, all through an idempotent `/v1` API.
- **Attribution.** One decision for each Event, one referral for each referee, an attribution window, and no self-referral.
- **Programs.** `referral` Programs (your customers refer) and `loyalty` Programs (a customer earns for its own activity), with enrollment, referral codes, and a lifecycle from draft to ended.
- **Rewards.** Benefit rules with immutable terms versions, cash, credit, discount, and custom Rewards, allowances and caps, adjustments after a refund, voids, and a ledger.
- **Fulfillment.** Your product grants a Reward (`operator`), or a person does (`manual`), and RefRef records it.
- **Webhooks.** Signed outbound events with retries, and fulfillment by webhook.
- **The Referral Widget.** An embeddable Widget with the share link, the referrals, and the Rewards of a participant.
- **A demo store** that shows the whole integration from the side of a product.

## Core edition and RefRef Cloud

The table compares upstream Core with its hosted product, **not** feature gates for this fork. This fork has its own mail transports and separate Better Auth SDKs. RefRef Cloud is not the mail relay.

| Area                  | Only in RefRef Cloud                                                        |
| --------------------- | --------------------------------------------------------------------------- |
| Provider integrations | Ready-made integrations with billing, commerce, and sign-in providers       |
| Reward delivery       | Automatic delivery of Rewards through a provider, and payouts with tax data |
| Partner programs      | Programs for partners, with applications and a partner portal               |
| Operations            | Managed hosting, email delivery, custom link domains, and support           |

In the core edition, your backend sends the facts through the `/v1` API, and your product or a person delivers each Reward.

## Architecture

```mermaid
flowchart LR
  subgraph product["Your product (demo: apps/acme, port 3003)"]
    page["Pages<br/>landing script and Widget"]
    backend["Backend"]
  end
  subgraph refref["RefRef"]
    refer["apps/refer :3002<br/>share link redirects"]
    api["apps/api :3001<br/>/v1 API"]
    core["apps/core :3004<br/>Better Auth, Console API,<br/>referral worker"]
    assets["apps/assets :3005<br/>browser bundles"]
    engine["packages/referral<br/>the engine"]
    db[("PostgreSQL<br/>packages/coredb")]
  end
  subgraph operator["Operator"]
    console["apps/webapp :3000<br/>Console"]
    auth["apps/auth :3006<br/>sign-in"]
  end
  visitor(["Visitor"]) -- "opens a share link" --> refer
  refer -- "redirect with a handoff" --> page
  page -- "loads" --> assets
  page -- "capture, Widget" --> api
  backend -- "signups, purchases (API key)" --> api
  core -- "webhooks" --> backend
  console --> core
  auth --> core
  api --> engine
  refer --> engine
  core --> engine
  engine --> db
```

The API and core call the same services of [`packages/referral`](packages/referral), so each rule lives in one place. The API stores a fact and answers at once. The referral worker in core then decides attribution, earns Rewards, applies adjustments, and sends webhooks.

## Private stack and isolated demo

Use the Node version from `.node-version` and the package manager pinned in `package.json`. For the private stack and demo, run the supply verifier **outside the checkout** against the exact export, signed `/admission` bundle, platform and offline store. A missing, stale or incomplete admission stops preparation. Do not use a network install, Corepack fallback or an unverified runtime.

When preparing a new bundle on the independent review host, populate the store and registry metadata with the pinned pnpm using `--store-dir=<bundle>/store --cache-dir=<bundle>/store/cache`. Include the versioned metadata in the signed inventory, not a user home or a cached verification verdict. Both offline install and `deploy` need the metadata to check package release ages. Re-admit the toolchain and store together when the pnpm pin changes.

Private and demo profiles have separate credentials and Compose projects. Run `node scripts/dev.mjs init` for private files under `../.local` (including `credentials.txt`); never expose this directory to a build or commit it. [PostgreSQL](packages/coredb/README.md) and [Core](apps/core/README.md) describe migrations, role separation and the mail file. Never use demo setup on a private installation.

After admission, `node scripts/dev.mjs init-demo` creates `../.local/demo.env` (0600). Keep the original file with that disposable project. Supply `REFREF_POSTGRES_SHA256`, `REFREF_DEMO_SHA256`, `REFREF_DEMO_WEB_SHA256` for preloaded approved images and `REFREF_DEMO_MAIL_FILE` for an isolated receiver. Use a clean environment with no inherited Compose options or overriding credentials:

```bash
docker compose --env-file ../.local/demo.env -p refref-demo -f docker-compose.yml --profile demo up --no-build --pull never
```

The demo uses loopback HTTP ports, not a published PostgreSQL port:

| Service          | URL                   | What it is                                    |
| ---------------- | --------------------- | --------------------------------------------- |
| Console          | http://localhost:3000 | The app of the operator                       |
| API              | http://localhost:3001 | The `/v1` API (`/openapi` has its definition) |
| Redirect service | http://localhost:3002 | Share links                                   |
| Demo store       | http://localhost:3003 | ACME, a store that uses RefRef                |
| Core             | http://localhost:3004 | Better Auth, the Console API, and the worker  |
| Assets           | http://localhost:3005 | The landing script and the Widget bundle      |
| Auth app         | http://localhost:3006 | Sign-in and sign-up                           |

These ports must be free. Do not expose the demo to a shared network.

### See a referral and a Reward

The demo setup creates a Console user, the ACME Project with a Live API key and a client secret, and a referral Program that pays its referrer 20% of each sale.

1. Open the demo store at http://localhost:3003 and sign up as a first user. This user is the referrer.
2. On the dashboard, open the Referral Widget and copy the share link.
3. Open the share link in a private window. The redirect service records the click and opens the signup page of the store. Select **Use my referral link** before signing up as a second user. This user is the referee.
4. Buy a plan as the second user.
5. Sign in at http://localhost:3000 with `demo@refref.invalid` (or `REFREF_DEMO_EMAIL`) and the `REFREF_DEMO_PASSWORD` in the private demo file. Compare the referral and Reward in the Console with the first user’s Widget.

To do the same steps with a script, run the demo check while the stack runs (Node 24, no install):

```bash
node --env-file=../.local/demo.env scripts/demo-check.mjs
```

It signs up a referrer and a referee in the demo store, opens the share link, sends a purchase, and reads the referral and the earned Reward from the `/v1` API.

### Accounts and shutdown

When signup is enabled, verify an account using the configured mail receiver. Do not search logs for links or use public mail services in a demo. Stop with the same project and inputs, replacing `up --no-build --pull never` with `down`. Preserve the volumes and all credentials together. Only destroy volumes for an intentionally discarded demo.

### Private operator commands

Use `node scripts/dev.mjs <command>` directly in the signed export on the private worker, never on a production engine. Do not invoke pnpm there: it can try to install dependencies even for `status`. `init` creates the installation ID and the original credentials in `../.local`. Supply `tls.crt` and `tls.key` there as separate 0600 files, covering all approved hostnames. The worker UID is 1000, matching the private runtime. Use a private parent directory per installation.

- `build` writes a candidate OCI set under `../.local`. It does not publish, tag, approve or activate images. Supply the set for independent provenance, SBOM, advisory and content review; load only approved manifests on the dedicated engine.
- `up` selects the complete reviewed set and starts the database, migrator, backend, assets and then the loopback gateway. A running set cannot be replaced in place. `bootstrap` creates or verifies the single initial owner; use the protected credentials file, never logs. `status` shows the report version and service states. `logs` returns at most 100 records of timestamps, severity, method and HTTP status, never raw messages.
- `down` removes only this project's services, networks and transient secret mounts. It accepts the **original signed export** after its admission expires, for shutdown only. `build`, `status`, `logs` and `down` need the installation ID, not the original passwords. Keep the matching report, image selection, data volume, owner record and original credentials; `up` and `bootstrap` require the credentials. After interrupted startup use `down` before retrying. Do not repair a partial database by deleting its marker or credentials.

The VM owns the isolated filter/sensor lease, and `/run/refref-private/<installation>/` (root-owned, no untrusted writers). `buildkit.sock` + `builder.json` bind the lease, installation, report SHA-256, verifier, BuildKit and buildctl digests, storage and enforced resource limits. `engine.sock` + `images.json` bind the lease, same installation and report, the four output manifest digests, review decisions and optional service origins. Never copy a candidate manifest into this control directory as an approval. A missing verified worker, incomplete release or unobserved network policy blocks startup.

Set `teamMemberLimit` and `pendingInviteLimit` independently in `images.json`
(positive safe integers, each defaults to 100). Local and demo equivalents:
`REFREF_TEAM_MEMBER_LIMIT` and `REFREF_PENDING_INVITE_LIMIT`.

### Optional private links

Omit `images.json.network` for standalone operation. To authorize private
links, the operator specifies `network.actor` (1–100 ASCII letters, digits
or `._-`) and at least one of:

- `billingBridge: {id, members}`: full internal bridge ID and 1–16 distinct
  approved billing container IDs. Only the gateway joins that bridge.
  Filter port 8080 on the billing interface. It forwards keyed JSON POSTs
  for `/tracking/v1/referrals/resolve` and `/tracking/v1/track/purchase`
  without rewriting the path. This grants no API key or domain rights.
- `webhookDestinations: [{origin, address}]`: 1–16 canonical HTTPS origins
  with DNS names and a single pinned public IP per host. The VM must restrict
  DNS and TLS egress to the approved names, addresses and ports. No public
  resolver is needed.

Both VM network authorities must bind the same `network` object and
`manifestSha256` (SHA-256 of the exact `images.json` bytes) to this
installation and lease. Do not attach live networks to tests or enable
billing before the API, isolation and settlement checks pass.

## Local development with pnpm

Use Node 24, the pinned pnpm version and `pnpm install --ignore-scripts` in this directory. Review any lockfile changes. Editing and checking application sources does not require the original Git trees, an `/admission` mount or a Docker daemon. `pnpm dev` runs directly from the workspace. `pnpm dev:local help` lists the separate operator commands; it is not the development server. See the [database guide](packages/coredb/README.md) for role and migration requirements. Do not seed an existing database or use the test runner for local application data.

For local application services, use a new durable PG16 cluster on loopback. Run `initdb` and `pg_ctl` unprivileged in a fresh private directory. Listen on `127.0.0.1` with SCRAM and fsync enabled. Use a new database owned by a non-superuser migrator and a separate application role with schema usage and DML, not schema ownership. Set `umask 077`. Do not reuse a database, run the demo setup or mount a Docker socket.

1. Start with no inherited production settings or global `PORT`, `DATABASE_URL`, `PG*` or provider credentials. `node scripts/dev.mjs check-ports` must succeed before migrations. Stop on a conflict; never free a port by killing its owner.
2. In the migration process **only**, set `DATABASE_URL` from the new local migration role and run `pnpm db:migrate`. Return to the application role. Use `psql` with that role and a private password file to inspect `\dt public.*`. `db:generate` and `db:studio` are separate coredb maintenance commands; neither is needed for startup. Do not apply unregistered partner SQL.
3. Create `apps/{core,api,refer}/.env` individually, mode `0600`, with the application URL of this database and `HOST=127.0.0.1`. Core and API use the same new `BETTER_AUTH_SECRET`, `ENABLE_PASSWORD_AUTH=true`, `DISABLE_SIGN_UP=false` and the same public origins. Configure only the test SMTP/TLS receiver for Core. Do not put credentials in the repository root, an SPA, a `VITE_*` setting or a CLI option. Keep credentials stable across watch restarts.
4. Use HTTP on localhost: Console `3000`, API `3001`, Refer `3002`, Core `3004`, Assets `3005`, Auth `3006`. Serve Assets on loopback. Keep the demo, website and private data out of this project.

```bash
export HOST=127.0.0.1
export VITE_REFREF_API_ENDPOINT=http://localhost:3001
pnpm exec turbo run build --filter='@refref/widget^...' --force
pnpm -F @refref/assets build
pnpm dev --filter=@refref/webapp --filter=@refref/auth-app --filter=@refref/api --filter=@refref/core --filter=@refref/refer --filter=@refref/assets
```

Open Console and verify your own account through the isolated receiver. Check API `/openapi` and the static bundles on Assets. The Assets watcher copies built files; rebuild changed bundles separately with `pnpm -F @refref/widget -F @refref/attribution-script build`. Inspect built JS for credentials before using it. For preview stop the SPA watchers; if you stopped the whole group, first restart the four services using the same filters without the SPAs.

```bash
pnpm -F @refref/webapp -F @refref/auth-app build
# Run in two separate terminals, on the same SPA origins:
pnpm -F @refref/webapp preview
pnpm -F @refref/auth-app preview
```

Use `pnpm test:run` for units and `pnpm -F @refref/api test:watch` while editing the API. Database tests run only in the disposable runner, browser journeys in the isolated test profile. Stop your own processes and use `pg_ctl` on your own data directory only.

### Local Cloud-denied regression

With a populated pnpm store and metadata cache for the pinned version, run `node scripts/loopback.mjs` as a non-root
user in a disposable Linux network namespace containing **only** `lo` (up),
without any `.env`, provider credentials, DB URLs or a Docker socket.
Set `REFREF_BROWSER` to Chromium and `REFREF_PG_BIN` to the PostgreSQL 16
bin directory with `btree_gist` installed. The command refuses a host network,
probes IPv4 and IPv6 denial, installs from the frozen lock offline, builds the
services and clients, and runs packed SDK and widget consumers. It starts a
new durable cluster on port 55432, migrates it twice, verifies signup in
Chromium through a non-forwarding STARTTLS relay, rejects verification replay from another
browser, checks invitation acceptance after password recovery, switches
Sandbox/Live and installs both program types. It checks worker credit,
replay, manual fulfillment and an ACME referral between separate browser contexts.
The buyer pays a simulated invoice and retries it. The API and the referrer's
widget must agree on one USD 6.00 credit. Its data is disposable. This is not a
private deployment approval. The same run joins two published programs by
keyboard at 375 px and switches projects in two tabs with a delayed response.

Auth cookies use the `refref` prefix. When upgrading an instance that used
the Better Auth default, sign in again; old cookie names are not accepted.

### Historical merge checks

Only for work on the merge or data transfer, with the original Git history available:

```bash
node scripts/port-map.mjs --phase plan
node docs/superpowers/tests/selfhost-contracts.mjs
node --test scripts/transfer-{preflight,inputs,recovery,verify}.test.mjs
```

The inventory is not release evidence. The self-hosted controls exercise the original B/F/U objects, not the current implementation. For transfer tests without Git, use the [isolated transfer runner](packages/coredb/README.md#test-databases).

#### Local parity observations

`node scripts/local-parity.mjs check` verifies `test-bindings.tsv` against
the parity register and the contents of every linked test file. Its first
line is the reviewed fingerprint. Row numbers include the register header;
`.` means the row's target suite and `*N` requires N distinct test titles
at that location. After moving a test, review its assertion
and line references before updating the stamp with `fingerprint`.

In a clean checkout run `node scripts/local-parity.mjs start DIR` with a
new directory outside version control. Collect Vitest JSON with
`--includeTaskLocation` (`*.vitest.json`), Playwright JSON (`*.playwright.json`)
and Node results (`--test-reporter=./scripts/local-parity.mjs`, `*.node.jsonl`)
there. For the isolated build use `node scripts/loopback.mjs --jsonl >
DIR/loopback.node.jsonl`. In the same kind of **loopback-only network
namespace**, with the built apps, PostgreSQL 16, OpenSSL and nginx with
the stream module, run `node --test --test-reporter=./scripts/local-parity.mjs
--test-reporter-destination=DIR/gateway.node.jsonl scripts/gateway-probes.test.mjs`.
`REFREF_NGINX_ROOT` can point at an extracted nginx installation with
`usr/sbin/nginx`, `usr/lib/nginx` and `etc/nginx`. This starts and stops only
fresh temporary clusters, never an operator's database. Local probes do not
prove Docker network isolation. Run `node scripts/local-parity.mjs report DIR`
on the same commit. `observations.json` records actual test locations, titles,
results and unresolved requirements. `controls.tsv` groups them by feature,
with line numbers in `parity.tsv` for the matrix entry and every outstanding
case. A missing local test is fatal, including when both trees missed it.
Only a test explicitly marked `@vm` in the binding table can remain pending
as `operator`. It still requires a real stand for release. `observed` means every linked declaration
was seen without a failed or skipped variant, not that every business assertion
was independently certified. Missing, unbound and external checks are not
passes. This report never authorizes deployment or replaces release evidence.
For the merge, start a fresh run, then use `report MERGE_DIR PORT_DIR`.
The second parent must be the previously tested port with the identical
Git tree. Both runs must contain the same test titles, locations and
multiplicities; `unseen` lists missing declarations, including VM-only tests.

### Private verification only

`node --test scripts/runtime.integration.test.mjs` operates only in a dedicated
disposable VM. Keep `images.json` on the normal private profile. The provisioner
must separately authorize the fresh engine with root-owned `test-engine.json`
next to `images.json` (neither group nor world writable). Include exactly
`disposable: true`, `installation`, `lease`, `imagesSha256` (the hash of the
unchanged `images.json` bytes), and `socket` (the decimal `device:inode` of
`engine.sock`). Never issue this marker on a persistent installation.

Keep the admitted export read-only in a dedicated directory with a private writable parent. Run `node scripts/dev.mjs audit` and `node scripts/dev.mjs prepare` from that export on the isolated worker. Preparation creates `../prepared` from the exact signed inventory and refuses to replace an existing directory. Change into that working copy for the private verification commands. Always invoke operator commands from the original export.

`node scripts/dev.mjs audit` prints the admitted version count and reviewed advisory exceptions. `audit --prod` shows only packages reachable from non-dev and optional workspace dependencies (including peer-specific snapshots). Both verify the **entire** signed graph and toolchain first. The protected verifier must support the matching `--all` and `--prod` options. Neither command installs, updates or sends a package inventory.

In the admitted, networkless test VM, `node scripts/dev.mjs testdb` validates a freshly migrated PG16 test database through the coredb schema suite. `node scripts/dev.mjs run pnpm -F @refref/api test:db test/request-limits.db.test.ts` starts another fresh database and executes the arguments in its isolated runner. Each command tears down only its own instances. Nothing is shared with the development or private database. The administrator provides `REFREF_DB_TEST_VM=isolated`, `REFREF_DB_TEST_SOCKET=/run/refref-test/<engine>.sock`, and the protected sibling `<engine>.sock.images.json` naming the SHA-256 of the current signed report (`report`) and approved runner manifest (`runner`). Do not point these commands at a normal Docker daemon.

| Command             | Result                                                     |
| ------------------- | ---------------------------------------------------------- |
| `pnpm build`        | Builds every package and app                               |
| `pnpm type:check`   | Type check (TypeScript 7)                                  |
| `pnpm lint`         | ESLint with type-aware rules                               |
| `pnpm format:check` | Prettier on `**/*.{ts,tsx,md}`                             |
| `pnpm test:run`     | Unit tests                                                 |
| `pnpm test:db`      | Database tests on PostgreSQL (see [Testing](#testing))     |
| `pnpm db:migrate`   | Applies the migrations of `packages/coredb`                |
| `pnpm demo:setup`   | Prepares the demo user, Project, Program, and credentials  |
| `pnpm demo:check`   | Runs `scripts/demo-check.mjs` against the running services |

## Repository map

| Path                                                         | Responsibility                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| [`packages/referral`](packages/referral)                     | The engine: intake, capture, attribution, earning, fulfillment, webhooks        |
| [`packages/coredb`](packages/coredb)                         | The Drizzle schema of PostgreSQL, its migrations, and its database guards       |
| [`packages/api-contracts`](packages/api-contracts)           | The HTTP contracts of the `/v1` API and the Console API, and the error envelope |
| [`packages/types`](packages/types)                           | Shared schemas and every closed value set                                       |
| [`packages/auth`](packages/auth)                             | The Better Auth configuration: users, Workspaces, invitations, API keys         |
| [`packages/widget`](packages/widget)                         | The embeddable Referral Widget                                                  |
| [`packages/attribution-script`](packages/attribution-script) | The landing script: exchanges a referral handoff for the handle of the browser  |
| [`packages/refref-better-auth`](packages/refref-better-auth) | A Better Auth plugin that sends signups to RefRef (MIT)                         |
| [`packages/ui`](packages/ui)                                 | Shared React components of the Console, the auth app, and the Widget            |
| [`packages/email-templates`](packages/email-templates)       | The emails of authentication                                                    |
| [`packages/utils`](packages/utils), [`id`](packages/id)      | Fastify plugins and error senders; prefixed IDs                                 |
| [`apps/api`](apps/api)                                       | The product API: intake, identity, management routes, and the Widget routes     |
| [`apps/core`](apps/core)                                     | Better Auth, the Console API (`/apps/v1`), and the referral worker              |
| [`apps/refer`](apps/refer)                                   | The redirect service of referral codes and vanity links                         |
| [`apps/assets`](apps/assets)                                 | Builds and serves the browser bundles                                           |
| [`apps/webapp`](apps/webapp)                                 | The Console, a Vite single-page app                                             |
| [`apps/auth`](apps/auth)                                     | The auth app: sign-in, sign-up, password reset, invitations                     |
| [`apps/acme`](apps/acme)                                     | The demo store, a Next.js app that integrates RefRef                            |
| [`scripts/demo-check.mjs`](scripts/demo-check.mjs)           | The scripted demo of a referral and a Reward                                    |
| [`docs/concepts.md`](docs/concepts.md)                       | The domain model                                                                |

## How a referral is decided

[`docs/concepts.md`](docs/concepts.md) explains each record. The code path of one referral is short:

1. **Click.** [`apps/refer/src/routes/r.ts`](apps/refer/src/routes/r.ts) finds the referral code and calls `createTouch` in [`capture.ts`](packages/referral/src/capture.ts). The touch is the evidence of the click. The visitor goes to the landing page with a signed handoff.
2. **Handle.** The landing script posts the handoff to `POST /v1/capture` (`captureHandle`), and keeps the handle that it gets in a first-party cookie. The handle is the record of one browser before RefRef knows the person.
3. **Identification.** When the account is created, the backend sends the signup with the handle. `identifyHandle` in [`identify.ts`](packages/referral/src/identify.ts) records that the handle belongs to that participant.
4. **Intake.** [`events.ts`](packages/referral/src/events.ts) stores each Event once, by its key and a hash of its facts, and queues it.
5. **Attribution.** The attribution pass in [`processing.ts`](packages/referral/src/processing.ts) gives each Event one decision. For the first qualifying Event of a referee, [`attribution.ts`](packages/referral/src/attribution.ts) selects the touch: a referral code on the Event, else the latest click inside the attribution window, from an enrolled referrer, and never a self-referral. The selection becomes the `referral`, and it stays.
6. **Reward.** The Reward pass in [`earning.ts`](packages/referral/src/earning.ts) evaluates each benefit rule of the Program with the terms version that was in effect when the Event occurred ([`qualification.ts`](packages/referral/src/qualification.ts), [`calculations.ts`](packages/referral/src/calculations.ts)). It checks the allowance and the cap, then writes the evaluation and the `earnedReward`.
7. **After the Reward.** [`fulfillment.ts`](packages/referral/src/fulfillment.ts) keeps the delivery record, [`adjustments.ts`](packages/referral/src/adjustments.ts) applies refunds, [`rewards.ts`](packages/referral/src/rewards.ts) and [`referral-void.ts`](packages/referral/src/referral-void.ts) apply voids, and [`webhooks.ts`](packages/referral/src/webhooks.ts) sends the signed events.

The database enforces the invariants below the services: the guards of [`packages/coredb/drizzle/0001_guards.sql`](packages/coredb/drizzle/0001_guards.sql) keep facts append-only and keep each row inside its Project. The [engine README](packages/referral/README.md) lists the guarantees and the lock order.

## Testing

```bash
pnpm type:check
pnpm lint
pnpm test:run
```

Use only the [disposable PostgreSQL 16 test stack](packages/coredb/README.md#test-databases) for database tests. The runner receives a separate test role and checks the target before creating or deleting any test databases. Do not override `TEST_DATABASE_URL` with an application URL.

## License

The repository is licensed under the [GNU Affero General Public License v3.0](LICENSE). The [Core](packages/refref-better-auth/LICENSE) and [classic](packages/classic-better-auth/package.json) Better Auth SDKs declare MIT. Preserve the licenses of any other code you distribute.
