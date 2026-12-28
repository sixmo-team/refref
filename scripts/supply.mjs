import { createHash, createPublicKey, hash, verify } from 'node:crypto';
import { closeSync, createReadStream, lstatSync, openSync, readFileSync, readdirSync, readSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { Worker, workerData, isMainThread } from 'node:worker_threads';
import { createGunzip } from 'node:zlib';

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

const MiB = 1024 * 1024;
function readPart(path, offset, size, reason) {
  requireThat(size > 0 && size <= MiB, reason);
  const bytes = Buffer.allocUnsafe(size);
  const fd = openSync(path, 'r');
  try {
    requireThat(readSync(fd, bytes, 0, size, offset) === size, reason);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

// ELF64 little-endian x86-64 ET_EXEC/ET_DYN. Require actual file-backed
// executable code, not just a machine tag or an incomplete program table.
function checkElf(path) {
  const reason = 'native architecture';
  const size = BigInt(lstatSync(path).size);
  const h = readPart(path, 0, 64, reason);
  const count = h.readUInt16LE(56), offset = h.readBigUInt64LE(32);
  const sections = h.readUInt16LE(60), start = h.readBigUInt64LE(40);
  requireThat(h.toString('hex', 0, 7) === '7f454c46020101' && [0, 3].includes(h[7]) &&
    [2, 3].includes(h.readUInt16LE(16)) && h.readUInt16LE(18) === 62 && h.readUInt32LE(20) === 1 &&
    h.readUInt16LE(52) === 64 && h.readUInt16LE(54) === 56 && offset >= 64n && offset + BigInt(count * 56) <= size &&
    (sections ? h.readUInt16LE(58) === 64 && start >= 64n && start + BigInt(sections * 64) <= size : !start), reason);
  const table = readPart(path, Number(offset), count * 56, reason);
  let executable = false;
  for (let i = 0; i < table.length; i += 56) {
    const file = table.readBigUInt64LE(i + 8), length = table.readBigUInt64LE(i + 32);
    requireThat(file + length <= size, reason);
    if (table.readUInt32LE(i) !== 1) continue;
    requireThat(length <= table.readBigUInt64LE(i + 40), reason);
    const address = table.readBigUInt64LE(i + 16), entry = h.readBigUInt64LE(24);
    if ((table.readUInt32LE(i + 4) & 1) && length &&
        ((!entry && h.readUInt16LE(16) === 3) || (entry >= address && entry < address + length))) executable = true;
  }
  requireThat(executable, reason);
}

function octal(header, start, end) {
  const value = header.toString('latin1', start, end);
  requireThat(/^ *[0-7]+[\0 ]*$/.test(value), 'tar number');
  return parseInt(value, 8);
}

// No extraction. Only ordinary USTAR members can supply metadata or binaries.
// Layer payloads are opaque to the verifier, including links inside a rootfs.
async function scanTar(path, { gzip, member, start = 0, size = lstatSync(path).size, layer = false }) {
  const limit = layer ? 2048 * MiB : gzip ? 512 * MiB : 4096 * MiB;
  requireThat(size > 0 && size <= limit, 'archive size');
  const files = new Map(), block = Buffer.allocUnsafe(512);
  const diff = layer && createHash('sha256');
  let total = 0, used = 0, left = 0, pad = 0, zeros = 0, count = 0, payload = false, file, memberHash;
  await pipeline(createReadStream(path, { start, end: start + size - 1 }), ...(gzip ? [createGunzip()] : []), async chunks => {
    for await (const chunk of chunks) {
      requireThat(total + chunk.length <= limit, 'expanded archive size');
      if (layer) diff.update(chunk);
      for (let pos = 0; pos < chunk.length;) {
        const n = Math.min(left || pad || 512 - used, chunk.length - pos);
        const part = chunk.subarray(pos, pos + n);
        pos += n;
        total += n;
        if (left) {
          left -= n;
          if (!layer) {
            memberHash?.update(part);
            file.body?.set(part, file.size - left - n);
            if (!left && memberHash) file.digest = memberHash.digest('hex');
          }
          continue;
        }
        if (pad) {
          requireThat(!part.some(Boolean), 'tar padding');
          pad -= n;
          continue;
        }
        block.set(part, used);
        used += n;
        if (used !== 512) continue;
        used = 0;
        if (!block.some(Boolean)) { zeros++; continue; }
        requireThat(!zeros && ++count <= (layer ? 500000 : 20000), 'tar entries');
        const checksum = octal(block, 148, 156);
        block.fill(32, 148, 156);
        requireThat(block.toString('latin1', 257, 262) === 'ustar' &&
          block.reduce((sum, byte) => sum + byte, 0) === checksum, 'tar header');
        left = octal(block, 124, 136);
        requireThat(total + left <= limit, 'tar member size');
        pad = (512 - left % 512) % 512;
        const regular = block[156] === 0 || block[156] === 48;
        if (regular && left) payload = true;
        if (layer) continue;
        const directory = block[156] === 53 && !left;
        requireThat(regular || directory, 'unsupported tar member');
        const name = block.toString('utf8', 0, 100).replace(/\0+$/, '');
        const prefix = block.toString('utf8', 345, 500).replace(/\0+$/, '');
        const key = (prefix ? `${prefix}/${name}` : name).replace(/^\.\//, '');
        if (directory && (!key || key === '.')) continue;
        requireThat(key && !/^[\/]|[\x00-\x1f\\\ufffd]|(?:^|\/)\.\.?(?:\/|$)|\/\//.test(key) &&
          (directory || !key.endsWith('/')) && !files.has(key), 'tar member path');
        if (directory) continue;
        // Every path is checked, but only OCI blobs and the selected native
        // member need individual digests in addition to the signed archive.
        file = { offset: total, size: left };
        memberHash = !gzip || key === member ? createHash('sha256') : null;
        if (gzip && key === 'package/package.json') {
          requireThat(left && left <= MiB, 'package metadata');
          file.body = Buffer.allocUnsafe(left);
        }
        files.set(key, file);
      }
    }
  });
  requireThat(!used && !left && !pad && zeros >= 2, 'truncated tar');
  return layer ? { digest: `sha256:${diff.digest('hex')}`, payload, total } : files;
}

const jsonText = new TextDecoder('utf-8', { fatal: true });
async function checkPackage(job) {
  const files = await scanTar(job.path, { gzip: true, member: job.member });
  const pkg = JSON.parse(jsonText.decode(files.get('package/package.json')?.body));
  requireThat(pkg.name === job.name && pkg.version === job.version, 'package coordinate');
  for (const key of ['cpu', 'os', 'libc']) {
    requireThat(isDeepStrictEqual(pkg[key], job.selectors[key]), 'package platform');
  }
  if (job.member) requireThat(files.get(job.member)?.digest === job.hash, 'native member');
  if (job.loader) requireThat(satisfies(job.selected, pkg.optionalDependencies?.[job.loader]), 'native loader version');
}

const oci = 'application/vnd.oci.image.';
async function checkImage(path, name, pin, node) {
  const files = await scanTar(path, {});
  const used = new Set(['oci-layout', 'index.json']);
  function json(file) {
    return JSON.parse(jsonText.decode(readPart(path, file.offset, file.size, 'OCI metadata')));
  }
  function blob(descriptor, type) {
    const { digest, size, mediaType } = descriptor;
    requireThat(mediaType === oci + type && /^sha256:[0-9a-f]{64}$/.test(digest) &&
      !('urls' in descriptor || 'data' in descriptor || 'artifactType' in descriptor), 'OCI descriptor');
    const key = `blobs/sha256/${digest.slice(7)}`;
    const file = files.get(key);
    requireThat(file && size > 0 && size === file.size && file.digest === digest.slice(7), 'OCI blob');
    used.add(key);
    return file;
  }
  requireThat(json(files.get('oci-layout')).imageLayoutVersion === '1.0.0', 'OCI layout');
  const index = json(files.get('index.json'));
  requireThat(index.schemaVersion === 2 && (!index.mediaType || index.mediaType === oci + 'index.v1+json') &&
    Array.isArray(index.manifests) && index.manifests.length === 1, 'OCI index');
  const selected = index.manifests[0];
  const platform = p => p.os === 'linux' && p.architecture === 'amd64' && (!p.variant || p.variant === 'v1');
  const ref = selected.annotations['org.opencontainers.image.ref.name'].replace(/^docker\.io\/library\//, '');
  requireThat(selected.digest === `sha256:${pin}` && platform(selected.platform) &&
    (name === 'postgres' ? ref === 'postgres:16-alpine' : ref.startsWith(`${name}:`) && /^[\w.-]+:[\w.-]+$/.test(ref)), 'OCI selection');
  const manifest = json(blob(selected, 'manifest.v1+json'));
  requireThat(manifest.schemaVersion === 2 && manifest.mediaType === oci + 'manifest.v1+json' &&
    !('artifactType' in manifest || 'subject' in manifest) && Array.isArray(manifest.layers) &&
    manifest.layers.length && manifest.layers.length <= 128, 'OCI manifest');
  const config = json(blob(manifest.config, 'config.v1+json'));
  const ids = config.rootfs.diff_ids;
  requireThat(platform(config) && config.rootfs.type === 'layers' && Array.isArray(ids) &&
    ids.length === manifest.layers.length && Array.isArray(config.config.Env), 'OCI config');
  const variable = { node: 'NODE_VERSION', postgres: 'PG_MAJOR', nginx: 'NGINX_VERSION' }[name];
  const values = config.config.Env.filter(v => v.startsWith(`${variable}=`));
  const value = values[0]?.slice(variable.length + 1);
  requireThat(values.length === 1 && (name === 'nginx' ? version.test(value) : value === (name === 'node' ? node : '16')), 'OCI profile');
  let total = 0, payload = false;
  for (const [i, descriptor] of manifest.layers.entries()) {
    const gzip = descriptor.mediaType === oci + 'layer.v1.tar+gzip';
    const file = blob(descriptor, gzip ? 'layer.v1.tar+gzip' : 'layer.v1.tar');
    const data = await scanTar(path, { gzip, start: file.offset, size: file.size, layer: true });
    total += data.total;
    requireThat(total <= 4096 * MiB && data.digest === ids[i], 'OCI layer');
    payload ||= data.payload;
  }
  requireThat(payload && used.size === files.size, 'OCI contents');
}

// Keep the synchronous pre-install API. A single trusted worker streams all
// archives with backpressure, bounded inflation and a batch deadline.
function checkArchives(packages, { directory, images, node }) {
  const status = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { status, packages, directory, images, node }, env: {}, execArgv: [],
  });
  if (Atomics.wait(status, 0, 0, 120000) === 'timed-out') {
    worker.terminate();
    throw new Error('archive timeout');
  }
  const result = Atomics.load(status, 0);
  requireThat(result === 1, result === 2 ? 'native archive' : 'OCI image');
}

// Both roots are immutable, clean exports. Don't follow links or read devices.
function compareTree(root, expected, bundle = false) {
  requireThat(lstatSync(root).isDirectory(), 'not a directory');
  const paths = Object.keys(expected);
  const missing = new Set(paths);
  function walk(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const name = entry.name;
      const path = join(dir, name);
      if (!bundle) requireThat(path !== 'apps/www', 'site requires a separate export and admission');
      requireThat(!/[\x00-\x1f\\\ufffd]/.test(name), 'invalid path');
      if (bundle) {
        if (path === 'report.json' || path === 'report.sig') continue;
        requireThat(/^(archives|images|sources|store|tools|consumers|transfer|site)(\/|$)/.test(path), 'unknown artifact');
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
  return paths;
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

// Only the range grammar admitted below: no tags, unions or arbitrary expressions.
function satisfies(resolved, spec) {
  function parse(text) {
    if (typeof text !== 'string' || text.length > 256) return;
    const match = /^([~^]?)(\d+(?:\.\d+){0,2})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(text);
    if (!match) return;
    const parts = match[2].split('.');
    const pre = match[3]?.split('.') ?? [];
    if ((pre.length && parts.length !== 3) || parts.some(p => !Number.isSafeInteger(+p)) ||
        [...parts, ...pre].some(p => /^0\d+$/.test(p))) return;
    return { op: match[1], parts: parts.map(Number), pre };
  }
  const actual = parse(resolved);
  if (!actual || actual.op || actual.parts.length !== 3) return false;
  if (spec === '*') return !actual.pre.length;
  const floor = parse(spec);
  if (!floor) return false;
  const { op, parts, pre } = floor;
  let fixed = parts.length;
  if (op === '~') fixed = Math.min(fixed, 2);
  if (op === '^') fixed = parts[0] ? 1 : parts[1] ? 2 : fixed;
  for (let i = 0; i < 3; i++) {
    const delta = actual.parts[i] - (parts[i] ?? 0);
    if (delta) return i >= fixed && delta > 0 && !actual.pre.length;
  }
  if (!op) return isDeepStrictEqual(actual.pre, pre);
  if (!actual.pre.length) return true;
  if (!pre.length) return false;
  for (let i = 0; i < pre.length; i++) {
    const a = actual.pre[i], b = pre[i];
    if (!a) return false;
    if (a === b) continue;
    const numeric = /^\d+$/.test(a);
    if (numeric !== /^\d+$/.test(b)) return !numeric;
    return numeric && a.length !== b.length ? a.length > b.length : a > b;
  }
  return true;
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
        const override = overrides[`${pkg.name}>${name}`] ?? overrides[name];
        requireThat(entry.specifier === spec || (override && entry.specifier === override && spec !== 'workspace:*' && spec !== 'catalog:'), 'specifier');
        if (entry.version.startsWith('link:')) {
          const target = normalize(join(dir, entry.version.slice(5)));
          requireThat(spec === 'workspace:*' && manifests.get(target)?.name === name, 'workspace link');
        } else {
          if (spec === 'catalog:') {
            const alias = policy.catalog[name].slice(4).split('@^')[0];
            requireThat(entry.version.split('(', 1)[0] === `${alias}@${lock.catalogs.default[name].version}`, 'catalog alias');
          } else if (spec !== 'workspace:*') {
            requireThat(satisfies(entry.version.split('(', 1)[0], override ?? spec), 'resolved dependency range');
          }
          const id = spec === 'catalog:' ? entry.version : `${name}@${entry.version}`;
          requireThat((spec === 'workspace:*') === entry.version.startsWith('file:') && Object.hasOwn(lock.snapshots, id), 'importer snapshot');
        }
      }
    }
  }
  return manifests;
}

function checkGraph(root, report, paths, checks) {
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
      requireThat(entry.specifier === policy.catalog[name] && version.test(entry.version) &&
        satisfies(entry.version, entry.specifier.slice(entry.specifier.lastIndexOf('@') + 1)), 'catalog entry');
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
    const selectors = {};
    let constrained = false, matches = true;
    for (const [key, target] of [['os', 'linux'], ['cpu', 'x64'], ['libc', 'glibc']]) {
      if (!(key in pkg)) continue;
      requireThat(/^\[[\w-]+(?:, [\w-]+)*\]$/.test(pkg[key]), 'platform selectors');
      constrained = true;
      selectors[key] = pkg[key].slice(1, -1).split(', ');
      if (!selectors[key].includes(target)) matches = false;
    }
    const loader = policy.nativeLoaders[name];
    const job = { path: join(report.directory, path), name, version: v, selectors, loader };
    if (constrained && matches) {
      fields(review.native, ['store', 'member'], 'native binary');
      const { store, member } = review.native;
      requireThat(typeof store === 'string' && store.startsWith('store/') && Object.hasOwn(report.artifacts, store) &&
        typeof member === 'string' && member.startsWith('package/'), 'native binary');
      checkElf(join(report.directory, store));
      job.member = member;
      job.hash = report.artifacts[store];
      binaries.add(id);
    } else requireThat(review.native === null, 'unexpected native binary');
    if (job.member || loader) checks.set(id, job);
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
    const job = checks.get(id);
    if (job?.loader) {
      const selected = entry.optionalDependencies?.[job.loader];
      requireThat(binaries.has(`${job.loader}@${selected}`) && (!job.selected || job.selected === selected), 'native loader fallback');
      job.selected = selected;
    }
  }
  requireThat(!packageIds.size, 'missing snapshot');
  for (const path of paths) {
    if (path.startsWith('archives/')) requireThat(archives.has(path), 'unexpected archive');
  }
  return { lock, versions: [...new Set([...ids, `pnpm@${report.pnpm}`, `undici@${report.undici}`])] };
}

// Reachability is computed on peer-specific snapshots, not flattened versions.
// A linked workspace is already an importer; injected workspaces have edges.
function productionIds(lock) {
  const snapshots = new Set(), ids = new Set();
  function follow(entry, importer) {
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [name, value] of Object.entries(entry[group] ?? {})) {
        const ref = importer ? value.version : value;
        if (importer && ref.startsWith('link:')) continue;
        const key = `${name}@${ref}`;
        snapshots.add(Object.hasOwn(lock.snapshots, key) ? key : ref);
      }
    }
  }
  for (const importer of Object.values(lock.importers)) follow(importer, true);
  for (const key of snapshots) {
    const id = key.split('(', 1)[0];
    if (!id.includes('@file:')) ids.add(id);
    follow(lock.snapshots[key], false);
  }
  return ids;
}

