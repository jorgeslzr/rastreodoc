import { matchesReportDateRange, officeDateKey } from "./office-dates.mjs";

// Input is ordered by occurred_at then id. Pair before filtering by return date.
export function* closedCycles(events) {
  const open = new Map();
  for (const { document_id: id, status, occurred_at } of events) {
    if (!id) continue;
    const time = Date.parse(occurred_at);
    if (status === "ENVIADO" || status === "REENVIADO") {
      open.set(id, time);
    } else if (open.has(id) && ["EN_OFICINA", "AUTORIZADO", "RECHAZADO"].includes(status)) {
      const start = open.get(id);
      open.delete(id);
      const days = (time - start) / 86400000;
      if (Number.isFinite(days) && days >= 0) yield { id, status, start, end: time, days };
    }
  }
}

export function responseTimes(events) {
  const totals = new Map();
  for (const { id, days } of closedCycles(events)) {
    const total = totals.get(id) ?? { count: 0, days: 0 };
    total.count++;
    total.days += days;
    totals.set(id, total);
  }
  return totals;
}

function summarize(cycles) {
  if (!cycles.length) return { cycles, mean:null, median:null, max:null };
  const sorted = cycles.map(c=>c.days).sort((a,b)=>a-b);
  const n = sorted.length;
  return { cycles, mean: sorted.reduce((a,b)=>a+b,0)/n,
    median:(sorted[Math.floor((n-1)/2)]+sorted[Math.floor(n/2)])/2, max:sorted[n-1] };
}

export function agencyReport(documents, cycles, start, end, outcome) {
  const docs = new Map(documents.filter(d=>!d.archived_at).map(d=>[d.id,d]));
  const groups = new Map([...docs.values()].map(d=>[d.agencies.name,[]]));
  const all = [];
  for (const cycle of cycles) {
    const doc = docs.get(cycle.id);
    if (!doc || (outcome && outcome !== cycle.status) || !matchesReportDateRange(cycle.day,start,end)) continue;
    const entry = { ...cycle, doc };
    groups.get(doc.agencies.name).push(entry);
    all.push(entry);
  }
  const rows = [...groups].map(([name,list])=>({ name, ...summarize(list) }))
    .sort((a,b)=>(b.mean ?? -1)-(a.mean ?? -1) || a.name.localeCompare(b.name,"es"));
  return { rows, total:summarize(all) };
}

export function datedCycles(events) {
  return Array.from(closedCycles(events), cycle=>({...cycle,day:officeDateKey(cycle.end)}));
}
