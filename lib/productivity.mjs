import { officeDateKey, matchesReportDateRange } from "./office-dates.mjs";

export const metrics = {
  pending: "Pendientes", late: "Vencidos", sent: "Enviados", approved: "Autorizados", rejected: "Rechazados"
};
const actions = new Map([["ENVIADO","sent"],["REENVIADO","sent"],["AUTORIZADO","approved"],["RECHAZADO","rejected"]]);

export function activityIndex(events, start, end) {
  const index = new Map();
  for (const event of events) {
    const key = actions.get(event.status);
    if (!key) continue;
    const day = officeDateKey(event.occurred_at);
    if (!day || !matchesReportDateRange(day,start,end)) continue;
    if (!index.has(event.document_id)) index.set(event.document_id,new Set());
    index.get(event.document_id).add(key);
  }
  return index;
}

export function productivity(documents, index, byLawyer, roster) {
  const groups = new Map();
  function group(id, name) {
    if (!groups.has(id)) groups.set(id, { id, name, pending:[], late:[], sent:[], approved:[], rejected:[] });
    return groups.get(id);
  }
  for (const person of roster) group(person.id, person.name);
  for (const doc of documents) {
    if (doc.archived_at) continue;
    const id = byLawyer ? doc.lawyer_id : doc.auxiliary_id;
    const person = byLawyer ? doc.lawyers : doc.auxiliaries;
    const row = group(id || "none", id ? person?.name || "Fuera de catálogo" : "Sin asignar");
    if (doc.status !== "AUTORIZADO") row.pending.push(doc);
    if (doc.due?.state === "LATE") row.late.push(doc);
    for (const key of index.get(doc.id) || []) row[key].push(doc);
  }
  return [...groups.values()].sort((a,b) => b.late.length-a.late.length || b.pending.length-a.pending.length || a.name.localeCompare(b.name,"es"));
}