// A projection only: all inputs, including dev-only dependencies and toolchain
// advisories, have to pass before either report can be produced.
function auditSummary(report, bytes, lock, versions, scope) {
  requireThat(scope === 'all' || scope === 'prod', 'invalid audit scope');
  const selected = scope === 'prod' ? productionIds(lock) : new Set(versions);
  const exceptions = [];
  for (const [decision, { expiresAt }] of Object.entries(report.exceptions)) {
    const [id, advisory] = decision.split('#');
    if (selected.has(id)) exceptions.push({ id, advisory, expiresAt });
  }
  return {
    scope, reportSha256: hash('sha256', bytes), expiresAt: report.expiresAt,
    checkedVersions: versions.length, selectedVersions: selected.size, exceptions,
  };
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

// The site source and its build graph are never part of the application
// checkout. Only a separate, signed static export may reach the gateway.
function siteInputs(report, paths) {
  const site = paths.filter(path => path.startsWith('site/'));
  if (!site.length) return new Set();
  const manifest = 'site/profile.json';
  requireThat([manifest, 'site/out/index.html', 'site/out/docs/platform/index.html', 'site/out/api/search',
    'site/out/LICENSE'].every(path => site.includes(path)), 'incomplete site export');
  const profile = document(readFileSync(join(report.directory, manifest)));
  fields(profile, ['origin', 'sourceAppOrigin'], 'site profile');
  for (const raw of [profile.origin, ...(profile.sourceAppOrigin === null ? [] : [profile.sourceAppOrigin])]) {
    const url = URL.parse(raw);
    requireThat(url && url.protocol === 'https:' && url.origin === raw, 'site origin');
  }
  requireThat(profile.origin !== profile.sourceAppOrigin, 'site collision');
  for (const path of site) {
    if (path === manifest) continue;
    requireThat(/^site\/out\/(?:[A-Za-z0-9_-]+\/)*(?:index\.html|[A-Za-z0-9_-]+\.(?:png|jpe?g|gif|webp|avif|ico))$/.test(path) ||
      /^site\/out\/(?:LICENSE|api\/search|(?:site|search|forms)\.mjs|site\.css|sitemap\.xml|robots\.txt)$/.test(path), 'unexpected site file');
  }
  return new Set(site);
}

// Evidence and consumer source are never dependency archives or runtime
// credentials. Standalone RefRef needs neither optional rehearsal group.
function rehearsalInputs(report, paths) {
  const allowed = new Set(['transfer/time-basis.json', 'transfer/recovery.json']);
  const maps = ['rehearsal', 'identities', 'history', 'finance'].map(name => `transfer/${name}.json`);
  if (maps.some(path => Object.hasOwn(report.artifacts, path))) {
    for (const path of ['transfer/time-basis.json', ...maps]) {
      requireThat(Object.hasOwn(report.artifacts, path), 'incomplete signed rehearsal');
      allowed.add(path);
    }
  }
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
    imagePins: Object.fromEntries(Object.entries(policy.images).map(([name, key]) => [name, process.env[key]])),
    node: process.versions.node, undici: process.versions.undici,
    platform: `${process.platform}-${process.arch}-${process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'unknown'}`,
  };
}

