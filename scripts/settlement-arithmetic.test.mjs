import assert from "node:assert/strict";
import test from "node:test";
import { adjustmentCandidate, cashBalance, postingOrder } from "../packages/referral/src/partner/adjustments.ts";

const scope = {
  productId: "shop", sourceNamespaceId: "source", programId: "first", customerExternalId: "buyer",
  resourceType: "invoice", orderId: "12", currency: "RUB",
};
const cash = Object.freeze({
  id: "c", participantId: "earner", currency: "RUB", originalMinor: 101n,
  type: "cash", status: "approved", disbursedAt: null,
});
const paid = Object.freeze({ ...scope, paidMinor: 1000n, policy: "proportional", commissions: Object.freeze([cash]) });
const account = { productId: "shop", participantId: "earner", currency: "RUB", reservedMinor: 0n, completedMinor: 101n };
const refund = Object.freeze({
  ...scope, externalOperationId: "r1", kind: "refund", amountMinor: 300n,
  occurredAt: "2026-03-01T12:00:00Z", evidenceId: "e1",
});
const loss = { ...refund, externalOperationId: "r2", kind: "dispute_loss", amountMinor: 200n, evidenceId: "e2" };
const restore = {
  ...loss, externalOperationId: "s", kind: "restoration", reversesExternalOperationId: "r2", evidenceId: "e3",
  occurredAt: "2026-02-01T00:00:00Z", // arrived last; never reorder by provider time
};
const applied = (fact, applicationSequence) => Object.freeze({ ...fact, applicationSequence, state: "applied" });
const history = Object.freeze([applied(refund, 1), applied(loss, 2)]);
const balance = (netMinor, overrides) => cashBalance({ ...account, ...overrides }, [{ ...cash, productId: "shop", netMinor }]);

test("partialThenRestore: append against the original paid amount, without repaying or rewriting completed cash", () => {
  const journal = [];
  const net = [101n];
  const deltas = [];
  for (const fact of [refund, loss, restore]) {
    const result = adjustmentCandidate(fact, paid, journal);
    assert.equal(result.state, "applied");
    assert.equal(result.duplicate, false);
    const { applicationSequence, originalPaidMinor, deltas: [delta] } = result.posting;
    assert.equal(applicationSequence, journal.length + 1);
    assert.equal(originalPaidMinor, 1000n);
    assert.equal(delta.previousTargetMinor, net.at(-1));
    net.push(delta.targetMinor);
    deltas.push(delta.deltaMinor);
    journal.push(applied(fact, applicationSequence));
    const retry = adjustmentCandidate({ ...fact, occurredAt: fact.occurredAt.replace("Z", ".000Z") }, paid, journal);
    assert.equal(retry.state, "applied");
    assert.equal(retry.duplicate, true);
    assert.equal(retry.posting, undefined);
  }
  assert.deepEqual(net, [101n, 71n, 51n, 71n]);
  assert.deepEqual(deltas, [-30n, -20n, 20n]);
  assert.equal(balance(net.at(-1)).availableMinor, -30n);
  assert.equal(balance(71n, { reservedMinor: 101n, completedMinor: 0n }).availableMinor, -30n);
  const full = adjustmentCandidate({ ...refund, kind: "cancellation", externalOperationId: "r3", amountMinor: 700n }, paid, journal);
  assert.equal(full.posting.remainingPaidMinor, 0n);
  assert.equal(full.posting.deltas[0].deltaMinor, -71n);
  assert.equal(balance(0n).availableMinor, -101n);
});

test("receiptOrder: restore a debit before testing the next refund, even when the restoration arrived first", () => {
  const first = { ...loss, amountMinor: 700n };
  const credit = { ...restore, amountMinor: 700n };
  const second = { ...refund, amountMinor: 600n };
  for (const queue of [[first, credit, second], [credit, first, second]]) {
    const posted = [];
    const amounts = [];
    for (const fact of postingOrder(queue)) {
      const { posting } = adjustmentCandidate(fact, paid, posted);
      amounts.push(posting.remainingPaidMinor);
      posted.push(applied(fact, posting.applicationSequence));
    }
    assert.deepEqual(amounts, [300n, 1000n, 400n]);
  }
  assert.deepEqual([...postingOrder([first, second, credit])], [first, second, credit]);
});

