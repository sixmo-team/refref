import assert from "node:assert/strict";
import test from "node:test";
import reporter, { bind, observations, correlate, controlTable, compareRerun } from "./local-parity.mjs";

const suite = "apps/api/test/orders.test.ts";
const cases = ["book", "retry", "other tenant", "[E] real invoice"].map(name => ({
  feature: "feature:H02", case: name, targetSuite: suite, expected: name,
}));
const header = "rows\ttests\treason\n";
const links = "2-3\t.:8\tSame order ID on replay\n4\t.:12,.:13\tReject before writing\n5\t.:8\tProvider acceptance\n";

test("no credit from another test in the same suite, a skipped variant, or an incomplete multi-step result", () => {
  const bindings = bind(cases, header + links);
  const observed = (line, name, ok = true) => ({ suite, line, name, ok });
  const states = events => correlate(bindings, events).map(row => row.state);
  assert.deepEqual(states([observed(1, "book")]), ["missing", "missing", "missing", "external"]);
  assert.deepEqual(states([observed(8, "A"), observed(8, "B", false), observed(12, "tenant")]),
    ["incomplete", "incomplete", "missing", "external"]);
  assert.deepEqual(states([observed(8, "A"), observed(12, "denied"), observed(13, "no write")]),
    ["observed", "observed", "observed", "external"]);
  assert.deepEqual(correlate(bindings, [observed(13, "no write")])[2].unseen, [`${suite}:12`]);
});

test("running one filtered variant cannot stand in for the whole table", () => {
  const links = header + "2\t.:14*2\tBoth orderings\n";
  const bindings = bind(cases.slice(0, 1), links);
  const a = { suite, line: 14, name: "before", ok: true };
  const b = { ...a, name: "after" };
  assert.equal(correlate(bindings, [a])[0].state, "incomplete");
  assert.equal(correlate(bindings, [a, a])[0].state, "incomplete");
  assert.equal(correlate(bindings, [a, b, b])[0].state, "incomplete");
  assert.equal(correlate(bindings, [a, b])[0].state, "observed");
  const table = bind(cases.slice(0, 1), header + "2\t.:14*3\tAll indexed isolation cases\n");
  const variants = [0, 1, 2].map(i => ({ ...a, name: `[${i}] refused` }));
  assert.equal(correlate(table, variants)[0].state, "observed");
  const filtered = variants.slice(1);
  // Matching runs can both be incomplete.
  assert.equal(compareRerun({ commit: "T", tree: "same", events: filtered },
    { commit: "I", tree: "same", events: filtered }, ["F", "T"]), 2);
  assert.equal(correlate(table, filtered)[0].state, "incomplete");
});
test("an operator stand is never counted locally or allowed to hide a missing or failed local probe", () => {
  const cases = [{ feature: "selfhost:Z19", targetSuite: suite, case: "readiness" }];
  const bindings = bind(cases, header + "2\t.:14*2,.:20@vm\tNative and classic plus operator isolation\n");
  const one = { suite, line: 14, name: "U", ok: true };
  const both = [one, { ...one, name: "F" }];
  const state = events => correlate(bindings, events)[0].state;
  assert.equal(state([]), "missing");
  assert.equal(state([one]), "incomplete");
  assert.equal(state([...both, { ...one, ok: false }]), "incomplete");
  assert.equal(state(both), "operator");
  assert.equal(state([...both, { ...one, line: 20 }]), "observed");
  assert.throws(() => bind(cases, header + "2\tapps/test/other.test.ts:1\tNo primary suite\n"));
});

test("a moved, duplicated or lost row cannot silently change the matrix", () => {
  for (const bad of ["2", "1-3", "2-5", "2,2,3", "3-2", "2-3,6", "2.5", "2-3-"])
    assert.throws(() => bind(cases, header + links.replace("2-3", bad)));
  for (const bad of [".:0", "..:4", "../a.test.ts:1", "./a.test.ts:1", "*", ".:", "secret.json:3"])
    assert.throws(() => bind(cases, header + links.replace(".:8", bad)));
});

