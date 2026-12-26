import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
  'port-map': 'e9c990d3e43f5e11e786a957cf8609d7647f8d1855b54acf5396646294967951',
  parity: 'f97df085f9f3f5833aeebbc7c2a2cea1bec192a02257bade5023a44502de1732',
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
function currentCandidate() {
  const [commit, tree, ...parents] = git(['show', '-s', '--format=%H %T %P', 'HEAD']).trim().split(' ');
  if (parents.length === 2 && parents[0] === F) return {commit, tree, revision: 'I'};
  if (parents.length !== 1 || commit === U) throw Error('Not a port candidate or final integration merge');
  git(['merge-base', '--is-ancestor', U, commit]);
  return {commit, tree, revision: 'T'};
}

export function evidenceFor(dir, {tree, commit, revision}) {
  if (![tree, commit].every(id => /^[a-f0-9]{40}$/.test(id)) || !['T', 'I'].includes(revision))
    throw Error('Invalid candidate identity');
  const cache = new Map();
  return (row, digest) => {
    if (!dir || !/^[a-f0-9]{64}$/.test(digest)) return false;
    if (!cache.has(digest)) {
      const bytes = readFileSync(join(dir, `${digest}.json`));
      if (sha256(bytes) !== digest) return false;
      const proof = JSON.parse(bytes);
      if (proof.tree !== tree || proof.commit !== commit || proof.revision !== revision || proof.result !== 'passed' ||
          !Number.isSafeInteger(proof.matched) || proof.matched < 1 ||
          proof.isolated !== true || !Array.isArray(proof.cases)) return false;
      cache.set(digest, new Set(proof.cases));
    }
    return cache.get(digest).has(register(row));
  };
}

const scenarioKey = row => [row.feature, row.sourceSuite, row.case].join('\t');
const reference = load('parity');
const required = new Map(reference.map(r => [scenarioKey(r), register(r)]));
const features = new Set(reference.map(r => r.feature));
const dispositions = load('port-map');
const choices = new Map(dispositions.map(r => [r.path, register(r)]));

export function checkMap(rows, trees, phase, proof) {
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
  const unseen = new Map(required), errors = [];
  for (const row of rows) {
    const key = scenarioKey(row);
    if (unseen.get(key) !== register(row) || !row.expected?.trim() || !row.case?.trim() ||
        !file(row.targetSuite) || !plans.test(row.owner)) errors.push(`${key}\tunknown, duplicate or altered scenario`);
    if (phase === 'plan') {
      if (!['planned', 'blocked'].includes(row.status) || row.artifactDigest) errors.push(`${key}\tunverified status`);
    } else if (row.status !== 'passed' || !proof?.files.has(row.targetSuite) || !proof.verify(row, row.artifactDigest)) {
      errors.push(`${key}\tmissing candidate evidence`);
    }
    unseen.delete(key);
  }
  for (const key of unseen.keys()) errors.push(`${key}\tmissing scenario`);
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, phase] = process.argv.slice(2);
  if (flag !== '--phase' || !['plan', 'release'].includes(phase)) throw Error('Expected --phase plan|release');
  const dir = phase === 'release' ? '/evidence/refref' : reports;
  const trees = inputs();
  let proof;
  if (phase === 'release') {
    const candidate = currentCandidate();
    verifySourceEvidence(dir, candidate);
    proof = {files: blobs('HEAD'), verify: evidenceFor(dir, candidate)};
  }
  const map = proof ? load('port-map', dir) : dispositions;
  const parity = proof ? load('parity', dir) : reference;
  const errors = [...checkMap(map, trees, phase, proof), ...checkParity(parity, phase, proof)];
  if (features.size !== 318 || required.size !== reference.length || trees.paths.size !== 1376 || trees.conflicts.size !== 193) errors.push('Incomplete source inventory');
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else console.log(`${phase}: ${map.length} paths; ${features.size} features; ${parity.length} cases; ${trees.conflicts.size} conflicts`);
}
