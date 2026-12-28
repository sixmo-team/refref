// Local observations only. Never write the R/E overlay or an admission receipt.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { git } from "./integration-tree.mjs";
import { load, parseRows, register } from "./port-map.mjs";

const root = resolve(import.meta.dirname, "..");
const read = file => readFileSync(file, "utf8");
const suitePath = /^(?:[\w-]+\/)+[\w.-]+\.(?:test|node|spec)\.(?:mjs|tsx?)$/;

export function bind(cases, table) {
  const result = new Map();
  for (const { rows, tests, reason } of parseRows(table, ["rows", "tests", "reason"])) {
    for (const range of rows.split(",")) {
      const [, first, last = first] = /^(\d+)(?:-(\d+))?$/.exec(range) ?? [];
      if (!(first >= 2 && +last >= +first && last <= cases.length + 1 && reason.trim()))
        throw Error(`Invalid parity range ${range}`);
      for (let row = +first; row <= +last; row++) {
        if (result.has(row)) throw Error(`Duplicate parity row ${row}`);
        const item = cases[row - 2];
        const variants = new Map();
        const operator = new Set();
        const anchors = tests === "-" ? [] : tests.split(",").map(ref => {
          const [, path, line, count, vm] = /^([^:]+):([1-9]\d*)(?:\*([1-9]\d*))?(@vm)?$/.exec(ref) ?? [];
          const suite = path === "." ? item.targetSuite : path;
          if (!line || !suitePath.test(suite)) throw Error(`Invalid test: ${ref}`);
          const anchor = `${suite}:${line}`;
          if (count) variants.set(anchor, Number(count));
          if (vm) operator.add(anchor);
          return anchor;
        });
        if (new Set(anchors).size !== anchors.length) throw Error(`Duplicate test at row ${row}`);
        if (anchors.length && !anchors.some(a => a.startsWith(`${item.targetSuite}:`)))
          throw Error(`Missing primary suite at row ${row}`);
        result.set(row, { row, item, anchors, reason, variants, operator });
      }
    }
  }
  if (result.size !== cases.length) throw Error("Missing parity rows");
  return [...result.values()].sort((a, b) => a.row - b.row);
}