// The JS caller, not the signed content, owns the trust context. The CLI has
// no override for its trust roots, platform, clock, policy or input paths.
export function checkAdmission(root, envelope, now, host, audit, operation) {
  try {
    host ??= trustedHost();
    requireThat(host.publicKey.asymmetricKeyType === 'ed25519' && verify(null, envelope.bytes, host.publicKey, envelope.signature), 'signature');
    const report = document(envelope.bytes);
    fields(report, ['schema', 'issuedAt', 'expiresAt', 'platform', 'node', 'pnpm', 'undici', 'inputs', 'artifacts', 'images', 'reviews', 'overrides', 'exceptions'], 'report fields');
    const issued = timestamp(report.issuedAt), expires = timestamp(report.expiresAt);
    // Shutdown still authenticates the exact old export. A renewed report
    // would not match the release pinned to the running installation.
    requireThat(report.schema === policy.schema && Number.isFinite(now) && issued <= now &&
      issued < expires && expires - issued <= maxAge &&
      (now < expires || (operation === 'down' && !audit)), 'report validity');
    requireThat(report.platform === policy.platform && report.platform === host.platform && report.node === host.node &&
      version.test(report.node) && Number(report.node.split('.')[0]) === policy.nodeMajor && report.pnpm === policy.pnpm &&
      report.undici === host.undici && version.test(report.undici), 'unsupported toolchain');
    compareTree(root, report.inputs);
    requireThat(report.inputs['infra/supply-policy.json'] === hash('sha256', policyBytes), 'policy mismatch');
    requireThat(readFileSync(join(root, '.node-version'), 'utf8').trim() === host.node, 'Node pin');
    report.directory = host.directory;
    const paths = compareTree(host.directory, report.artifacts, true);
    const images = Object.keys(policy.images);
    fields(report.images, images, 'image selection');
    for (const name of images) {
      const pin = report.images[name], selected = host.imagePins?.[name];
      requireThat(typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin) &&
        (selected === undefined || selected === pin), 'image selection');
    }
    const required = ['tools/node', 'tools/pnpm', ...images.map(name => `images/${name}.oci.tar`), ...policy.sources.map(name => `sources/${name}.json`)];
    const rehearsal = rehearsalInputs(report, paths);
    const site = siteInputs(report, paths);
    requireThat(required.every(path => Object.hasOwn(report.artifacts, path)) && paths.some(path => path.startsWith('store/')) &&
      paths.every(path => path.startsWith('store/') || path.startsWith('archives/') || required.includes(path) ||
        rehearsal.has(path) || site.has(path)), 'artifact inventory');
    requireThat(digest(host.nodePath) === report.artifacts['tools/node'], 'Node executable');
    const checks = new Map();
    const { lock, versions } = checkGraph(root, report, paths, checks);
    checkSources(report, versions, issued, expires);
    checkArchives([...checks.values()], report);
    if (audit) audit.write(auditSummary(report, envelope.bytes, lock, versions, audit.scope));
    return [];
  } catch (error) {
    return [error.message || 'invalid admission'];
  }
}

