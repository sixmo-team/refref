# RefRef public site

This is an optional static site, not a Console server or a gateway route. Work in a separate copy of this directory on a local filesystem with atomic rename and symbolic links. No install, package manager, secrets, cloud service or network is needed for a normal build. Use the approved Node 24 runtime. From the copy:

```sh
node scripts/build.mjs --lint
node scripts/build.mjs
node scripts/serve.mjs
```

Open http://127.0.0.1:4173 (or choose SITE_PORT). Stop with Ctrl-C. The build writes a new .releases directory entry and switches out to the verified static tree. Serve only the resolved out directory, never the source or its parent. Map /docs to /docs/platform, map extensionless guide paths to their index.html, return real 404s, serve /api/search as application/json and .mjs as JavaScript. No SPA fallback. The server here binds only to loopback. Run the independent tests with `node --test scripts/export.test.mjs scripts/api-profiles.test.mjs scripts/forms.test.mjs scripts/content.test.mjs`. Tests use synthetic documents and loopback HTTP. Browser journeys live separately under apps/e2e; they require an admitted Chromium/Playwright runner.

## Build options

- Leave NEXT_PUBLIC_APP_URL unset for local use: no canonical URL, empty sitemap and robots disallow all. A bare, canonical HTTPS origin (no trailing slash) sets metadata, sitemap and robots together. Setting this does not grant publishing permission. Distribution requires independent release, asset and corresponding-source approval; this tool does not deploy anything.
- Optional SITE_REPOSITORY_URL and SITE_COMMUNITY_URL are explicit HTTPS links on local choice pages. No userinfo, query strings or fragments. They do not redirect, embed or prefetch anything. A project homepage does not replace the operator's obligation to supply corresponding source for the deployed version.
- Set REFREF_SOURCE_APP_ORIGIN to the separately approved bare HTTPS Console origin, distinct from the site. The footer and /github then point to the anonymous /source/ page there, not to the repository. Before publication verify that the downloaded archive matches the independently approved commit, digest, build instructions, notices and licenses. Include that same Console origin as sourceAppOrigin in the separate site admission profile. A local preview without an approved archive can omit this setting; it still offers the site LICENSE but does not establish release readiness.
- Forms are off by default. To enable contact or subscriptions independently, set SITE_CONTACT_URL or SITE_SUBSCRIBE_URL to the exact HTTPS receiver. Supply a separately reviewed identical SITE_CONTACT_APPROVED or SITE_SUBSCRIBE_APPROVED, a public SITE_RECIPIENT name, and a reviewed SITE_PRIVACY_NOTICE stating purpose, retention, access, deletion and how to withdraw consent. These values are public; do not put secrets in them. Review /privacy on the built copy. A loopback HTTP receiver on 127.0.0.1 with explicit port is for disposable tests only (SITE_TEST_LOOPBACK=true and no public origin).
- The receiver must allow only this site's exact Origin. For cross-origin requests allow OPTIONS and POST with Content-Type; do not require cookies, issue redirects, or reflect arbitrary origins. Reject unexpected fields, wrong types, blank values, missing consent, repeated or abusive requests. Do not log request data. Store a valid request before replying 2xx application/json with `{"accepted":true}`. This acknowledges acceptance, not delivery, reading or enrollment. After an uncertain response reconcile with the receiver before retrying. Honor deletion and consent withdrawal at the operator, including pending requests.

Contact payload: `{form_name:"contact_form",firstname,lastname,email,message,terms:true}`. Name parts up to 80 characters each, email 254, message 4000. Subscriptions: `{form_name,email,terms:true}`; form_name is one of blog_subscription, footer_subscription or changelog_subscription. The four forms have independent statuses. Without JavaScript no fields are mounted.
The receiver's success body must contain only `accepted: true`. Other fields or an ambiguous response leave the request unconfirmed. Email must use a dot-separated local part and a fully qualified domain. Unknown contact, subscription, recipient and privacy settings stop the build.

## Server contracts

The default export has local integration guides and reports missing projections. To include a release's reviewed operation lists, stage only openapi.yaml, classic-openapi.yaml, partner-openapi.yaml and profiles.json in a separate read-only directory. Set SITE_SPECS_DIR and the **independently approved** SITE_PROFILES_SHA256 of the raw profiles.json bytes, then run `node scripts/build.mjs --docs`. Use the same settings for refresh and later builds. The profiles.json object has keys native, direct and partner. Each value has sha256 (raw schema bytes), version (info.version), server (the single servers URL), and operations (array of strings like `GET /v1/programs WorkspaceApiKey` or `GET /health public`). The reviewer must compare the complete projection, schemes and input bytes to the actual gateway responses, including the absence of private-only paths. Regenerate approvals after route changes.

