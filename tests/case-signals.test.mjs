import test from "node:test";
import assert from "node:assert/strict";
import { caseSignals, comparePending } from "../lib/case-signals.mjs";
import { deadline } from "../lib/deadlines.mjs";

const now = Date.parse("2026-04-30T12:00:00Z");
function document(id, number, left, changes = {}) {
  const doc = {
    id, case_files: { number }, status: "ENVIADO",
    last_movement_at: new Date(now - (15 - left) * 86400000).toISOString(),
    ...changes,
  };
  return Object.freeze({ ...doc, due: deadline(doc, { sent_days: 15 }, now) });
}

test("Excluye expedientes cerrados, documentos autorizados y archivados", () => {
  const pending = document(1, "A", 5);
  const docs = ["A", "B"].flatMap(number => [
    document(2, number, -3, { status: "AUTORIZADO" }),
    document(3, number, -5, { archived_at: "2026-04-29" }),
  ]);
  assert.deepEqual(caseSignals(docs), []);
  assert.deepEqual(caseSignals([...docs, pending]), [
    { number: "A", state: "ON_TIME", pending: 1, late: 0, soon: 0, unset: 0, lead: pending },
  ]);
});

test("Cuenta todos los pendientes y elige el vencido más antiguo sin alterar documentos", () => {
  const lead = document(1, "A", -8);
  const docs = [document(2, "A", 3), document(3, "A", -2), document(4, "A", 4),
    document(5, "A", 0, { status: "EN_OFICINA" }), lead, document(6, "A", 0)];
  const [item] = caseSignals(Object.freeze(docs));
  assert.deepEqual(item, { number: "A", state: "LATE", pending: 6, late: 2, soon: 2, unset: 1, lead });
  assert.equal(item.lead, lead);
  assert.deepEqual([...docs].sort(comparePending).map(doc => doc.id), [1, 3, 6, 2, 5, 4]);
});

test("Sin fecha o en oficina prevalece sobre en plazo, pero no sobre por vencer", () => {
  const office = document(1, "A", 2, { status: "EN_OFICINA" });
  const missing = document(2, "A", 3, { last_movement_at: null });
  const docs = [document(3, "A", 4), office, missing];
  assert.deepEqual(caseSignals(docs), [
    { number: "A", state: "UNSET", pending: 3, late: 0, soon: 0, unset: 2, lead: office },
  ]);
  const today = document(4, "A", 0);
  const [item] = caseSignals([...docs, document(5, "A", 3), today]);
  assert.equal(item.state, "SOON");
  assert.equal(item.lead, today);
});

test("Ordena por estado, días restantes y número natural, con desempate estable por documento", () => {
  const docs = [document(8, "X10", 0), document(2, "X2", 0), document(3, "X3", -1),
    document(4, "X4", -2), document(5, "X5", 4), document(6, "X6", 3),
    document(7, "X7", 1, { status: "EN_OFICINA" }), document(1, "X10", 0)];
  const rows = caseSignals(docs);
  assert.deepEqual(rows.map(row => row.number), ["X4", "X3", "X2", "X10", "X6", "X7", "X5"]);
  assert.equal(rows[3].lead.id, 1);
  assert.deepEqual(caseSignals([...docs].reverse()), rows);
});
