import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// The controller runs its own immutable copy of this module AND policy, never
// the candidate's copy. No package manager, YAML package or project imports.
const policyBytes = readFileSync(new URL('../infra/supply-policy.json', import.meta.url));
const policy = JSON.parse(policyBytes);
const maxAge = policy.maxAgeHours * 3600000;
const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const npmName = /^(?:@[\w.-]+\/)?[\w.-]+$/;
const dependencyGroups = ['dependencies', 'devDependencies', 'optionalDependencies'];
const keyPath = '/etc/refref/admission.pub';
const admission = '/admission';

function requireThat(ok, reason) {
  if (!ok) throw new Error(reason);
}

function fields(record, allowed, reason, exact = true) {
  requireThat(record && typeof record === 'object' && !Array.isArray(record), reason);
  const keys = Object.keys(record);
  requireThat(exact ? allowed.length === keys.length && allowed.every(k => Object.hasOwn(record, k))
    : keys.every(k => allowed.includes(k)), reason);
}

function timestamp(value) {
  const ms = Date.parse(value);
  requireThat(Number.isFinite(ms) && new Date(ms).toISOString() === value, 'UTC timestamp');
  return ms;
}

function document(bytes) {
  const data = JSON.parse(bytes);
  // One representation, including no duplicate keys or lossy UTF-8 conversion.
  requireThat(Buffer.from(JSON.stringify(data)).equals(bytes), 'report encoding');
  return data;
}