test("pending only until purchase and original debit are known; never replay a review as a payment", () => {
  assert.equal(adjustmentCandidate(refund, null, []).state, "pending");
  const pending = { ...refund, state: "pending" };
  assert.equal(adjustmentCandidate(refund, paid, [pending]).posting.deltas[0].targetMinor, 71n);
  assert.equal(adjustmentCandidate(restore, paid, []).state, "pending");
  assert.equal(adjustmentCandidate(restore, paid, [{ ...loss, state: "pending" }]).state, "pending");
  assert.equal(adjustmentCandidate(restore, paid, [{ ...loss, state: "review" }]).state, "review");
  const resumed = adjustmentCandidate(restore, paid, [{ ...restore, state: "pending" }, ...history]);
  assert.equal(resumed.posting.applicationSequence, 3);
  assert.equal(resumed.posting.deltas[0].deltaMinor, 20n);
  const reviewed = adjustmentCandidate(refund, paid, [{ ...refund, state: "review" }]);
  assert.equal(reviewed.state, "review");
  assert.equal(reviewed.posting, undefined);
});

test("absence of a purchase cannot turn an already disqualified reversal into pending work", () => {
  for (const patch of [{ orderId: "another" }, { currency: "USD" }, { customerExternalId: "other" },
    { resourceType: "order" }, { programId: "other" }, { kind: "restoration" }, { state: "review" }]) {
    const debit = { ...applied(loss, 1), ...patch };
    assert.deepEqual(adjustmentCandidate(restore, null, [debit]),
      { state: "review", reason: "invalid_reversal", duplicate: false });
  }
  for (const patch of [{ sourceNamespaceId: "other" }, { productId: "other" }])
    assert.deepEqual(adjustmentCandidate(restore, null, [{ ...applied(loss, 1), ...patch }]),
      { state: "pending", reason: "purchase_missing", duplicate: false });
  assert.deepEqual(adjustmentCandidate(restore, null, [applied(loss, 1), { ...loss, state: "pending" }]),
    { state: "review", reason: "invalid_history", duplicate: false });
});
test("a replay key is project + source + operation, not order, date, parties, money or evidence", () => {
  for (const changed of [
    { programId: "other" }, { orderId: "different" }, { customerExternalId: "other" }, { resourceType: "order" },
    { currency: "USD" }, { amountMinor: 201n }, { evidenceId: "other" }, { kind: "refund" },
    { occurredAt: "2026-03-01T12:00:00.001Z" },
  ]) assert.equal(adjustmentCandidate({ ...loss, ...changed }, paid, history).state, "conflict");
  assert.equal(adjustmentCandidate({ ...restore, reversesExternalOperationId: "r1" }, paid,
    [...history, applied(restore, 3)]).state, "conflict");
  for (const other of [{ productId: "other" }, { sourceNamespaceId: "other" }]) {
    const result = adjustmentCandidate(refund, paid, [applied({ ...refund, ...other }, 1)]);
    assert.equal(result.duplicate, false);
    assert.equal(result.posting.remainingPaidMinor, 700n);
  }
});

test("a stale pending row cannot produce a second debit if terminal evidence is also supplied", () => {
  const result = adjustmentCandidate(refund, paid, [{ ...refund, state: "pending" }, ...history]);
  assert.equal(result.posting, undefined);
  assert.equal(result.state, "review");
});

test("a terminal retry is independent of later debit review; ambiguous inputs cannot resume pending work", () => {
  const ambiguous = [{ ...loss, state: "pending" }, ...history];
  const retry = adjustmentCandidate(restore, paid, [...ambiguous, applied(restore, 3)]);
  assert.deepEqual(retry, { state: "applied", duplicate: true });
  const held = adjustmentCandidate(restore, paid, [...ambiguous, { ...restore, state: "pending" }]);
  assert.equal(held.state, "review");
  assert.equal(held.duplicate, true);
  assert.equal(held.posting, undefined);
});

test("a restored debit leaves the next independent debit room but is itself exhausted", () => {
  const restored = [...history, applied(restore, 3)];
  const next = { ...refund, externalOperationId: "r3", amountMinor: 700n };
  const full = [...restored, applied(next, 4)];
  const repeated = { ...restore, externalOperationId: "s2" };
  assert.equal(adjustmentCandidate(repeated, paid, full).state, "review");
  const release = adjustmentCandidate({ ...repeated, reversesExternalOperationId: "r3", amountMinor: 700n }, paid, full);
  assert.equal(release.posting.deltas[0].targetMinor, 71n);
  assert.equal(release.posting.deltas[0].deltaMinor, 71n);
});

