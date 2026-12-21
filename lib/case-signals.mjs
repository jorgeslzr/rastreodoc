const priority = { LATE: 0, SOON: 1, UNSET: 2, ON_TIME: 3 };
const natural = new Intl.Collator("es-MX", { numeric: true });

// En oficina no hay plazo de seguimiento. Nunca debe contar como en tiempo.
function stateOf(doc) {
  return doc.due?.state ?? "UNSET";
}

function urgency(a, b) {
  return priority[stateOf(a)] - priority[stateOf(b)] ||
    (a.due?.left ?? 0) - (b.due?.left ?? 0);
}

export function comparePending(a, b) {
  return urgency(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function caseSignals(documents) {
  const cases = new Map();
  for (const doc of documents) {
    if (doc.archived_at || doc.status === "AUTORIZADO") continue;
    const number = doc.case_files.number;
    const state = stateOf(doc);
    const item = cases.get(number) ?? {
      number, state, pending: 0, late: 0, soon: 0, unset: 0, lead: doc,
    };
    item.pending++;
    if (state === "LATE") item.late++;
    if (state === "SOON") item.soon++;
    if (state === "UNSET") item.unset++;
    if (comparePending(doc, item.lead) < 0) {
      item.state = state;
      item.lead = doc;
    }
    cases.set(number, item);
  }
  return [...cases.values()].sort((a, b) =>
    urgency(a.lead, b.lead) || natural.compare(a.number, b.number) ||
    String(a.number).localeCompare(String(b.number), "es-MX"));
}
