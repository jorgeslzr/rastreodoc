import { officeDateKey, matchesReportDateRange } from "./office-dates.mjs";

export const actions = {
  ALTA:"Alta de documento", ENVIADO:"Envío", REENVIADO:"Reingreso",
  AUTORIZADO:"Autorización", RECHAZADO:"Rechazo", EN_OFICINA:"Regreso a oficina",
};

export function activityEntries(events, profiles) {
  const names = new Map(profiles.map(p=>[p.id,p.username]));
  return events.map(event=>{
    const doc = event.documents;
    const actor = event.created_by || "unknown";
    const user = names.get(actor) || (event.created_by ? "Sin perfil · "+actor.slice(0,8) : "Sin autor registrado");
    // Initial movement and document share the same PostgreSQL timestamp, including microseconds.
    const initial = Boolean(doc?.created_at) && doc.created_at === event.occurred_at;
    const action = initial ? "ALTA" : event.status;
    return { ...event, actor, user, action, day:officeDateKey(event.occurred_at),
      number:doc?.case_files?.number || "", agency:doc?.agencies?.name || "",
      title:[doc?.document_types?.name,doc?.label].filter(Boolean).join(" — ") || "Documento sin descripción" };
  });
}

export function filterActivity(entries, {actor,action,start,end,query}) {
  const term = query?.trim().toLocaleLowerCase("es-MX");
  return entries.filter(row=>
    (!actor || actor===row.actor) && (!action || action===row.action)
    && matchesReportDateRange(row.day,start,end)
    && (!term || [row.number,row.receipt_number].some(value=>value?.toLocaleLowerCase("es-MX").includes(term))));
}