test("a control shows every outstanding row even if its primary example ran", () => {
  const matrix = cases.map(row => ({ ...row, sourceSuite: "matrix.md:40", case: `${row.case} → apps/api/orders.ts` }));
  const links = bind(matrix, header + "2\t.:8\tbook\n3\t.:9\tretry\n4\t-\tneeds a second tenant\n5\t.:8\toperator\n");
  const rows = correlate(links, [{ suite, line: 8, name: "book", ok: true }]);
  assert.equal(controlTable(matrix, rows).split("\n")[1],
    `feature:H02\tmatrix.md:40\t2\t4\t1\t3:missing,4:unbound,5:external\t${suite}:8\tapps/api/orders.ts`);
  assert.equal(rows[1].source, "matrix.md:40");
  assert.equal(rows[1].expected, "retry");
});
test("reports need actual test titles and locations; a successful file is not a case", () => {
  const vitest = assertionResults => observations("vitest", { success: true, testResults: [{ name: suite, assertionResults }] });
  assert.throws(() => vitest([{ status: "passed", fullName: "row" }]));
  assert.deepEqual(vitest([{ status: "passed", fullName: "retry", location: { line: 8 } }]),
    [{ suite, line: 8, name: "retry", ok: true }]);
  assert.throws(() => observations("vitest", { success: false }));
  const item = { file: "orders.spec.ts", line: 4, title: "payment", tests: [{ status: "skipped" }] };
  const [event] = observations("playwright", { config: { rootDir: "apps/e2e" }, suites: [{ suites: [{ specs: [item] }] }] });
  assert.deepEqual(event, { suite: "apps/e2e/orders.spec.ts", line: 4, name: "payment", ok: false });
});

test("the merge must rerun the same tests, not just match the count or an aggregate", () => {
  const events = ["first", "retry"].map(name => ({ suite, line: 8, name, ok: true }));
  const port = { commit: "port", tree: "same", events };
  const merge = { commit: "merge", tree: "same", events: events.toReversed() };
  assert.equal(compareRerun(port, merge, ["fork", "port"]), 2);
  assert.throws(() => compareRerun(port, merge, ["port", "fork"]));
  assert.throws(() => compareRerun(port, merge, ["fork", "port", "extra"]));
  for (const patch of [{ tree: "drift" }, { commit: "port" }, { events: events.slice(1) },
    { events: [events[0], events[0]] }, { events: [events[0], { ...events[1], line: 9 }] },
    { events: [events[0], { ...events[1], ok: false }] }])
    assert.throws(() => compareRerun(port, { ...merge, ...patch }, ["fork", "port"]));
});

test("one operator profile cannot satisfy fresh, from-B and from-F together", () => {
  assert.throws(() => bind(cases.slice(0, 1), header + "2\t.:20*3@vm,.:20@vm\tAmbiguous count\n"), /Duplicate test/);
  const bindings = bind(cases.slice(0, 1), header + "2\t.:20*3@vm\tAll installation profiles\n");
  const events = ["fresh", "from-B", "from-F"].map(name => ({ suite, line: 20, name, ok: true }));
  const state = input => correlate(bindings, input)[0].state;
  assert.equal(state([]), "operator");
  assert.equal(state(events.slice(0, 1)), "incomplete");
  assert.equal(state([...events.slice(0, 2), events[0]]), "incomplete");
  assert.equal(state(events), "observed");
});

test("global runner failures invalidate individual passes, including errors after the final test", async () => {
  const stream = [
    { type: "test:pass", data: { file: suite, line: 8, name: "book", details: { type: "test" } } },
    { type: "test:summary", data: { success: false } },
  ];
  const events = await Array.fromAsync(reporter(stream), entry => JSON.parse(entry));
  assert.throws(() => correlate(bind(cases, header + links), events), /Failed Node/);
  const passed = { status: "expected", expectedStatus: "passed", results: [{ status: "passed" }] };
  const item = { file: "orders.spec.ts", line: 4, title: "order", tests: [passed] };
  assert.throws(() => observations("playwright", { config: { rootDir: "apps/e2e" }, suites: [{ specs: [item] }],
    errors: [{ message: "teardown failed" }] }), /Failed Playwright/);
});
