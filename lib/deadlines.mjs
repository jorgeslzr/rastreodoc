export const labels = {
  ON_TIME: "En plazo", SOON: "Por vencer", LATE: "Vencidos",
  UNSET: "Sin plazo", SENT_OVERDUE: "Enviados vencidos", REJECTED_OVERDUE: "Rechazados vencidos",
};

export function defaultSent(name = "") {
  const key = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
  if (key.includes("REGISTRO")) return 30;
  if (key.includes("TESORERIA")) return 15;
  return null;
}

export function deadline(doc, agency, now) {
  const rejected = doc.status === "RECHAZADO";
  if (doc.archived_at || (!rejected && !["ENVIADO", "REENVIADO"].includes(doc.status))) return null;
  const limit = rejected ? agency?.rejected_days ?? 5 : agency?.sent_days ?? defaultSent(doc.agencies?.name);
  const start = Date.parse(doc.last_movement_at);
  if (!limit || !Number.isFinite(start)) return { state: "UNSET", text: limit ? "Sin fecha válida" : "Sin plazo" };
  const left = limit - Math.max(0, Math.floor((now - start) / 86400000));
  const days = Math.abs(left) + (Math.abs(left) === 1 ? " día" : " días");
  if (left < 0) return { state: "LATE", category: rejected ? "REJECTED_OVERDUE" : "SENT_OVERDUE",
    text: days + " de retraso", left };
  return { state: left <= 3 ? "SOON" : "ON_TIME", left,
    text: left === 0 ? "Vence hoy" : "Vence en " + days };
}
