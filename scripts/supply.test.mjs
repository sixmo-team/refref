import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { checkAdmission } from './supply.mjs';
const { packageManager } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const now = Date.parse('2026-12-26T00:00:00.000Z');
const expiresAt = '2026-12-27T00:00:00.000Z';
const coordinate = '@esbuild/linux-x64@0.28.2';
const finding = 'GHSA-1234-5678-abcd';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function tar(files) {
  const blocks = [];
  for (const [name, data] of files) {
    const bytes = Buffer.from(data);
    const header = Buffer.alloc(512);
    header.write(name);
    header.write('0000755\0' + '0000000\0'.repeat(2), 100);
    header.write(bytes.length.toString(8).padStart(11, '0'), 124);
    header.write('00000000000\0        0', 136);
    header.write('ustar\x0000', 257);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

// A sectionless ELF64 executable with a single RX load segment. Never run.
function elf(machine = 62, code = 0xc3) {
  const bytes = Buffer.alloc(121);
  bytes.write('7f454c46020101', 'hex');
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(machine, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(0x400078n, 24);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  bytes.writeUInt32LE(1, 64);
  bytes.writeUInt32LE(5, 68);
  bytes.writeBigUInt64LE(0x400000n, 80);
  bytes.writeBigUInt64LE(121n, 96);
  bytes.writeBigUInt64LE(121n, 104);
  bytes.writeBigUInt64LE(4096n, 112);
  bytes[120] = code;
  return bytes;
}

function imageArchive(name, options = {}) {
  const refs = { node: 'node:24.18.0', postgres: 'postgres:16-alpine', nginx: 'nginx:1.28.0' };
  const env = { node: 'NODE_VERSION=24.18.0', postgres: 'PG_MAJOR=16', nginx: 'NGINX_VERSION=1.28.0' };
  const files = [['oci-layout', '{"imageLayoutVersion":"1.0.0"}']];
  function blob(type, bytes) {
    const hash = sha256(bytes);
    files.push([`blobs/sha256/${hash}`, bytes]);
    return { mediaType: `application/vnd.oci.image.${type}`, digest: `sha256:${hash}`, size: Buffer.byteLength(bytes) };
  }
  const layer = options.layer ?? tar([['etc/profile', name]]);
  const contents = blob('layer.v1.tar+gzip', gzipSync(layer));
  const config = blob('config.v1+json', JSON.stringify({
    architecture: 'amd64', os: 'linux', config: { Env: [env[name]] },
    rootfs: { type: 'layers', diff_ids: [`sha256:${sha256(layer)}`] }, ...options.config,
  }));
  const descriptor = blob('manifest.v1+json', JSON.stringify({
    schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config, layers: [contents], ...options.manifest,
  }));
  descriptor.platform = options.platform ?? { os: 'linux', architecture: 'amd64' };
  descriptor.annotations = { 'org.opencontainers.image.ref.name': options.ref ?? refs[name] };
  files.push(['index.json', JSON.stringify({ schemaVersion: 2, manifests: [descriptor] })]);
  if (options.omitLayer) files.splice(1, 1);
  if (options.corruptConfig) files[2][1] += ' ';
  return { bytes: tar(files), pin: descriptor.digest.slice(7) };
}

function fixture(t, options = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'refref-admission-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, 'checkout');
  const directory = join(tmp, 'admission');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const host = { directory, publicKey, nodePath: join(tmp, 'node'), node: '24.18.0', undici: '7.25.0', platform: 'linux-x64-glibc' };
  writeFileSync(host.nodePath, 'trusted node');
  const inputs = {}, artifacts = {}, reviews = {};
  function put(dir, name, bytes) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    (dir === root ? inputs : artifacts)[name] = sha256(bytes);
  }
  const input = (name, bytes) => put(root, name, bytes);
  const artifact = (name, bytes) => put(directory, name, bytes);
  input('infra/supply-policy.json', readFileSync(new URL('../infra/supply-policy.json', import.meta.url)));
  input('.node-version', '24.18.0\n');
  input('package.json', JSON.stringify({ name: 'refref', packageManager, devDependencies: { esbuild: '0.28.2' } }));
  input('apps/core/package.json', JSON.stringify({ name: '@refref/core', dependencies: { resend: '1.0.0', local: 'workspace:*' } }));
  input('packages/local/package.json', '{"name":"local"}');
  input('packages/local/src/index.ts', 'export const value = 1;');
  input('pnpm-workspace.yaml', `packages:
  - "apps/*"
  - "!apps/www"
  - "packages/*"
catalog:
  "@typescript/native": npm:typescript@^7.0.2
  typescript: npm:@typescript/typescript6@^6.0.2
publicHoistPattern:
  - "*better-auth*"
  - "*@better-auth*"
injectWorkspacePackages: true
syncInjectedDepsAfterScripts:
  - build
  - build:release
`);
  const binary = options.binary ?? elf();
  for (const id of ['esbuild@0.28.2', coordinate, 'resend@1.0.0']) {
    const pkg = { name: id.slice(0, id.lastIndexOf('@')), version: id.slice(id.lastIndexOf('@') + 1) };
    if (pkg.name === 'esbuild') pkg.optionalDependencies = { '@esbuild/linux-x64': options.loaderVersion ?? '0.28.2' };
    const native = id === coordinate ? { store: 'store/esbuild', member: 'package/bin/esbuild' } : null;
    if (native) Object.assign(pkg, { os: ['linux'], cpu: ['x64'] }, options.pkg);
    const files = [['package/package.json', JSON.stringify(pkg)]];
    if (native) files.push([native.member, binary], ...(options.extraFiles ?? []));
    const archive = native && options.archive ? options.archive : gzipSync(tar(files));
    const hash = createHash('sha512').update(archive).digest();
    artifact(`archives/${hash.toString('hex')}.tgz`, archive);
    reviews[id] = { integrity: `sha512-${hash.toString('base64')}`, lifecycle: 'disabled', native };
  }
  const lock = `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
  injectWorkspacePackages: true
importers:
  .:
    devDependencies:
      esbuild:
        specifier: 0.28.2
        version: 0.28.2
  apps/core:
    dependencies:
      resend:
        specifier: 1.0.0
        version: 1.0.0(local@file:packages/local)
      local:
        specifier: workspace:*
        version: file:packages/local
  packages/local: {}
packages:
  esbuild@0.28.2:
    resolution: {integrity: ${reviews['esbuild@0.28.2'].integrity}}
  '${coordinate}':
    resolution: {integrity: ${reviews[coordinate].integrity}}
    os: [linux]
    cpu: [x64]
  resend@1.0.0:
    resolution: {integrity: ${reviews['resend@1.0.0'].integrity}}
  local@file:packages/local:
    resolution: {directory: packages/local, type: directory}
snapshots:
  esbuild@0.28.2:
    optionalDependencies:
      '@esbuild/linux-x64': 0.28.2
  '${coordinate}':
    optional: true
  resend@1.0.0(local@file:packages/local):
    dependencies:
      local: file:packages/local
  local@file:packages/local: {}
`;
  input('pnpm-lock.yaml', lock);
  artifact('tools/node', 'trusted node');
  artifact('tools/pnpm', 'reviewed pnpm');
  artifact('store/esbuild', binary);
  const images = {};
  for (const name of ['node', 'postgres', 'nginx']) {
    const { bytes, pin } = imageArchive(name);
    artifact(`images/${name}.oci.tar`, bytes);
    images[name] = pin;
  }
  host.imagePins = { ...images };
  const versions = Object.fromEntries([...Object.keys(reviews), packageManager, 'undici@7.25.0'].map(id => [id, {}]));
  versions[coordinate][finding] = 'moderate';
  function source(name, data = versions) {
    artifact(`sources/${name}.json`, JSON.stringify({ source: name, generatedAt: new Date(now).toISOString(), versions: data }));
  }
  source('osv');
  source('npm-bulk');
  const report = {
    schema: 2, images, issuedAt: new Date(now).toISOString(), expiresAt,
    platform: host.platform, node: host.node, pnpm: packageManager.slice('pnpm@'.length), undici: host.undici,
    inputs, artifacts, reviews, overrides: {},
    exceptions: { [`${coordinate}#${finding}`]: { decision: 'unreachable', owner: 'test-team', test: 'synthetic isolation case', expiresAt } },
  };
  function signed() {
    const bytes = Buffer.from(JSON.stringify(report));
    return { bytes, signature: sign(null, bytes, privateKey) };
  }
  const check = (envelope = signed(), time = now) => checkAdmission(root, envelope, time, host);
  return { root, directory, report, host, signed, check, source, versions, input, artifact, lock };
}

test('audit --prod: include optional children of injected workspaces, exclude dev-only findings, never weaken admission', t => {
  const { root, host, report, versions, signed, source, input, lock } = fixture(t);
  const output = [];
  function audit(scope) {
    return checkAdmission(root, signed(), now, host, { scope, write: summary => output.push(summary) });
  }
  assert.deepEqual(audit('prod'), []);
  assert.deepEqual(output.pop(), {
    scope: 'prod', reportSha256: sha256(signed().bytes), expiresAt, checkedVersions: 5, selectedVersions: 1, exceptions: [],
  });
  assert.deepEqual(audit('all'), []);
  const all = output.pop();
  assert.equal(all.selectedVersions, 5);
  assert.deepEqual(all.exceptions, [{ id: coordinate, advisory: finding, expiresAt }]);
  assert.ok(!JSON.stringify(all).includes(report.exceptions[`${coordinate}#${finding}`].owner));
  input('pnpm-lock.yaml', lock.replace('  local@file:packages/local: {}',
    '  local@file:packages/local:\n    optionalDependencies:\n      esbuild: 0.28.2'));
  assert.deepEqual(audit('prod'), []);
  const shared = output.pop();
  assert.equal(shared.selectedVersions, 3);
  assert.deepEqual(shared.exceptions, all.exceptions);
  input('pnpm-lock.yaml', lock);
  versions[coordinate][finding] = 'high';
  source('osv');
  assert.deepEqual(audit('prod'), ['unresolved advisory']);
  assert.deepEqual(output, []);
});
test('P08 and P09: reviewed consumer inputs and time evidence are separate from registry archives', t => {
  const { directory, artifact, check, signed } = fixture(t);
  const manifest = JSON.stringify({ revision: 'd'.repeat(40) });
  for (const profile of ['operator', 'offer']) artifact(`consumers/p08-${profile}.json`, manifest);
  artifact('transfer/recovery.json', '{"purpose":"recovery-copy"}');
  assert.deepEqual(check(), []);
  artifact('transfer/time-basis.json', '{"observation":"synthetic"}');
  assert.deepEqual(check(), []);
  artifact('transfer/rehearsal.json', '{"purpose":"rehearsal"}');
  assert.deepEqual(check(), ['incomplete signed rehearsal']);
  for (const name of ['identities', 'history', 'finance']) artifact(`transfer/${name}.json`, '{}');
  assert.deepEqual(check(), []);
  artifact('consumers/p08-hono.json', manifest);
  assert.deepEqual(check(), ['incomplete signed consumer']);
  for (const path of ['h/tsconfig.json', 'h/node_modules/tsx/package.json', 'm/src/config/partnerProgram.ts',
    'h/packages/runtime/src/referrals/refref-client.ts', 'h/packages/runtime/src/referrals/pricing.ts',
    'h/packages/runtime/src/billing/repository.ts', 'h/packages/runtime/src/payment-events/repository.ts',
    'h/packages/runtime/src/payment-events/service.ts', 'h/packages/runtime/src/openbao/client.ts',
    'h/packages/runtime/src/db/pool.ts']) artifact(`consumers/${path}`, 'independently reviewed');
  const approved = signed();
  assert.deepEqual(check(approved), []);
  for (const path of ['consumers/p08-hono.json', 'consumers/h/packages/runtime/src/referrals/pricing.ts',
    'consumers/m/src/config/partnerProgram.ts', 'transfer/time-basis.json', 'transfer/rehearsal.json', 'transfer/recovery.json',
    'transfer/identities.json', 'transfer/history.json', 'transfer/finance.json']) {
    const file = join(directory, path);
    const original = readFileSync(file);
    rmSync(file);
    assert.deepEqual(check(approved), [path]);
    writeFileSync(file, 'changed');
    assert.deepEqual(check(approved), [path]);
    writeFileSync(file, original);
  }
  artifact('consumers/h/.env.local', 'private');
  assert.deepEqual(check(), ['consumer credentials']);
});

test('orphan consumer trees, arbitrary transfer mounts and manifests in npm archives are not admitted', t => {
  for (const path of ['consumers/h/tsconfig.json', 'transfer/evidence.json', 'archives/p08-offer.json']) {
    const { artifact, check } = fixture(t);
    artifact(path, '{}');
    assert.notDeepEqual(check(), []);
  }
});
test('a peer auto-installed by pnpm must match the declared range; explicit dev peers take precedence', t => {
  const { check, input, lock } = fixture(t);
  const local = { name: 'local', peerDependencies: { esbuild: '^0.28.0', extra: '^1.0.0' },
    peerDependenciesMeta: { extra: { optional: true } } };
  input('packages/local/package.json', JSON.stringify(local));
  assert.notDeepEqual(check(), []);
  const withPeer = lock.replace('packages/local: {}', `packages/local:
    dependencies:
      esbuild:
        specifier: ^0.28.0
        version: 0.28.2`);
  input('pnpm-lock.yaml', withPeer);
  assert.deepEqual(check(), []);
  input('pnpm-lock.yaml', withPeer.replace('specifier: ^0.28.0', 'specifier: ^0.27.0'));
  assert.notDeepEqual(check(), []);
  input('packages/local/package.json', JSON.stringify({ ...local, peerDependencies: { esbuild: '^0.27.0' } }));
  assert.deepEqual(check(), ['resolved dependency range']);
  input('packages/local/package.json', JSON.stringify({ ...local, devDependencies: { esbuild: '0.28.2' } }));
  input('pnpm-lock.yaml', withPeer.replace('packages/local:\n    dependencies:', 'packages/local:\n    devDependencies:')
    .replace('specifier: ^0.28.0', 'specifier: 0.28.2'));
  assert.deepEqual(check(), []);
});

test('matching importer text is insufficient for exact, partial, caret, tilde and catalog ranges', t => {
  const { root, lock, input, check } = fixture(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
  for (const [spec, allowed] of [['^0.27.0', false], ['^0.28.3', false], ['^0.28', true], ['^0', true],
    ['~0.27', false], ['~0.28.1', true], ['0.27', false], ['0.28.1', false], ['0.28.2-rc.1', false]]) {
    pkg.devDependencies.esbuild = spec;
    input('package.json', JSON.stringify(pkg));
    input('pnpm-lock.yaml', lock.replace('specifier: 0.28.2', `specifier: ${spec}`));
    assert.deepEqual(check(), allowed ? [] : ['resolved dependency range'], spec);
  }
  input('pnpm-lock.yaml', lock + 'catalogs:\n  default:\n    typescript:\n      specifier: npm:@typescript/typescript6@^6.0.2\n      version: 7.0.2\n');
  assert.deepEqual(check(), ['catalog entry']);
});

test('out-of-range selection requires the reviewed exact override for this importer', t => {
  const { root, lock, input, check, report } = fixture(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
  pkg.devDependencies.esbuild = '^0.27.0';
  input('package.json', JSON.stringify(pkg));
  const workspace = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
  for (const [selector, value, allowed] of [['unrelated>esbuild', '0.28.2', false], ['esbuild', '0.28.1', false],
    ['refref>esbuild', '0.28.2', true], ['esbuild', '0.28.2', true]]) {
    const override = `overrides:\n  ${selector}: ${value}\n`;
    input('pnpm-workspace.yaml', workspace + override);
    input('pnpm-lock.yaml', lock.replace('specifier: 0.28.2', 'specifier: ^0.27.0') + override);
    report.overrides = { [selector]: { reason: 'security update', test: 'binary selection', removeWhen: 'parent updated' } };
    assert.deepEqual(check(), allowed ? [] : ['resolved dependency range'], selector);
  }
});

test('a signed check must expire no later than its oldest source and every exception', t => {
  const { check, report, versions, artifact } = fixture(t);
  const exception = Object.values(report.exceptions)[0];
  exception.expiresAt = new Date(Date.parse(expiresAt) - 1).toISOString();
  assert.notDeepEqual(check(), []);
  exception.expiresAt = expiresAt;
  artifact('sources/osv.json', JSON.stringify({ source: 'osv', generatedAt: new Date(now - 1).toISOString(), versions }));
  assert.notDeepEqual(check(), []);
  report.expiresAt = new Date(Date.parse(expiresAt) - 1).toISOString();
  assert.deepEqual(check(), []);
});
test('siteAdmission: only reviewed public files enter a separate optional static export', t => {
  const { artifact, check, signed, directory } = fixture(t);
  const origin = 'https://site.test';
  const profile = sourceAppOrigin => artifact('site/profile.json', JSON.stringify({ origin, sourceAppOrigin }));
  profile(null);
  assert.deepEqual(check(), ['incomplete site export']);
  for (const path of ['index.html', 'docs/platform/index.html', 'api/search', 'site.css', 'LICENSE'])
    artifact(`site/out/${path}`, 'public');
  assert.deepEqual(check(), []);
  profile(origin);
  assert.deepEqual(check(), ['site collision']);
  profile('https://app.test');
  const reviewed = signed();
  assert.deepEqual(check(reviewed), []);
  writeFileSync(join(directory, 'site/out/index.html'), 'changed');
  assert.deepEqual(check(reviewed), ['site/out/index.html']);
  artifact('site/out/index.html', 'public');
  artifact('site/out/src/app.ts', 'not public');
  assert.deepEqual(check(), ['unexpected site file']);
});
test('a site export must not enter the product even with a digest in the inventory', t => {
  const { input, check } = fixture(t);
  input('apps/www/content/page.mdx', 'site only');
  assert.deepEqual(check(), ['site requires a separate export and admission']);
});
test('an expired installation can be stopped, never started, audited or changed under that approval', t => {
  const { root, host, report, signed, check } = fixture(t);
  const approved = signed();
  const expired = Date.parse(expiresAt) + 3600000;
  const down = (envelope, time = expired) => checkAdmission(root, envelope, time, host, undefined, 'down');
  assert.deepEqual(down(approved), []);
  assert.deepEqual(check(approved, expired), ['report validity']);
  assert.deepEqual(down(approved, now - 1), ['report validity']);
  assert.deepEqual(down({ ...approved, signature: Buffer.alloc(64) }), ['signature']);
  const audit = { scope: 'all', write: () => assert.fail('Expired report published') };
  assert.deepEqual(checkAdmission(root, approved, expired, host, audit, 'down'), ['report validity']);
  report.expiresAt = report.issuedAt;
  assert.deepEqual(down(signed()), ['report validity']);
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'replaced');
  assert.ok(down(approved).includes('pnpm-lock.yaml'));
});
test('rejectsReusedAdmission: exact raw signature, UTC validity and every file of the reviewed tree', t => {
  const { check, root, signed, lock, input, report } = fixture(t);
  const approved = signed();
  assert.deepEqual(check(approved), []);
  assert.ok(check({ ...approved, bytes: Buffer.concat([approved.bytes, Buffer.from('\n')]) }).includes('signature'));
  assert.ok(check({ ...approved, signature: Buffer.alloc(64) }).includes('signature'));
  assert.ok(check(approved, Date.parse(expiresAt)).length);
  assert.ok(check(approved, now - 1).length);
  writeFileSync(join(root, 'pnpm-lock.yaml'), lock + '\n');
  assert.ok(check(approved).includes('pnpm-lock.yaml'));
  input('pnpm-lock.yaml', lock);
  input('packages/local/src/index.ts', 'export const value = 2;');
  assert.ok(check(approved).includes('packages/local/src/index.ts'));
  delete report.inputs['apps/core/package.json'];
  assert.ok(check().includes('apps/core/package.json'));
});

test('both independently normalized sources must cover every coordinate, including tools and optional binaries', t => {
  const { check, versions, source, directory, report } = fixture(t);
  for (const id of Object.keys(versions)) {
    const incomplete = { ...versions };
    delete incomplete[id];
    source('osv', incomplete);
    assert.ok(check().length, id);
  }
  source('osv');
  assert.deepEqual(check(), []);
  rmSync(join(directory, 'sources/osv.json'));
  delete report.artifacts['sources/osv.json'];
  assert.ok(check().length);
});

test('a single high, unknown severity, unowned, missing or expired exception blocks even when signed', t => {
  const { check, report, versions, source } = fixture(t);
  for (const severity of ['critical', 'high', 'unknown']) {
    versions[coordinate][finding] = severity;
    source('npm-bulk');
    assert.ok(check().length, severity);
  }
  versions[coordinate][finding] = 'moderate';
  source('npm-bulk');
  const exception = Object.values(report.exceptions)[0];
  for (const [field, invalid] of Object.entries({ test: '', owner: ' ', expiresAt: report.issuedAt, decision: 'accepted' })) {
    const original = exception[field];
    exception[field] = invalid;
    assert.ok(check().length, field);
    exception[field] = original;
  }
  report.exceptions = {};
  assert.ok(check().length);
});

test('unsupported toolchains, native fallback, mutable stores and absent images stop admission', t => {
  const { check, host, report, directory, artifact, input, lock } = fixture(t);
  for (const [key, bad] of Object.entries({ platform: 'linux-arm64-glibc', node: '22.23.2', undici: '8.0.0' })) {
    const original = host[key];
    host[key] = bad;
    assert.ok(check().length, key);
    host[key] = original;
  }
  report.pnpm = '11.20.0';
  assert.deepEqual(check(), ['unsupported toolchain']);
  report.pnpm = packageManager.slice('pnpm@'.length);
  const native = report.reviews[coordinate].native;
  report.reviews[coordinate].native = null;
  assert.ok(check().length);
  report.reviews[coordinate].native = native;
  input('pnpm-lock.yaml', lock.replace('[x64]', '[arm64]'));
  assert.ok(check().length);
  input('pnpm-lock.yaml', lock);
  assert.deepEqual(check(), []);
  for (const file of ['store/esbuild', 'tools/node', 'tools/pnpm', 'images/postgres.oci.tar']) {
    const path = join(directory, file);
    const original = readFileSync(path);
    writeFileSync(path, 'changed');
    assert.ok(check().length, file);
    artifact(file, original);
  }
  rmSync(join(directory, 'images/postgres.oci.tar'));
  delete report.artifacts['images/postgres.oci.tar'];
  assert.ok(check().length);
});

test('even a reviewed store path must contain the selected native architecture', t => {
  // A different member with the right architecture cannot satisfy the selected path.
  const { artifact, check } = fixture(t, { extraFiles: [['package/bin/other', elf(62, 0x90)]] });
  artifact('store/empty-file', '');
  assert.deepEqual(check(), []);
  artifact('store/esbuild', elf(62, 0x90));
  assert.deepEqual(check(), ['native archive']);
  for (const binary of [elf(183), elf().subarray(0, 20), elf().subarray(0, 120)]) {
    assert.deepEqual(fixture(t, { binary }).check(), ['native architecture']);
  }
});

test('signed native bytes belong to the selected archive, platform, loader and version', t => {
  for (const options of [{ pkg: { name: 'other' } }, { pkg: { version: '0.27.0' } }, { pkg: { cpu: ['arm64'] } },
    { pkg: { libc: ['musl'] } }, { loaderVersion: '0.28.1' }, { archive: gzipSync(tar([])) },
    { archive: gzipSync(tar([['package/bin/esbuild', elf()]])).subarray(0, -3) },
    { extraFiles: [['package/bin/esbuild', elf()]] }, { extraFiles: [['package/../bin/esbuild', elf()]] }]) {
    assert.deepEqual(fixture(t, options).check(), ['native archive']);
  }
});

test('the selected OCI digest must bind one complete image of the right role and platform', t => {
  const { check, artifact, host, report } = fixture(t);
  const path = 'images/node.oci.tar';
  const original = imageArchive('node');
  for (const bytes of [Buffer.alloc(0), Buffer.from('node'), tar([]), original.bytes.subarray(0, -512),
    imageArchive('nginx').bytes]) {
    artifact(path, bytes);
    assert.ok(check().length);
  }
  artifact(path, original.bytes);
  host.imagePins.node = '0'.repeat(64);
  assert.ok(check().length);
  host.imagePins.node = original.pin;
  report.images.node = '0'.repeat(64);
  delete host.imagePins.node;
  assert.ok(check().length);
  report.images.node = original.pin;
  assert.deepEqual(check(), []);
  for (const options of [{ platform: { os: 'linux', architecture: 'arm64' } }, { config: { architecture: 'arm64' } },
    { config: { os: 'windows' } }, { ref: 'postgres:16-alpine' }, { config: { config: { Env: ['NODE_VERSION=22.0.0'] } } },
    { manifest: { layers: [] } }, { corruptConfig: true }, { omitLayer: true }, { layer: tar([]) },
    { config: { rootfs: { type: 'layers', diff_ids: [`sha256:${'0'.repeat(64)}`] } } }]) {
    const { bytes, pin } = imageArchive('node', options);
    artifact(path, bytes);
    report.images.node = host.imagePins.node = pin;
    assert.deepEqual(check(), ['OCI image']);
  }
});

test('rejects alternate dependency sources in peer metadata and catalog aliases', t => {
  const { input, check, lock } = fixture(t);
  input('pnpm-lock.yaml', lock.replace('    cpu: [x64]', '    cpu: [x64]\n    peerDependencies:\n      other: git+ssh://example.invalid/x'));
  assert.ok(check().length);
  input('pnpm-lock.yaml', lock.replace('      esbuild:\n        specifier: 0.28.2\n        version: 0.28.2',
    "      typescript:\n        specifier: 'catalog:'\n        version: esbuild@0.28.2"));
  input('package.json', JSON.stringify({ name: 'refref', packageManager, devDependencies: { typescript: 'catalog:' } }));
  assert.ok(check().length);
});

test('trust rules cannot be replaced by a candidate policy, alternate tool, or stale source', t => {
  const { input, artifact, check, versions, root, directory, report } = fixture(t);
  const policyFile = 'infra/supply-policy.json';
  const original = readFileSync(join(root, policyFile));
  input(policyFile, '{}');
  assert.ok(check().length);
  input(policyFile, original);
  artifact('tools/corepack', 'shim');
  assert.ok(check().length);
  delete report.artifacts['tools/corepack'];
  rmSync(join(directory, 'tools/corepack'));
  assert.deepEqual(check(), []);
  artifact('sources/osv.json', JSON.stringify({ source: 'osv', generatedAt: '2026-12-24T00:00:00.000Z', versions }));
  assert.ok(check().length);
});

test('signed unsupported Node and unsigned override rationale cannot grant admission', t => {
  const { host, report, input, check, root, lock } = fixture(t);
  host.node = report.node = '22.23.2';
  input('.node-version', '22.23.2');
  assert.ok(check().length);
  host.node = report.node = '24.18.0';
  input('.node-version', '24.18.0');
  const override = 'overrides:\n  esbuild: 0.28.2\n';
  input('pnpm-workspace.yaml', readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8') + override);
  input('pnpm-lock.yaml', lock + override);
  assert.ok(check().length);
  report.overrides.esbuild = { reason: 'exercise override', test: 'binary selection', removeWhen: 'parent updated' };
  assert.deepEqual(check(), []);
});

test('unverified archive bytes, lifecycle and coverage cannot be replaced by a signed digest alone', t => {
  const { check, report, artifact } = fixture(t);
  const id = 'resend@1.0.0';
  const review = report.reviews[id];
  delete report.reviews[id];
  assert.ok(check().length);
  report.reviews[id] = { ...review, lifecycle: 'allow' };
  assert.ok(check().length);
  report.reviews[id] = review;
  const hash = Buffer.from(review.integrity.slice(7), 'base64').toString('hex');
  artifact(`archives/${hash}.tgz`, 'other bytes');
  assert.ok(check().length);
});

test('unrecognized graph formats, stale peers, unsupported origins and workspace escapes are closed', t => {
  const { check, input, lock, report } = fixture(t);
  for (const changed of [
    lock.replace('9.0', '10.0'), lock + 'unknown: {}\n', lock.replace('packages:', 'packages: &packages'),
    lock.replace('specifier: 0.28.2', 'specifier: git+ssh://example.invalid/x'),
    lock.replace('resolution: {integrity:', 'resolution: {tarball: https://example.invalid, integrity:'),
    lock.replace('directory: packages/local', 'directory: ../other'),
    lock.replace('version: 1.0.0(local@file:packages/local)', 'version: 1.0.0(other@1.0.0)'),
    lock.replace('  apps/core:', '  apps/other:'), lock.replace('cpu: [x64]', 'cpu: [x64]\n    cpu: [arm64]'),
    lock.replace('injectWorkspacePackages: true', 'injectWorkspacePackages: false'),
  ]) {
    input('pnpm-lock.yaml', changed);
    assert.ok(check().length);
  }
  input('pnpm-lock.yaml', lock);
  report.bypass = true;
  assert.ok(check().length);
  delete report.bypass;
  assert.deepEqual(check(), []);
});

test('no hooks, disguised remote dependencies, alternate configs, extra patches or linked inputs', t => {
  const { check, input, root, report } = fixture(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
  for (const change of [{ scripts: { postinstall: 'run' } }, { dependencies: { x: 'owner/repo' } }, { optionalDependencies: { x: 'https://example.invalid/x' } }, { pnpm: { overrides: {} } }]) {
    input('package.json', JSON.stringify({ ...pkg, ...change }));
    assert.ok(check().length);
  }
  input('package.json', JSON.stringify(pkg));
  for (const path of ['.npmrc', '.pnpmfile.cjs', 'packages/local/.env', 'patches/x.patch', 'node_modules/x/package.json']) {
    input(path, 'unexpected');
    assert.ok(check().length, path);
    rmSync(join(root, path));
    delete report.inputs[path];
  }
  rmSync(join(root, 'node_modules'), { recursive: true });
  rmSync(join(root, 'patches'), { recursive: true });
  assert.deepEqual(check(), []);
  symlinkSync('package.json', join(root, 'linked'));
  assert.ok(check().length);
});

test('the CLI ignores PR keys, reports and location overrides; a chained install never starts', t => {
  const { root, directory, host, signed } = fixture(t);
  const { bytes, signature } = signed();
  writeFileSync(join(directory, 'report.json'), bytes);
  writeFileSync(join(directory, 'report.sig'), signature);
  const key = join(root, 'admission.pub');
  writeFileSync(key, host.publicKey.export({ type: 'spki', format: 'pem' }));
  const cli = fileURLToPath(new URL('./supply.mjs', import.meta.url));
  const result = spawnSync('/bin/sh', ['-c', '"$1" "$2" && : > install-started', 'gate', process.execPath, cli], {
    cwd: root, encoding: 'utf8', env: { ADMISSION_DIR: directory, ADMISSION_KEY: key },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Admission denied/);
  assert.equal(existsSync(join(root, 'install-started')), false);
});