// A table-driven declaration may run many times. Keep all variants, including
// failures/skips. An observed declaration is NOT a per-assertion pass claim.
export function correlate(bindings, events) {
  const groups = new Map();
  for (const { suite, line, name, ok, runner } of events) {
    if (runner === "node" && ok === false) throw Error("Failed Node test run");
    if (!suitePath.test(suite) || !Number.isSafeInteger(line) || line < 1 || !name?.trim() || typeof ok !== "boolean")
      throw Error("Invalid test observation");
    const key = `${suite}:${line}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ name, ok });
  }
  const titles = new Map();
  for (const [key, group] of groups) titles.set(key, new Set(group.map(t => t.name)).size);
  return bindings.map(({ row, item, anchors, reason, variants, operator }) => {
    const unseen = anchors.filter(key => !groups.has(key));
    const state = item.case.startsWith("[E] ") ? "external" : !anchors.length ? "unbound" :
      anchors.some(key => groups.has(key) && (groups.get(key).some(t => !t.ok) ||
        groups.get(key).length !== titles.get(key) ||
        titles.get(key) !== (variants.get(key) ?? 1))) ? "incomplete" :
      unseen.some(key => !operator.has(key)) ? "missing" : unseen.length ? "operator" : "observed";
    return { row, id: register(item), feature: item.feature, source: item.sourceSuite, case: item.case,
      expected: item.expected, state, anchors, unseen, reason };
  });
}

// The first row per control is its original matrix entry. Subsequent
// historical cases and extensions count against that same control.
export function controlTable(cases, rows) {
  const lines = ["control\tsource\tmatrixRow\tcases\tobserved\toutstanding\tmatrixTests\timplementation"];
  for (const [feature, entries] of Map.groupBy(rows, r => r.feature)) {
    const first = entries[0];
    const missing = entries.filter(r => r.state !== "observed");
    lines.push([feature, cases[first.row - 2].sourceSuite, first.row, entries.length, entries.length - missing.length,
      missing.map(r => `${r.row}:${r.state}`).join(","), first.anchors.join(","),
      cases[first.row - 2].case.split(" → ").at(-1)].join("\t"));
  }
  return lines.join("\n") + "\n";
}

export function observations(kind, report) {
  const events = [];
  function record(file, line, name, ok) {
    if (!Number.isSafeInteger(line) || !name?.trim()) throw Error(`Missing test location or title in ${file}`);
    events.push({ suite: relative(root, resolve(root, file)), line, name, ok });
  }
  if (kind === "vitest") {
    if (report.success !== true) throw Error("Failed Vitest run");
    for (const file of report.testResults) for (const test of file.assertionResults)
      record(file.name, test.location?.line, test.fullName, test.status === "passed");
  } else if (kind === "playwright") {
    if (report.errors?.length) throw Error("Failed Playwright run");
    function visit(suite) {
      for (const child of suite.suites ?? []) visit(child);
      for (const spec of suite.specs ?? []) for (const test of spec.tests)
        record(resolve(root, report.config.rootDir, spec.file), spec.line, spec.title,
          test.status === "expected" && test.expectedStatus === "passed" && test.results?.length === 1 && test.results[0].status === "passed");
    }
    visit(report);
  } else throw Error("Unknown runner");
  return events;
}

// node --test --test-reporter=./scripts/local-parity.mjs --test-reporter-destination=.../unit.node.jsonl
export default async function* reporter(stream) {
  for await (const { type, data } of stream) {
    // Failed hooks and file-level errors need not have their own test location.
    if (type === "test:summary" && !data.success) yield JSON.stringify({ runner: "node", ok: false }) + "\n";
    if ((type === "test:pass" || type === "test:fail") && data.file && data.line && data.details.type === "test") {
      yield JSON.stringify({ suite: relative(root, data.file), line: data.line, name: data.name,
        ok: type === "test:pass" && !data.skip && !data.todo }) + "\n";
    }
  }
}

// Ordering within a run is nondeterministic. Multiplicity and location are not.
// The complete two-parent ancestry check belongs to integration-tree.mjs.
export function compareRerun(port, merge, parents) {
  if (parents.length !== 2 || parents[1] !== port.commit || port.commit === merge.commit || port.tree !== merge.tree)
    throw Error("Not a merge of the tested port tree");
  const inventory = events => events.map(({ suite, line, name, ok }) => {
    if (ok !== true) throw Error("Failed or skipped test");
    return JSON.stringify([suite, line, name]);
  }).sort();
  const first = inventory(port.events), second = inventory(merge.events);
  if (!first.length || first.length !== second.length || first.some((key, index) => key !== second[index]))
    throw Error("Test inventory differs from the port");
  return first.length;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , mode, dir, portDir, ...extra] = process.argv;
  if (!["start", "report", "check", "fingerprint"].includes(mode) ||
      (["start", "report"].includes(mode) !== !!dir) || (portDir && mode !== "report") || extra.length)
    throw Error("Expected start DIR | report DIR [PORT_DIR] | check | fingerprint");
  const [stamp, ...lines] = read(join(root, "docs/superpowers/reports/test-bindings.tsv")).split("\n");
  const table = lines.join("\n");
  const cases = load("parity");
  const bindings = bind(cases, table);
  const suites = new Set(bindings.flatMap(b => b.anchors.map(key => key.split(":")[0])));
  // Pin both sides. A moved test must not inherit another test's old line number.
  const hash = createHash("sha256").update(table);
  for (const item of cases) hash.update(register(item));
  for (const suite of [...suites].sort()) hash.update(suite + "\0").update(createHash("sha256").update(readFileSync(join(root, suite))).digest());
  const fingerprint = hash.digest("hex");
  if (mode === "fingerprint") { console.log(fingerprint); process.exit(0); }
  if (stamp !== fingerprint) throw Error("Review changed tests or bindings before recording observations");
  if (mode === "check") {
    console.log(JSON.stringify({ cases: cases.length, suites: suites.size, fingerprint }));
    process.exit(0);
  }
  if (git(root, "status", "--porcelain", "--untracked-files=all").length) throw Error("Candidate must be clean");
  const [commit, tree] = git(root, "rev-parse", "HEAD", "HEAD^{tree}").toString().trim().split("\n");
  const identity = JSON.stringify({ commit, tree, fingerprint });
  const manifest = join(dir, "candidate.json");
  if (mode === "start") {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(manifest, identity, { flag: "wx" });
  } else {
    if (read(manifest) !== identity) throw Error("Candidate changed during observation");
    const events = [];
    for (const file of readdirSync(dir).sort()) {
      const path = join(dir, file);
      if (file.endsWith(".node.jsonl")) events.push(...read(path).trimEnd().split("\n").map(line => JSON.parse(line)));
      const match = /\.(vitest|playwright)\.json$/.exec(file);
      if (match) events.push(...observations(match[1], JSON.parse(read(path))));
    }
    if (!events.length) throw Error("No test observations");
    const rows = correlate(bindings, events);
    const states = {};
    for (const { state } of rows) states[state] = (states[state] ?? 0) + 1;
    const summary = { commit, tree, states, tests: events.length, controls: new Set(rows.map(r => r.feature)).size };
    if (portDir) {
      const port = JSON.parse(read(join(portDir, "observations.json")));
      const parents = git(root, "show", "-s", "--format=%P", commit).toString().trim().split(" ");
      summary.rerun = compareRerun(port, { commit, tree, events }, parents);
      summary.port = port.commit;
    }
    writeFileSync(join(dir, "observations.json"), JSON.stringify({ ...summary, rows, events }), { flag: "wx" });
    writeFileSync(join(dir, "controls.tsv"), controlTable(cases, rows), { flag: "wx" });
    console.log(JSON.stringify(summary));
    if (states.unbound || states.missing || states.incomplete || events.some(e => !e.ok)) process.exitCode = 1;
  }
}