if (!isMainThread && workerData?.status instanceof Int32Array) {
  const { status, packages, directory, images, node } = workerData;
  let stage = 2;
  try {
    for (const job of packages) await checkPackage(job);
    stage = 3;
    for (const [name, pin] of Object.entries(images)) await checkImage(join(directory, `images/${name}.oci.tar`), name, pin, node);
    Atomics.store(status, 0, 1);
  } catch {
    // Surface only the failed stage, never paths or untrusted metadata.
    Atomics.store(status, 0, stage);
  }
  Atomics.notify(status, 0);
} else if (import.meta.main !== false) {
  try {
    const scope = process.argv[2];
    requireThat((process.argv.length === 2 || (process.argv.length === 3 && ['--all', '--prod', '--down'].includes(scope))) &&
      !process.execArgv.length && !process.env.NODE_OPTIONS, 'unexpected options');
    const host = trustedHost();
    const read = name => {
      const path = join(admission, name);
      requireThat(lstatSync(path).isFile(), 'invalid report file');
      return readFileSync(path);
    };
    const operation = scope?.slice(2);
    const audit = operation && operation !== 'down' && { scope: operation, write: summary => console.log(JSON.stringify(summary)) };
    const result = checkAdmission(process.cwd(), { bytes: read('report.json'), signature: read('report.sig') }, Date.now(), host, audit, operation);
    if (result.length) process.exitCode = 1;
  } catch {
    process.exitCode = 1;
  }
  if (process.exitCode) console.error('Admission denied: independent evidence unavailable or invalid');
}
