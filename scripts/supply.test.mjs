import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkAdmission } from './supply.mjs';

const now = Date.parse('2026-12-26T00:00:00.000Z');
const expiresAt = '2026-12-27T00:00:00.000Z';
const coordinate = '@esbuild/linux-x64@0.28.2';
const finding = 'GHSA-1234-5678-abcd';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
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
  input('package.json', JSON.stringify({ name: 'refref', packageManager: 'pnpm@11.20.0', devDependencies: { esbuild: '0.28.2' } }));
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
  for (const id of ['esbuild@0.28.2', coordinate, 'resend@1.0.0']) {
    const hash = createHash('sha512').update(id).digest();
    artifact(`archives/${hash.toString('hex')}.tgz`, id);
    reviews[id] = { integrity: `sha512-${hash.toString('base64')}`, lifecycle: 'disabled', native: id === coordinate ? 'store/esbuild' : null };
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
  // Synthetic ELF64 little-endian e_machine=EM_X86_64; never executed.
  artifact('store/esbuild', Buffer.from('7f454c4602010100000000000000000002003e00', 'hex'));
  for (const image of ['node', 'postgres', 'nginx']) artifact(`images/${image}.oci.tar`, image);
  const versions = Object.fromEntries([...Object.keys(reviews), 'pnpm@11.20.0', 'undici@7.25.0'].map(id => [id, {}]));
  versions[coordinate][finding] = 'moderate';
  function source(name, data = versions) {
    artifact(`sources/${name}.json`, JSON.stringify({ source: name, generatedAt: new Date(now).toISOString(), versions: data }));
  }
  source('osv');
  source('npm-bulk');
  const report = {
    schema: 1, issuedAt: new Date(now).toISOString(), expiresAt,
    platform: host.platform, node: host.node, pnpm: '11.20.0', undici: host.undici,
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

test('P08 and P09: reviewed consumer inputs and time evidence are separate from registry archives', t => {
  const { directory, artifact, check, signed } = fixture(t);
  const manifest = JSON.stringify({ revision: 'd'.repeat(40) });
  for (const profile of ['operator', 'offer']) artifact(`consumers/p08-${profile}.json`, manifest);
  artifact('transfer/time-basis.json', '{"observation":"synthetic"}');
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
    'consumers/m/src/config/partnerProgram.ts', 'transfer/time-basis.json']) {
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
  input('packages/local/package.json', JSON.stringify({ ...local, devDependencies: { esbuild: '0.28.2' } }));
  input('pnpm-lock.yaml', withPeer.replace('packages/local:\n    dependencies:', 'packages/local:\n    devDependencies:')
    .replace('specifier: ^0.28.0', 'specifier: 0.28.2'));
  assert.deepEqual(check(), []);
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
test('a site export must not enter the product even with a digest in the inventory', t => {
  const { input, check } = fixture(t);
  input('apps/www/content/page.mdx', 'site only');
  assert.deepEqual(check(), ['site requires a separate export and admission']);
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
  report.pnpm = '11.20.1';
  assert.ok(check().length);
  report.pnpm = '11.20.0';
  report.reviews[coordinate].native = null;
  assert.ok(check().length);
  report.reviews[coordinate].native = 'store/esbuild';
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
  const { artifact, check } = fixture(t);
  artifact('store/empty-file', '');
  assert.deepEqual(check(), []);
  artifact('store/esbuild', Buffer.from('7f454c460201010000000000000000000200b700', 'hex'));
  assert.ok(check().length);
});

test('rejects alternate dependency sources in peer metadata and catalog aliases', t => {
  const { input, check, lock } = fixture(t);
  input('pnpm-lock.yaml', lock.replace('    cpu: [x64]', '    cpu: [x64]\n    peerDependencies:\n      other: git+ssh://example.invalid/x'));
  assert.ok(check().length);
  input('pnpm-lock.yaml', lock.replace('      esbuild:\n        specifier: 0.28.2\n        version: 0.28.2',
    "      typescript:\n        specifier: 'catalog:'\n        version: esbuild@0.28.2"));
  input('package.json', JSON.stringify({ name: 'refref', packageManager: 'pnpm@11.20.0', devDependencies: { typescript: 'catalog:' } }));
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
  const hash = createHash('sha512').update(id).digest('hex');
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