test("restorations cannot consume another debit's headroom, exceed cumulative debit, or reverse a restoration", () => {
  const partial = { ...restore, amountMinor: 120n };
  const after = [...history, applied(partial, 3)];
  const second = { ...restore, externalOperationId: "s2", amountMinor: 80n };
  assert.equal(adjustmentCandidate(second, paid, after).posting.remainingPaidMinor, 700n);
  for (const change of [{ amountMinor: 81n }, { reversesExternalOperationId: "s" }, { reversesExternalOperationId: "s2" }]) {
    const result = adjustmentCandidate({ ...second, ...change }, paid, after);
    assert.equal(result.state, "review");
    assert.equal(result.posting, undefined);
  }
  for (const change of [{ currency: "EUR" }, { orderId: "other" }, { resourceType: "order" }, { customerExternalId: "other" }])
    assert.equal(adjustmentCandidate(restore, paid, [applied({ ...loss, ...change }, 1)]).state, "review");
});

test("no postings on over-refund, zero settlement, incomplete history, mismatched lineage or unagreed fixed policy", () => {
  for (const purchase of [
    { ...paid, paidMinor: 0n }, { ...paid, paidMinor: 299n }, { ...paid, policy: null },
    { ...paid, programId: "different" }, { ...paid, currency: "EUR" }, { ...paid, sourceNamespaceId: "other" },
    { ...paid, commissions: [{ ...cash, currency: "USD" }] }, { ...paid, commissions: [cash, cash] },
  ]) {
    const result = adjustmentCandidate(refund, purchase, []);
    assert.equal(result.state, "review");
    assert.equal(result.posting, undefined);
  }
  for (const rows of [[history[1]], [history[1], history[0]], [history[0], applied(refund, 2)],
    [applied(restore, 1)], [applied({ ...refund, amountMinor: 1001n }, 1)]])
    assert.equal(adjustmentCandidate({ ...loss, externalOperationId: "new" }, paid, rows).state, "review");
  assert.equal(adjustmentCandidate({ ...loss, amountMinor: 701n }, paid, [history[0]]).state, "review");
});

test("immutable cash outcomes: track each positive commission but never re-credit disbursed, pending or rejected cash", () => {
  const rows = [cash, { ...cash, id: "two", originalMinor: 5n }, { ...cash, id: "discount", type: "discount" },
    { ...cash, id: "legacy", originalMinor: -50n }, { ...cash, id: "zero", originalMinor: 0n },
    { ...cash, id: "paid", status: "disbursed" }, { ...cash, id: "dated", disbursedAt: new Date(0) },
    { ...cash, id: "waiting", status: "pending_disbursal" }, { ...cash, id: "denied", status: "rejected" }];
  const result = adjustmentCandidate(refund, { ...paid, commissions: rows.map(Object.freeze) }, []);
  assert.deepEqual(result.posting.deltas.map(d => [d.commissionId, d.deltaMinor, d.eligibleDeltaMinor]), [
    ["c", -30n, -30n], ["two", -1n, -1n], ["paid", -30n, 0n], ["dated", -30n, 0n],
    ["waiting", -30n, 0n], ["denied", -30n, 0n],
  ]);
  const earned = { ...cash, productId: "shop", netMinor: 1000n };
  const excluded = [...rows.slice(5), { type: "discount" }, { currency: "GBP" }, { participantId: "other" }, { productId: "other" }];
  assert.deepEqual(cashBalance({ ...account, reservedMinor: 200n, completedMinor: 300n }, [
    earned, { ...earned, netMinor: -50n }, ...excluded.map(row => ({ ...earned, ...row })),
  ]), { eligibleMinor: 950n, reservedMinor: 200n, completedMinor: 300n, availableMinor: 450n });
  assert.equal(balance(9223372036854775807n).availableMinor, 9223372036854775706n);
});

test("split payments telescope to the nearest minor unit, ties up, including PostgreSQL-bigint products", () => {
  for (const total of [2n, 3n, 10n, 37n, 9007199254740993n, 9223372036854775807n]) {
    for (const originalMinor of [1n, 3n, 101n, 9999999999n, total - 1n]) {
      const purchase = { ...paid, paidMinor: total, commissions: [{ ...cash, originalMinor }] };
      const journal = [];
      let net = originalMinor;
      let remaining = total;
      const step = total / 17n || 1n;
      while (remaining > 0n) {
        const amountMinor = remaining < step ? remaining : step;
        const fact = { ...refund, externalOperationId: String(journal.length), amountMinor };
        const { posting } = adjustmentCandidate(fact, purchase, journal);
        journal.push(applied(fact, posting.applicationSequence));
        remaining -= amountMinor;
        net += posting.deltas[0].deltaMinor;
        const exact = originalMinor * remaining;
        const nearest = exact / total + (exact % total * 2n >= total ? 1n : 0n);
        assert.equal(net, nearest);
        assert.equal(posting.remainingPaidMinor, remaining);
      }
      assert.equal(net, 0n);
    }
  }
});
