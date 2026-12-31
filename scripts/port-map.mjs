import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const reports = join(root, 'docs/superpowers/reports');
const B = '81af934fec3b20990a4d9af7ed472d0d14d73a82';
const F = '3c7a0d0a451d11775af01e9c546d1c5fa4b31686';
const U = '3ea17bf7766e6e3a34aa70f9742c40ba4bc64827';
const headers = {
  'port-map': 'path base fork core rename conflict decision target feature plan test evidence'.split(' '),
  parity: 'feature sourceSuite case targetSuite expected owner status artifactDigest'.split(' '),
};
// Pin the reviewed set, not just its size. A change to a requirement, including
// the removal of one table-driven variant, needs a new review before release.
const inventory = {
  'port-map': '45f904fec841f5a766da0d466dda3deecd24b97bad411b75138ca30101cc6176',
  parity: 'f0b4adf070cf248534e78dc85058890a5b14d69e99a7b61ce02c2e0b87f3858b',
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const file = s => typeof s === 'string' && !/[\x00-\x1f\\:]/.test(s) &&
  !s.split('/').some(part => !part.trim() || ['.', '..', '-'].includes(part));
const plans = /^P(?:0[1-9]|10|07[ab]|09a)$/;
const decisions = new Set(['native', 'port', 'combine', 'archive', 'replace-unsafe']);

export function parseRows(tsv, columns) {
  const [header, ...lines] = tsv.replace(/\n$/, '').split('\n');
  if (header !== columns.join('\t')) throw Error('Wrong TSV header');
  return lines.map((line, i) => {
    const parts = line.split('\t');
    if (!line || /[\0\r]/.test(line) || parts.length !== columns.length) throw Error(`Malformed row ${i + 2}`);
    return Object.fromEntries(columns.map((c, j) => [c, parts[j]]));
  });
}

export function load(name, dir = reports) {
  const text = readFileSync(join(dir, `${name}.tsv`), 'utf8');
  if (dir === reports && sha256(text) !== inventory[name]) throw Error(`Unreviewed inventory: ${name}`);
  return parseRows(text, headers[name]);
}

function git(args, status = 0) {
  const result = spawnSync('git', ['--no-replace-objects', ...args], {cwd: root, encoding: 'utf8', maxBuffer: 8 << 20});
  if (result.status !== status) throw Error(`Git ${args[0]}: expected ${status}, received ${result.status}`);
  return result.stdout;
}

function blobs(rev) {
  const table = new Map();
  for (const entry of git(['ls-tree', '-rz', rev]).split('\0').slice(0, -1)) {
    const [meta, path] = entry.split('\t');
    const [mode, type, id] = meta.split(' ');
    if (!file(path) || type !== 'blob' || !/^100(644|755)$/.test(mode)) throw Error(`Unreviewed entry: ${path}`);
    table.set(path, id);
  }
  return table;
}

function delta(rev) {
  const tokens = git(['diff', '--no-ext-diff', '--name-status', '-z', '-M', B, rev]).split('\0');
  const changes = new Map();
  for (let i = 0; i < tokens.length - 1;) {
    const op = tokens[i++], path = tokens[i++];
    if (/^R\d+$/.test(op)) {
      const peer = tokens[i++];
      changes.set(path, {op, peer});
      changes.set(peer, {op: 'target', peer: path});
    } else if (['A', 'D', 'M'].includes(op)) changes.set(path, {op});
    else throw Error(`Unreviewed Git status: ${op}`);
  }
  return changes;
}

export function inputs() {
  if (git(['merge-base', '--all', F, U]).trim() !== B) throw Error('Unexpected base');
  const b = blobs(B), f = blobs(F), u = blobs(U), forkDelta = delta(F), coreDelta = delta(U);
  const merge = git(['merge-tree', '--write-tree', '--name-only', '-z', F, U], 1).split('\0');
  const conflicts = new Set(merge.slice(1, merge.indexOf('')));
  const paths = new Map();
  for (const path of new Set([...b.keys(), ...f.keys(), ...u.keys()])) {
    const base = b.get(path) ?? '-', fork = f.get(path) ?? '-', core = u.get(path) ?? '-';
    const left = forkDelta.get(path), right = coreDelta.get(path);
    const unchanged = base === '-' ? '-' : 'same';
    let kind;
    if (conflicts.has(path)) {
      if (right?.op === 'target') kind = 'content';
      else if (base === '-') kind = 'add/add';
      else kind = fork === '-' || core === '-' ? 'modify/delete' : 'content';
    } else if (base === fork && base === core) kind = 'unchanged';
    else if (base === fork) kind = 'U-only-delta';
    else if (base === core) kind = 'F-only-delta';
    else kind = 'both-auto';
    paths.set(path, {
      base, fork, core, rename: right?.peer ?? left?.peer ?? '-',
      conflict: `${left?.op ?? unchanged}/${right?.op ?? unchanged}:${kind}`,
    });
  }
  return {paths, conflicts};
}

// Keep machine results outside the tree they identify. An independent, read-only
// runner supplies the overlay and content-addressed artifacts, never the PR.
export function register(row) {
  const cols = row.path ? headers['port-map'].slice(0, -1) : headers.parity.slice(0, -2);
  return sha256(JSON.stringify(cols.map(k => row[k])));
}

import { verifySourceEvidence } from './source-offer.mjs';
import { consumerPins } from './partner-consumer.mjs';
import { checkPort, checkIntegration, git as trustedGit } from './integration-tree.mjs';

// The fixed B/F/U map stays immutable. A later documented F0 has its own
// independently reviewed blob delta; a product change needs a full rebase of the audit.
export function identify(cwd, fork, approval, commit) {
  const { F0, T, treeT, documents = [] } = approval;
  if (commit === T) checkPort(cwd, approval);
  else checkIntegration(cwd, approval, commit);
  trustedGit(cwd, 'merge-base', '--is-ancestor', fork, F0);
  const changes = trustedGit(cwd, 'diff', '--raw', '--no-abbrev', '--no-renames', '-z', fork, F0, '--').toString().split('\0');
  if (!Array.isArray(documents) || changes.length !== 2 * documents.length + 1) throw Error('Missing F0 document review');
  for (const [i, doc] of documents.entries()) {
    const path = changes[i * 2 + 1];
    const [before, after, from, to] = changes[i * 2].split(' ');
    if (!file(path) || !/^(?:docs\/.+|README|CHANGELOG)\.md$/.test(path) || path !== doc.path ||
        ![':100644', ':000000'].includes(before) || !['100644', '000000'].includes(after) ||
        doc.from !== from || doc.to !== to || !['archive', 'publish'].includes(doc.decision))
      throw Error('Unapproved F0 delta');
    const target = trustedGit(cwd, 'ls-tree', '-z', T, '--', path).toString();
    if (doc.decision === 'archive' ? target !== '' : target !== `100644 blob ${to}\t${path}\0`)
      throw Error('Wrong F0 document disposition');
  }
  return { commit, tree: treeT, revision: commit === T ? 'T' : 'I' };
}

function currentCandidate(dir) {
  const approval = JSON.parse(readFileSync(join(dir, 'approved-port.json')));
  if (approval.B !== B || approval.U !== U) throw Error('Unreviewed source baseline');
  approval.paths = readFileSync(join(dir, 'approved-port.z'));
  return identify(root, F, approval, git(['rev-parse', 'HEAD']).trim());
}

const consumers = [consumerPins.current, consumerPins.historical, consumerPins.previous];
const pin = id => typeof id === 'string' && /^[a-f0-9]{40}$/.test(id);
const digestOf = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const profileFor = row => row.case?.startsWith('[E] ') ? 'E' : 'R';
const sameCandidate = (entry, candidate) => entry?.tree === candidate.tree && entry?.commit === candidate.commit &&
  entry?.revision === candidate.revision;

// The external App verifies the signatures before mounting the decisions. E is
// additive: it cannot substitute for either reviewed H/M pair or its paid ACK.
export function decisionsFor(dir, candidate, profile) {
  const decisions = {};
  if (!['R', 'E'].includes(profile)) throw Error('Unknown release profile');
  const checks = {
    R: ['existing-client', 'frozen-ack', 'checkout-repository', 'paid-reconciliation', 'live-ingress', 'portal', 'mobile-contract'],
    E: ['O5-G', 'EE-license', 'approved-bank', 'refund', 'entitlements', 'device-M1-M8', 'client-rollback'],
  };
  for (const name of profile === 'E' ? ['R', 'E'] : ['R']) {
    const bytes = readFileSync(join(dir, `${name}.json`));
    const doc = JSON.parse(bytes);
    const bundles = name === 'R' ? [doc, doc.historical] : [doc];
    const probes = new Set();
    for (const [i, bundle] of bundles.entries()) {
      if (!bundle || !sameCandidate(bundle, candidate) || bundle.profile !== name || bundle.decision !== 'accept' ||
          !pin(bundle.H) || !pin(bundle.M) || bundle.H === bundle.M ||
          (name === 'R' ? bundle.H !== consumers[i].H || bundle.M !== consumers[i].M || bundle.sourceSha256 !== consumers[i].sourceSha256 :
            bundle.requiresR !== decisions.R.digest || consumers.some(p => bundle.H === p.H || bundle.M === p.M)) ||
          !checks[name].every(key => digestOf(bundle.receipts?.[key]))) throw Error(`Incomplete ${name} admission`);
      for (const key of checks[name]) {
        const digest = bundle.receipts[key];
        const receipt = readFileSync(join(dir, `${digest}.json`));
        const entry = JSON.parse(receipt);
        if (sha256(receipt) !== digest || !sameCandidate(entry, candidate) || entry.profile !== name ||
            entry.check !== key || entry.H !== bundle.H || entry.M !== bundle.M || entry.result !== 'passed' ||
            !Number.isSafeInteger(entry.matched) || entry.matched < 1)
          throw Error(`Invalid ${name} observation: ${key}`);
        if (key === 'frozen-ack') {
          const { probe } = entry;
          const effects = probe?.sideEffects;
          if (entry.sourceSha256 !== bundle.sourceSha256 || probe?.revision !== bundle.H ||
              probe.profile !== 'hono' || probe.scenario !== 'frozenConsumer' || probe.status !== 'passed' ||
              effects?.confirmations !== 3 || effects.reviews !== (bundle === doc ? 2 : 0) ||
              !Number.isSafeInteger(effects.acknowledgedRewards) || effects.acknowledgedRewards < 2 ||
              !digestOf(probe.artifactDigest) || probes.has(probe.artifactDigest))
            throw Error(`Invalid ${name} observation: ${key}`);
          probes.add(probe.artifactDigest);
        }
      }
    }
    decisions[name] = { H: doc.H, M: doc.M, digest: sha256(bytes) };
  }
  return decisions;
}

export function evidenceFor(dir, candidate, decisions) {
  if (![candidate.tree, candidate.commit].every(pin) || !['T', 'I'].includes(candidate.revision))
    throw Error('Invalid candidate identity');
  const cache = new Map();
  return (row, digest) => {
    if (!dir || !digestOf(digest)) return false;
    if (!cache.has(digest)) {
      const bytes = readFileSync(join(dir, `${digest}.json`));
      if (sha256(bytes) !== digest) return false;
      const proof = JSON.parse(bytes);
      if (!sameCandidate(proof, candidate) || proof.result !== 'passed' || proof.isolated !== true ||
          !['R', 'E'].includes(proof.profile) || !Array.isArray(proof.cases) || !proof.cases.length ||
          proof.matched !== proof.cases.length) return false;
      const decision = decisions?.[proof.profile];
      if (!decision || proof.H !== decision.H || proof.M !== decision.M || proof.admission !== decision.digest) return false;
      const results = new Map();
      for (const item of proof.cases) {
        if (!digestOf(item?.id) || results.has(item.id) || !file(item.suite) || item.status !== 'passed' ||
            typeof item.test !== 'string' || !item.test.trim() || !Number.isSafeInteger(item.assertions) || item.assertions < 1)
          return false;
        results.set(item.id, item.suite);
      }
      cache.set(digest, {profile: proof.profile, results});
    }
    const {profile, results} = cache.get(digest);
    return profile === profileFor(row) && results.get(register(row)) === (row.targetSuite ?? row.test);
  };
}

const scenarioKey = row => [row.feature, row.sourceSuite, row.case].join('\t');

// Test reporting also uses this module in source exports without the merge archives.
let inventoryIndex;
function baseline() {
  if (inventoryIndex) return inventoryIndex;
  const reference = load('parity');
  const dispositions = load('port-map');
  inventoryIndex = {
    reference, dispositions,
    required: new Map(reference.map(r => [scenarioKey(r), register(r)])),
    features: new Set(reference.map(r => r.feature)),
    choices: new Map(dispositions.map(r => [r.path, register(r)])),
  };
  return inventoryIndex;
}

export function checkMap(rows, trees, phase, proof) {
  const { features, choices } = baseline();
  const errors = [], seen = new Set();
  for (const row of rows) {
    const {path, decision, test, target} = row;
    const source = trees.paths.get(path);
    const add = reason => errors.push(`${path}\t${reason}`);
    if (!source || seen.has(path)) add('unregistered or duplicate source');
    else {
      for (const [k, value] of Object.entries(source)) if (row[k] !== value) add(`wrong ${k}`);
      if (!file(target) || !file(test) || !decisions.has(decision) || !plans.test(row.plan) ||
          !features.has(row.feature) || (decision === 'native' && (source.core === '-' || path !== target))) add('invalid disposition');
      if (choices.get(path) !== register(row)) add('changed disposition');
      if (phase !== 'plan' && (!proof?.files.has(target) || !proof.files.has(test) || !proof.verify(row, row.evidence))) add('unproven disposition');
    }
    seen.add(path);
  }
  for (const path of trees.paths.keys()) if (!seen.has(path)) errors.push(`${path}\tmissing source`);
  return errors;
}

export function checkParity(rows, phase, proof) {
  const { required } = baseline();
  const unseen = new Map(required), errors = [];
  for (const row of rows) {
    const key = scenarioKey(row);
    if (unseen.get(key) !== register(row) || !row.expected?.trim() || !row.case?.trim() ||
        !file(row.targetSuite) || !plans.test(row.owner)) errors.push(`${key}\tunknown, duplicate or altered scenario`);
    if (phase === 'plan') {
      if (!['planned', 'blocked'].includes(row.status) || row.artifactDigest) errors.push(`${key}\tunverified status`);
    } else if (proof?.profile === 'R' && profileFor(row) === 'E') {
      if (!['planned', 'blocked'].includes(row.status) || row.artifactDigest) errors.push(`${key}\tunexpected EE credit`);
    } else if (row.status !== 'passed' || !proof?.files.has(row.targetSuite) || !proof.verify(row, row.artifactDigest)) {
      errors.push(`${key}\tmissing candidate evidence`);
    }
    unseen.delete(key);
  }
  for (const key of unseen.keys()) errors.push(`${key}\tmissing scenario`);
  return errors;
}

// Validate the anchors themselves, not just the hash of the list pointing at them.
// This proves reachability of source and test files, never that a case passed.
export function checkTraceability(trees, present = path => lstatSync(join(root, path), {throwIfNoEntry: false})?.isFile(), matrices = {}) {
  const { reference, features, dispositions } = baseline();
  const anchors = new Map(), targets = new Set(), suites = new Set(), errors = new Set();
  for (const [prefix, name] of [['feature', 'matrix'], ['selfhost', 'selfhost']]) {
    const doc = `2026-12-26-refref-${name}.md`;
    const lines = (matrices[prefix] ?? readFileSync(join(reports, doc), 'utf8')).split('\n');
    for (const [i, line] of lines.entries()) {
      const match = /^\| ([A-Z]\d+[a-z]?) \|/.exec(line);
      if (!match) continue;
      const key = `${prefix}:${match[1]}`;
      if (anchors.has(key) || !features.has(key)) errors.add(`${key}\tunmapped or duplicate matrix entry`);
      anchors.set(key, `${doc}:${i + 1}`);
    }
  }
  const sources = {B: 'base', F: 'fork', U: 'core'};
  const mapped = new Set();
  for (const {feature, sourceSuite, targetSuite, case: label} of reference) {
    suites.add(targetSuite);
    const original = /^(?:source:)?([BFU]):(.+)$/.exec(sourceSuite);
    if (original) {
      const blob = trees.paths.get(original[2])?.[sources[original[1]]];
      if (!blob || blob === '-') errors.add(`${sourceSuite}\tmissing historical source`);
      continue;
    }
    if (anchors.get(feature) !== sourceSuite) errors.add(`${feature}\twrong matrix anchor: ${sourceSuite}`);
    if (label.replace(/^\[E\] /, '').startsWith(`${feature.split(':')[1]}: `)) {
      mapped.add(feature);
      targets.add(label.slice(label.lastIndexOf(' → ') + 3));
    }
  }
  for (const key of features) if (!mapped.has(key)) errors.add(`${key}\tmissing implementation link`);
  for (const row of dispositions) {
    suites.add(row.test);
    targets.add(row.target);
  }
  for (const path of targets) if (!file(path) || !present(path)) errors.add(`${path}\tmissing implementation`);
  for (const path of suites) if (!present(path)) errors.add(`${path}\tmissing assigned test`);
  return [...errors];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, phase, option, requested, ...extra] = process.argv.slice(2);
  if (flag !== '--phase' || !['plan', 'release'].includes(phase) || extra.length ||
      (option !== undefined && (phase !== 'release' || option !== '--profile' || !['R', 'E'].includes(requested))))
    throw Error('Expected --phase plan|release [--profile R|E]');
  const profile = requested ?? 'R';
  const dir = phase === 'release' ? '/evidence/refref' : reports;
  const trees = inputs();
  let proof;
  if (phase === 'release') {
    const candidate = currentCandidate(dir);
    const decisions = decisionsFor(dir, candidate, profile);
    verifySourceEvidence(dir, candidate);
    proof = {profile, files: blobs('HEAD'), verify: evidenceFor(dir, candidate, decisions)};
  }
  const { reference, dispositions, features, required } = baseline();
  const map = proof ? load('port-map', dir) : dispositions;
  const parity = proof ? load('parity', dir) : reference;
  const errors = [...checkMap(map, trees, phase, proof), ...checkParity(parity, phase, proof),
    ...checkTraceability(trees, proof && (path => proof.files.has(path)))];
  if (features.size !== 318 || required.size !== reference.length || trees.paths.size !== 1376 || trees.conflicts.size !== 193) errors.push('Incomplete source inventory');
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    const scope = proof ? `release ${profile}` : phase;
    const cases = proof ? parity.filter(row => row.status === 'passed').length : parity.length;
    console.log(`${scope}: ${map.length} paths; ${features.size} features; ${cases} cases; ${trees.conflicts.size} conflicts`);
  }
}
