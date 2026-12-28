import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const classicName = "@refref/better-auth";
const nativeName = "@refrefhq/better-auth";
const classicDir = join(root, "packages/classic-better-auth");
const nativeDir = join(root, "packages/refref-better-auth");
const manifest = async (dir) => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));

// Reuse only declared dependencies from the admitted, frozen installation.
// Do not install a second unfrozen graph or link the workspace node_modules.
async function linkPackage(source, target, name) {
  const link = join(target, "node_modules", name);
  await mkdir(dirname(link), { recursive: true });
  await symlink(await realpath(join(source, "node_modules", name)), link, "dir");
}
export async function packedSDKs(t) {
  const dir = await mkdtemp(join(tmpdir(), "refref-consumer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.ok(!dir.startsWith(`${root}/`), "TMPDIR must be outside the checkout");
  await writeFile(join(dir, "package.json"), JSON.stringify({ private: true }));
  const optionalPeers = ["@types/node", "bun-types"];
  for (const peer of ["better-auth", ...optionalPeers]) await linkPackage(classicDir, dir, peer);
  const packedFiles = new Set();
  for (const [name, cwd] of [[classicName, classicDir], [nativeName, nativeDir]]) {
    const pkg = await manifest(cwd);
    assert.equal(pkg.name, name);
    if (name === classicName) assert.notEqual(pkg.version, "0.1.0");
    execFileSync("pnpm", ["pack", "--pack-destination", dir], {
      cwd,
      env: {
        ...process.env,
        COREPACK_ENABLE_NETWORK: "0",
        npm_config_offline: "true",
        npm_config_ignore_scripts: "true",
      },
      stdio: "inherit",
    });
    const archives = (await readdir(dir)).filter(file => file.endsWith(".tgz") && !packedFiles.has(file));
    assert.equal(archives.length, 1);
    packedFiles.add(archives[0]);
    const pkgDir = join(dir, "node_modules", name);
    await mkdir(pkgDir, { recursive: true });
    execFileSync("tar", ["-xzf", join(dir, archives[0]), "--strip-components=1", "-C", pkgDir]);
    const packed = await manifest(pkgDir);
    assert.equal(packed.name, name);
    assert.equal(packed.peerDependencies["better-auth"], "^1.7.32");
    for (const peer of optionalPeers) {
      assert.ok(packed.peerDependencies[peer] && packed.peerDependenciesMeta[peer].optional);
    }
    for (const dep of Object.keys(packed.dependencies)) {
      assert.ok(!dep.startsWith("@refref/"), `private dependency ${dep}`);
      await linkPackage(cwd, pkgDir, dep);
    }
    for (const file of await readdir(join(pkgDir, "dist"), { recursive: true })) {
      assert.ok(!file.endsWith(".map"));
      if (/\.[cm]?[jt]s$/.test(file)) {
        const artifact = await readFile(join(pkgDir, "dist", file), "utf8");
        assert.doesNotMatch(artifact, /["']@refref\/(?:api-contracts|types)(?:\/|["'])/);
      }
    }
  }
  const consumer = `
    import * as F from '@refref/better-auth';
    import * as U from '@refrefhq/better-auth';
    import type { BetterAuthPlugin } from 'better-auth';
    declare const config: F.RefRefPluginOptions;
    const plugin: BetterAuthPlugin = F.refrefAnalytics({ ...config, customSignupTrack: async (data: F.SignupTrackingData) => { data.refcode?.toUpperCase(); } });
    const client = new F.RefRefAPIClient(config.apiKey, config.apiUrl);
    declare const signup: F.SignupTrackingPayload;
    declare const major: F.PurchaseTrackingPayload;
    declare const minor: F.MinorPurchaseRequest;
    const snapshot: F.ReferralSnapshotV1 = F.referralSnapshotV1Schema.parse(minor.payload.referralSnapshot);
    const captured: Promise<F.TrackingResponse> = client.trackSignup(signup);
    const event: Promise<F.TrackingEventData | undefined> = client.trackPurchase(major).then(result => result.data);
    const purchase: Promise<F.ReferralApiResult<F.MinorPurchaseResponse>> = client.trackPurchase(F.minorPurchaseRequestSchema.parse(minor));
    const resolve: Promise<F.ReferralApiResult<F.ReferralCodeResolution>> = client.resolveReferral(F.resolveReferralRequestSchema.parse({}), { signal: AbortSignal.timeout(100) });
    F.minorPurchaseResponseSchema.parse({}); F.referralCodeResolutionSchema.parse({});
    F.extractRefcodeFromContext({ headers: new Headers() }); F.extractRefcodeFromRequest(new Request('https://shop.example/'));
    const native = new U.RefRefAPIClient(config.apiKey, config.apiUrl);
    declare const delivery: U.RefRefDelivery;
    declare const identify: U.IdentifyInput;
    declare const fact: U.SignupTrackingPayload;
    declare const opts: U.RefRefPluginOptions;
    declare const user: U.SignupUser;
    declare const group: U.SignupOrganization;
    const data: U.SignupTrackingData = { participant: { kind: 'individual', externalId: user.id } };
    const result: Promise<U.TrackingResponse> = native.trackSignup(fact);
    native.deliver(delivery); native.identify(identify); U.refrefAnalytics(opts);
    native.trackCustomEvent({ projectId: group.id, type: 'custom_joined', ...data, occurredAt: '2026-01-01T00:00:00Z', sourceEventId: 'joined:1' });
    // @ts-expect-error a native fact is not a classic envelope
    client.trackSignup(fact);
    // @ts-expect-error a credential destination is mandatory
    new U.RefRefAPIClient(config.apiKey);
  `;
  for (const ext of ["mts", "cts"]) await writeFile(join(dir, `consumer.${ext}`), consumer);
  execFileSync(join(classicDir, "node_modules/.bin/tsc"), [
    "--noEmit", "--strict", "--module", "NodeNext", "--target", "ES2022", "--types", "node,bun-types/sqlite",
    "consumer.mts", "consumer.cts"], { cwd: dir, stdio: "inherit" });
  const loader = join(dir, "consumer.mjs");
  await writeFile(loader, `
    export * as legacyEsm from '${classicName}';
    export * as nativeEsm from '${nativeName}';
    export { betterAuth } from 'better-auth';
    export { memoryAdapter } from 'better-auth/adapters/memory';
  `);
  const require = createRequire(loader);
  return { ...await import(pathToFileURL(loader)), legacyCjs: require(classicName), nativeCjs: require(nativeName) };
}
