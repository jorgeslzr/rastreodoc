// The query orders events by occurred_at and then id, oldest first.
// A new dispatch supersedes an unpaired one. Count each return only once.
export function responseTimes(events) {
  const open = new Map();
  const totals = new Map();
  for (const { document_id: id, status, occurred_at } of events) {
    const time = Date.parse(occurred_at);
    if (!id) continue;
    if (status === "ENVIADO" || status === "REENVIADO") {
      open.set(id, time);
    } else if (open.has(id) && ["EN_OFICINA", "AUTORIZADO", "RECHAZADO"].includes(status)) {
      const duration = time - open.get(id);
      open.delete(id);
      if (!Number.isFinite(duration) || duration < 0) continue;
      const total = totals.get(id) ?? { count: 0, days: 0 };
      total.count++;
      total.days += duration / 86400000;
      totals.set(id, total);
    }
  }
  return totals;
}