The reader handles OpenAPI 3.1.0 JSON and the release generator's block YAML format, not arbitrary YAML. It does not resolve remote files. Native uses the release's local example server or /, direct uses /, partner uses /tracking once. The sample in examples/merchant.mjs is for a trusted merchant backend. Set MERCHANT_NATIVE_ORIGIN and/or a different MERCHANT_DIRECT_ORIGIN there, never from browser data. Pass the corresponding origin, a scoped key and authenticated account identifiers. Preserve the original signup payload (including timestamp for classic) on retry. Do not log these arguments. MERCHANT_TEST_LOOPBACK=true permits synthetic loopback HTTP only in tests.

## Reviewed local blog snapshots

There are no historical articles in this source. An ordinary build does not fetch content. The importer accepts a local directory or a read-only loopback mirror exposing S3 path-style ListObjectsV2 and GetObject. No bucket credentials, SDK credential discovery or public cloud access. Configure a separate mirror under your own access controls. Use the exact BLOG_ENDPOINT (HTTPS 127.0.0.1 with explicit port; plain HTTP only with SITE_TEST_LOOPBACK=true), BLOG_PREFIX and BLOG_IMAGES_PREFIX (non-overlapping directory names ending in /). The same endpoint identifies the mirror in an offline directory import.

Review every source and media file, its rights and the exact bytes **before** approving a manifest. Obtain BLOG_MANIFEST_SHA256 through an independent approval channel, not from the mirror. Inputs are UTF-8 JSON `{endpoint,bucket,region,objects:[{key,bytes,sha256}]}` with lowercase SHA-256. At most 256 objects, 32 MiB total, 256 KiB per post and 4 MiB per image. Supply one flat name per prefix with lowercase letters, digits and hyphens; posts use .mdx and images .png, .jpg, .jpeg or .webp. The renderer accepts inert Markdown only (paragraphs, ## and ### headings, emphasis, inline code and local links/images). No JSX, embedded HTML, imports or expression evaluation. A post needs front matter between --- lines with title, author, optional description, optional image such as /blog/cover.png, integer priority and a valid UTC date YYYY-MM-DD or a date prefix in the filename. A signature check is not a substitute for human media review.

```sh
node scripts/fetch-content.mjs --manifest /review/manifest.json --dry-run
node scripts/fetch-content.mjs --manifest /review/manifest.json --source /review/files
node scripts/refresh-content.mjs --manifest /review/manifest.json --source /review/files
node scripts/cleanup-content.mjs --dry-run
```

Omit --source only to use the configured local mirror. Dry-run lists approved keys and sizes without requests. Fetch stages a validated but inactive release. Refresh validates all objects, builds and checks links, then switches the local pointer. A reviewed empty manifest clears the published list; a failed refresh does not. Keep the matching approval settings for ordinary rebuilds with content. Use `node scripts/build.mjs --activate .releases/release-XXXXXX` with the actual prior directory printed by the tool and its approved manifest digest to roll back. Verify the prior release's configuration and approvals first. The local fingerprint detects accidental changes, not a malicious writer with access to the release store. Restrict write access. Cleanup without --dry-run deletes only marked inactive releases **including rollback targets**, never the active release or source files. Preserve backups first.

Cleanup skips inactive releases whose files no longer match their checksums. Inspect those directories manually before removing anything.

## Provenance and limits

This adaptation uses the B (81af934) and F (3c7a0d0) RefRef site, distributed under the repository GNU AGPL v3 (see LICENSE). The platform guide order, Overview, glossary, participant terminology, split hero, example cards, neutral palette and announcement are adapted from apps/www in those revisions. The October status is from F, not a deployment notice. The renderer, inert content reader and browser interactions are native replacements; this is not an installed Next/Fumadocs build. No third-party photos, screenshots, font files, payment media or old analytics scripts are included.

Retained first-party files from F apps/www/public, unchanged in B, with SHA-256:

- refref-logo-dark.png — ee961ac7112c3329afe9844a63412cf0b5ff8cb4c6b895160e68786534c13a77
- refref-icon.png (also local opengraph-image.png) — ba34ff80ded6e638e550f1b02992a850ebfca345cce1084f4e4c0f7bec5c7cf1

No additional trademark rights are asserted. Confirm release-specific permissions and source distribution before any network publication.
