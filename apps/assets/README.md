# RefRef Assets

`@refref/assets` builds the browser bundles of RefRef into `public/` and serves them: the [landing script](../../packages/attribution-script/README.md), the [Referral Widget](../../packages/widget/README.md), and the Widget page for app WebViews.

## Build

Use the [admitted source workspace](../../README.md#local-development-with-pnpm). On a clean export build the Widget's workspace dependencies first. The bundles use `VITE_REFREF_API_ENDPOINT` when a page does not give the API URL (`data-api-url` on the landing script, `apiUrl` in Widget `init`). Set it before the build:

```bash
export VITE_REFREF_API_ENDPOINT="http://localhost:3001"
pnpm exec turbo run build --filter='@refref/widget^...' --force
pnpm -F @refref/assets build           # development bundles
pnpm -F @refref/assets build:release   # production (minified) bundles
```

The build runs the builds of `@refref/widget` and `@refref/attribution-script` and copies their output to `public/`:

| File                              | Source                       |
| --------------------------------- | ---------------------------- |
| `attribution.v1.js`               | `@refref/attribution-script` |
| `widget.v1.js`                    | `@refref/widget`             |
| `app/widget.html` and its `app/*` | `@refref/widget` (app page)  |
| `_headers`                        | `@refref/widget` (app page)  |

`_headers` holds the response headers of the app page: a Content Security Policy that allows connections only to the origin of `VITE_REFREF_API_ENDPOINT`, and `Referrer-Policy: no-referrer`.

## Serve

```bash
export HOST=127.0.0.1
pnpm -F @refref/assets start   # http://localhost:3005
pnpm -F @refref/assets dev     # copies new package builds and serves them
```

`src/server.ts` is a small `node:http` server with no dependencies. It serves the files of `public/` with their content type, `Access-Control-Allow-Origin: *`, and `Cache-Control: no-cache`, and adds the headers of `_headers` to the paths that match. It also serves these aliases:

| Request path                                                           | File                |
| ---------------------------------------------------------------------- | ------------------- |
| `/attribution.js`, `/attribution.latest.js`, `/scripts/attribution.js` | `attribution.v1.js` |
| `/widget.js`, `/widget.latest.js`, `/scripts/widget.js`                | `widget.v1.js`      |
| `/app/widget`                                                          | `app/widget.html`   |

Choose `start` or `dev`, not both. Watch mode copies **built files**, not source edits. In another terminal with the same public endpoint, run `pnpm -F @refref/widget -F @refref/attribution-script build`. Compare `/widget.js` and `/attribution.js` on port 3005 to the new `dist/*.umd.js` files. Assets needs no database, mail or auth credentials.

## Checks

```bash
pnpm -F @refref/assets type:check
pnpm -F @refref/assets lint
pnpm -F @refref/assets build
```