// Hash large images and the pnpm store without loading them into memory.
const buffer = Buffer.allocUnsafe(128 * 1024);
function digest(path, archiveHash) {
  const hash = createHash('sha256');
  const archive = archiveHash && createHash('sha512');
  const fd = openSync(path, 'r');
  try {
    let n;
    while ((n = readSync(fd, buffer)) > 0) {
      const chunk = buffer.subarray(0, n);
      hash.update(chunk);
      archive?.update(chunk);
    }
    if (archive) requireThat(archive.digest('hex') === archiveHash, 'archive digest');
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

// Both roots are immutable, clean exports. Don't follow links or read devices.
function compareTree(root, expected, bundle = false) {
  requireThat(lstatSync(root).isDirectory(), 'not a directory');
  const missing = new Set(Object.keys(expected));
  function walk(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const name = entry.name;
      const path = join(dir, name);
      if (!bundle) requireThat(path !== 'apps/www', 'site requires a separate export and admission');
      requireThat(!/[\x00-\x1f\\\ufffd]/.test(name), 'invalid path');
      if (bundle) {
        if (path === 'report.json' || path === 'report.sig') continue;
        requireThat(/^(archives|images|sources|store|tools|consumers|transfer)(\/|$)/.test(path), 'unknown artifact');
      } else {
        requireThat(!/^(?:\.git|\.superpowers|node_modules|\.npmrc|\.pnpmfile.*|pnpmfile.*|\.pnpm-store|\.gitmodules|patches|.*\.patch|.*\.diff|\.yarnrc.*|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/i.test(name), 'unsupported checkout input');
        requireThat(!name.startsWith('.env') || name === '.env.example', 'environment file');
        requireThat(!/^pnpm-(?:lock|workspace)\.ya?ml$/i.test(name) || !dir, 'nested pnpm input');
      }
      if (entry.isDirectory()) walk(path);
      else {
        requireThat(entry.isFile() && missing.delete(path), path);
        const full = join(root, path);
        requireThat(!bundle || /^(?:store|consumers\/[hm])\//.test(path) || lstatSync(full).size > 0, 'empty artifact');
        const archive = bundle && /^archives\/([0-9a-f]{128})\.tgz$/.exec(path);
        requireThat(digest(full, archive?.[1]) === expected[path], path);
      }
    }
  }
  walk('');
  if (missing.size) throw new Error(missing.values().next().value);
}

// Deliberately only pnpm's ordinary, two-space block output. No general YAML
// evaluation, aliases, directives, multiline values or alternate key forms.
function pnpmFile(root, name) {
  const lines = readFileSync(join(root, name), 'utf8').split('\n').filter(Boolean);
  let i = 0;
  function scalar(text) {
    requireThat(!/[\t\r\\\x00\ufffd]/.test(text), name);
    if (/^('[^']*'|"[^"]*")$/.test(text)) return text.slice(1, -1);
    requireThat(!/^[\s'"!&*#%|>?]|\s#|\s$/.test(text), name);
    return text;
  }
  function block(indent) {
    requireThat(indent <= 12 && i < lines.length, name);
    const prefix = ' '.repeat(indent);
    const list = lines[i].startsWith(`${prefix}- `);
    const out = list ? [] : {};
    while (i < lines.length && lines[i].startsWith(prefix)) {
      const line = lines[i++].slice(indent);
      if (list) {
        requireThat(line.startsWith('- '), name);
        out.push(scalar(line.slice(2)));
        continue;
      }
      const match = /^(.+?):(?: (.+))?$/.exec(line);
      requireThat(match, name);
      const key = scalar(match[1]);
      requireThat(/^[\w@./:()+*>-]+$/.test(key) && !(key in out), name);
      out[key] = !match[2] ? block(indent + 2) : match[2] === '{}' ? {} : scalar(match[2]);
    }
    requireThat(Object.keys(out).length, name);
    return out;
  }
  return block(0);
}

function checkWorkspace(root, report, lock) {
  const config = pnpmFile(root, 'pnpm-workspace.yaml');
  fields(config, ['packages', 'catalog', 'publicHoistPattern', 'injectWorkspacePackages', 'syncInjectedDepsAfterScripts', 'allowBuilds', 'overrides'], 'workspace settings', false);
  requireThat(isDeepStrictEqual(config.packages, ['apps/*', '!apps/www', 'packages/*']) &&
    isDeepStrictEqual(config.catalog, policy.catalog) && isDeepStrictEqual(config.publicHoistPattern, policy.publicHoistPattern) &&
    config.injectWorkspacePackages === 'true' && isDeepStrictEqual(config.syncInjectedDepsAfterScripts, ['build', 'build:release']), 'workspace settings');
  for (const allowed of Object.values(config.allowBuilds ?? {})) requireThat(allowed === 'false', 'build hook');
  const overrides = config.overrides ?? {};
  requireThat(isDeepStrictEqual(overrides, lock.overrides ?? {}), 'lock overrides');
  fields(report.overrides, Object.keys(overrides), 'override reviews');
  for (const [selector, value] of Object.entries(overrides)) {
    requireThat(value === '-' || version.test(value), 'override version');
    const review = report.overrides[selector];
    fields(review, ['reason', 'test', 'removeWhen'], 'override');
    requireThat(Object.values(review).every(v => typeof v === 'string' && v.trim()), 'override');
  }
  const manifests = new Map();
  for (const path of Object.keys(report.inputs)) {
    if (!/(^|\/)package\.json$/.test(path)) continue;
    const dir = dirname(path);
    requireThat(dir === '.' || /^(apps|packages)\/[\w-]+$/.test(dir), 'unknown workspace');
    const pkg = JSON.parse(readFileSync(join(root, path)));
    requireThat(typeof pkg.name === 'string' && npmName.test(pkg.name), 'workspace name');
    requireThat(!['pnpm', 'workspaces', 'overrides', 'resolutions', 'devEngines'].some(k => k in pkg), 'alternate configuration');
    requireThat(!Object.keys(pkg.scripts ?? {}).some(k => /^(?:pnpm:devPreinstall|preinstall|install|postinstall|prepare|prepublish|preprepare|postprepare)$/i.test(k)), 'install hook');
    if (dir === '.') requireThat(pkg.packageManager === `pnpm@${policy.pnpm}`, 'package manager');
    else requireThat(!('packageManager' in pkg), 'nested package manager');
    for (const group of [...dependencyGroups, 'peerDependencies']) {
      for (const [name, spec] of Object.entries(pkg[group] ?? {})) {
        requireThat(npmName.test(name) && typeof spec === 'string' &&
          (/^(?:[~^]?[0-9]+(?:\.\d+){0,2}(?:-[\w.-]+)?|\*|workspace:\*)$/.test(spec) ||
            (spec === 'catalog:' && Object.hasOwn(policy.catalog, name))), 'unsupported dependency');
        if (Object.values(policy.coreMailDependencies).includes(name)) {
          requireThat(dir === 'apps/core' && group === (name === policy.coreMailDependencies.smtpTypes ? 'devDependencies' : 'dependencies'), 'mail dependency outside Core');
        }
      }
    }
    manifests.set(dir, pkg);
  }
  requireThat(manifests.has('.') && manifests.has('apps/core'), 'missing workspace');
  fields(lock.importers, [...manifests.keys()], 'importers');
  for (const [dir, pkg] of manifests) {
    const importer = lock.importers[dir];
    fields(importer, dependencyGroups, 'importer', false);
    for (const group of dependencyGroups) {
      const dependencies = { ...pkg[group] };
      if (group === 'dependencies') {
        for (const [name, spec] of Object.entries(pkg.peerDependencies ?? {})) {
          if (pkg.peerDependenciesMeta?.[name]?.optional === true ||
              dependencyGroups.some(section => Object.hasOwn(pkg[section] ?? {}, name))) continue;
          dependencies[name] = spec;
        }
      }
      fields(importer[group] ?? {}, Object.keys(dependencies), 'importer dependencies');
      for (const [name, spec] of Object.entries(dependencies)) {
        const entry = importer[group][name];
        fields(entry, ['specifier', 'version'], 'importer dependency');
        requireThat(entry.specifier === spec, 'specifier');
        if (entry.version.startsWith('link:')) {
          const target = normalize(join(dir, entry.version.slice(5)));
          requireThat(spec === 'workspace:*' && manifests.get(target)?.name === name, 'workspace link');
        } else {
          if (spec === 'catalog:') {
            const alias = policy.catalog[name].slice(4).split('@^')[0];
            requireThat(entry.version.split('(', 1)[0] === `${alias}@${lock.catalogs.default[name].version}`, 'catalog alias');
          }
          const id = spec === 'catalog:' ? entry.version : `${name}@${entry.version}`;
          requireThat((spec === 'workspace:*') === entry.version.startsWith('file:') && Object.hasOwn(lock.snapshots, id), 'importer snapshot');
        }
      }
    }
  }
  return manifests;
}

function checkGraph(root, report) {
  const lock = pnpmFile(root, 'pnpm-lock.yaml');
  fields(lock, ['lockfileVersion', 'settings', 'catalogs', 'overrides', 'importers', 'packages', 'snapshots'], 'lock keys', false);
  requireThat(lock.lockfileVersion === '9.0' && isDeepStrictEqual(lock.settings, {
    autoInstallPeers: 'true', excludeLinksFromLockfile: 'false', injectWorkspacePackages: 'true',
  }), 'lock settings');
  if (lock.catalogs) {
    fields(lock.catalogs, ['default'], 'catalogs');
    fields(lock.catalogs.default, Object.keys(policy.catalog), 'catalog', false);
    for (const [name, entry] of Object.entries(lock.catalogs.default)) {
      fields(entry, ['specifier', 'version'], 'catalog entry');
      requireThat(entry.specifier === policy.catalog[name] && version.test(entry.version), 'catalog entry');
    }
  }
  const manifests = checkWorkspace(root, report, lock);
  const ids = [], binaries = new Set(), authVersions = new Set();
  const archives = new Set();
  for (const [id, pkg] of Object.entries(lock.packages)) {
    fields(pkg, ['resolution', 'engines', 'hasBin', 'deprecated', 'cpu', 'os', 'libc', 'peerDependencies', 'peerDependenciesMeta', 'bundledDependencies'], 'package metadata', false);
    for (const [peer, range] of Object.entries(pkg.peerDependencies ?? {})) {
      requireThat(npmName.test(peer) && typeof range === 'string' && /^[\w\s.*~^<>=|+-]+$/.test(range), 'peer range');
    }
    const name = id.slice(0, id.lastIndexOf('@'));
    const v = id.slice(name.length + 1);
    requireThat(npmName.test(name), 'package name');
    if (v.startsWith('file:')) {
      const dir = v.slice(5);
      requireThat(manifests.get(dir)?.name === name && pkg.resolution === `{directory: ${dir}, type: directory}`, 'local snapshot');
      continue;
    }
    requireThat(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(v), 'npm version');
    if (policy.authGroup.includes(name)) authVersions.add(v);
    if (Object.hasOwn(policy.minimumVersions, name)) {
      const minimum = policy.minimumVersions[name][v.split('.')[0]];
      requireThat(minimum && version.test(v), 'unsupported major or prerelease');
      const floor = minimum.split('.').map(Number);
      const delta = v.split('.').map((part, i) => Number(part) - floor[i]).find(n => n !== 0);
      requireThat(delta === undefined || delta > 0, 'known vulnerable version');
    }
    ids.push(id);
    const review = report.reviews[id];
    fields(review, ['integrity', 'lifecycle', 'native'], 'archive review');
    requireThat(['absent', 'disabled'].includes(review.lifecycle), 'lifecycle');
    requireThat(/^sha512-[A-Za-z0-9+/]{86}==$/.test(review.integrity) && pkg.resolution === `{integrity: ${review.integrity}}`, 'integrity');
    const hash = Buffer.from(review.integrity.slice(7), 'base64').toString('hex');
    const path = `archives/${hash}.tgz`;
    requireThat(Object.hasOwn(report.artifacts, path), 'missing archive');
    archives.add(path);
    let constrained = false, matches = true;
    for (const [key, target] of [['os', 'linux'], ['cpu', 'x64'], ['libc', 'glibc']]) {
      if (!(key in pkg)) continue;
      requireThat(/^\[[\w-]+(?:, [\w-]+)*\]$/.test(pkg[key]), 'platform selectors');
      constrained = true;
      if (!pkg[key].slice(1, -1).split(', ').includes(target)) matches = false;
    }
    if (constrained && matches) {
      requireThat(typeof review.native === 'string' && review.native.startsWith('store/') && Object.hasOwn(report.artifacts, review.native), 'native binary');
      const fd = openSync(join(report.directory, review.native), 'r');
      try {
        requireThat(readSync(fd, buffer, 0, 20) === 20 && buffer.toString('hex', 0, 6) === '7f454c460201'
          && buffer.readUInt16LE(18) === 62, 'native architecture');
      } finally {
        closeSync(fd);
      }
      binaries.add(id);
    } else requireThat(review.native === null, 'unexpected native binary');
  }
  requireThat(ids.length && authVersions.size <= 1, 'inconsistent authentication group');
  fields(report.reviews, ids, 'archive coverage');
  const packageIds = new Set(Object.keys(lock.packages));
  for (const [snapshot, entry] of Object.entries(lock.snapshots)) {
    const id = snapshot.split('(', 1)[0];
    requireThat(Object.hasOwn(lock.packages, id), 'unknown snapshot');
    packageIds.delete(id);
    fields(entry, ['dependencies', 'optionalDependencies', 'transitivePeerDependencies', 'optional'], 'snapshot', false);
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [name, ref] of Object.entries(entry[group] ?? {})) {
        requireThat(npmName.test(name) && (Object.hasOwn(lock.snapshots, `${name}@${ref}`) || Object.hasOwn(lock.snapshots, ref)), 'snapshot edge');
      }
    }
    const required = policy.nativeLoaders[id.slice(0, id.lastIndexOf('@'))];
    if (required) requireThat(binaries.has(`${required}@${entry.optionalDependencies?.[required]}`), 'native loader fallback');
  }
  requireThat(!packageIds.size, 'missing snapshot');
  for (const path of Object.keys(report.artifacts)) {
    if (path.startsWith('archives/')) requireThat(archives.has(path), 'unexpected archive');
  }
  return [...new Set([...ids, `pnpm@${report.pnpm}`, `undici@${report.undici}`])];
}

function checkSources(report, versions, issued, expires) {
  const decisions = new Set();
  for (const name of policy.sources) {
    const data = document(readFileSync(join(report.directory, `sources/${name}.json`)));
    fields(data, ['source', 'generatedAt', 'versions'], 'advisory source');
    const generated = timestamp(data.generatedAt);
    requireThat(data.source === name && generated <= issued && expires - generated <= maxAge, 'stale or unknown source');
    fields(data.versions, versions, 'advisory coverage');
    for (const [id, findings] of Object.entries(data.versions)) {
      requireThat(findings && typeof findings === 'object' && !Array.isArray(findings), 'findings');
      for (const [ghsa, severity] of Object.entries(findings)) {
        requireThat(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(ghsa) && ['low', 'moderate'].includes(severity), 'unresolved advisory');
        decisions.add(`${id}#${ghsa}`);
      }
    }
  }
  fields(report.exceptions, [...decisions], 'advisory decisions');
  for (const entry of Object.values(report.exceptions)) {
    fields(entry, ['decision', 'owner', 'test', 'expiresAt'], 'exception');
    requireThat(entry.decision === 'unreachable' && typeof entry.owner === 'string' && entry.owner.trim() &&
      typeof entry.test === 'string' && entry.test.trim() && timestamp(entry.expiresAt) >= expires, 'invalid exception');
  }
}

// Evidence and consumer source are never dependency archives or runtime
// credentials. Standalone RefRef needs neither optional rehearsal group.
function rehearsalInputs(report) {
  const allowed = new Set(['transfer/time-basis.json']);
  const paths = Object.keys(report.artifacts);
  for (const profile of ['operator', 'hono', 'offer']) {
    const path = `consumers/p08-${profile}.json`;
    if (!Object.hasOwn(report.artifacts, path)) continue;
    const manifest = document(readFileSync(join(report.directory, path)));
    requireThat(typeof manifest.revision === 'string' && /^[a-f0-9]{40}$/.test(manifest.revision), 'consumer revision');
    allowed.add(path);
  }
  if (allowed.has('consumers/p08-hono.json')) {
    for (const path of ['h/tsconfig.json', 'h/node_modules/tsx/package.json', 'm/src/config/partnerProgram.ts',
      ...['referrals/refref-client', 'referrals/pricing', 'billing/repository', 'payment-events/repository',
        'payment-events/service', 'openbao/client', 'db/pool'].map(name => `h/packages/runtime/src/${name}.ts`)])
      requireThat(Object.hasOwn(report.artifacts, `consumers/${path}`), 'incomplete signed consumer');
    for (const path of paths) {
      if (!/^consumers\/[hm]\//.test(path)) continue;
      requireThat(!/(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|\.git\/|secrets?\/)|\.(?:key|pem|p12)$/i.test(path), 'consumer credentials');
      allowed.add(path);
    }
  }
  return allowed;
}
function trustedHost() {
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map(line => line.split(' '));
  const relevant = mounts.filter(row => row[4] === admission || row[4]?.startsWith(`${admission}/`));
  requireThat(relevant.some(row => row[4] === admission) && relevant.every(row => row[5].split(',').includes('ro')), 'read-only admission mount');
  requireThat(lstatSync(keyPath).isFile(), 'external key');
  return {
    directory: admission, publicKey: createPublicKey(readFileSync(keyPath)), nodePath: process.execPath,
    node: process.versions.node, undici: process.versions.undici,
    platform: `${process.platform}-${process.arch}-${process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'unknown'}`,
  };
}

// The JS caller, not the signed content, owns the trust context. The CLI has
// no override for its trust roots, platform, clock, policy or input paths.
export function checkAdmission(root, envelope, now, host) {
  try {
    host ??= trustedHost();
    requireThat(host.publicKey.asymmetricKeyType === 'ed25519' && verify(null, envelope.bytes, host.publicKey, envelope.signature), 'signature');
    const report = document(envelope.bytes);
    fields(report, ['schema', 'issuedAt', 'expiresAt', 'platform', 'node', 'pnpm', 'undici', 'inputs', 'artifacts', 'reviews', 'overrides', 'exceptions'], 'report fields');
    const issued = timestamp(report.issuedAt), expires = timestamp(report.expiresAt);
    requireThat(report.schema === policy.schema && Number.isFinite(now) && issued <= now && now < expires && expires - issued <= maxAge, 'report validity');
    requireThat(report.platform === policy.platform && report.platform === host.platform && report.node === host.node &&
      version.test(report.node) && Number(report.node.split('.')[0]) === policy.nodeMajor && report.pnpm === policy.pnpm &&
      report.undici === host.undici && version.test(report.undici), 'unsupported toolchain');
    compareTree(root, report.inputs);
    requireThat(report.inputs['infra/supply-policy.json'] === createHash('sha256').update(policyBytes).digest('hex'), 'policy mismatch');
    requireThat(readFileSync(join(root, '.node-version'), 'utf8').trim() === host.node, 'Node pin');
    report.directory = host.directory;
    compareTree(host.directory, report.artifacts, true);
    const required = ['tools/node', 'tools/pnpm', ...policy.images.map(name => `images/${name}.oci.tar`), ...policy.sources.map(name => `sources/${name}.json`)];
    const paths = Object.keys(report.artifacts);
    const rehearsal = rehearsalInputs(report);
    requireThat(required.every(path => paths.includes(path)) && paths.some(path => path.startsWith('store/')) &&
      paths.every(path => path.startsWith('store/') || path.startsWith('archives/') || required.includes(path) ||
        rehearsal.has(path)), 'artifact inventory');
    requireThat(digest(host.nodePath) === report.artifacts['tools/node'], 'Node executable');
    const versions = checkGraph(root, report);
    checkSources(report, versions, issued, expires);
    return [];
  } catch (error) {
    return [error.message || 'invalid admission'];
  }
}

if (import.meta.main !== false) {
  try {
    requireThat(process.argv.length === 2 && !process.execArgv.length && !process.env.NODE_OPTIONS, 'unexpected options');
    const host = trustedHost();
    const read = name => {
      const path = join(admission, name);
      requireThat(lstatSync(path).isFile(), 'invalid report file');
      return readFileSync(path);
    };
    const result = checkAdmission(process.cwd(), { bytes: read('report.json'), signature: read('report.sig') }, Date.now(), host);
    if (result.length) process.exitCode = 1;
  } catch {
    process.exitCode = 1;
  }
  if (process.exitCode) console.error('Admission denied: independent evidence unavailable or invalid');
}
