import { officeDateKey } from "./office-dates.mjs";
import { activityIndex } from "./productivity.mjs";
import { agencyReport, datedCycles } from "./response-times.mjs";

export function overview(documents, now, threshold) {
  const cases = new Map();
  const due = { LATE:0, SOON:0, ON_TIME:0 };
  for (const doc of documents) {
    if (doc.archived_at) continue;
    const number = doc.case_files.number;
    const item = cases.get(number) ?? { number, pending:0, last:-Infinity };
    if (doc.status !== "AUTORIZADO") item.pending++;
    item.last = Math.max(item.last, Date.parse(doc.last_movement_at));
    cases.set(number,item);
    if (Object.hasOwn(due,doc.due?.state)) due[doc.due.state]++;
  }
  const active = [...cases.values()].filter(c=>c.pending);
  const idle = active.filter(c=>Number.isFinite(c.last) && now-c.last >= threshold*86400000)
    .sort((a,b)=>a.last-b.last);
  const tracked = due.LATE+due.SOON+due.ON_TIME;
  return { active:active.length, closed:cases.size-active.length, idle, due, tracked };
}

export function monthly(documents, events, now) {
  const today = officeDateKey(now);
  const [year,month,day] = today.split("-").map(Number);
  const previous = new Date(Date.UTC(year,month-1,0));
  previous.setUTCDate(Math.min(day,previous.getUTCDate()));
  const start = today.slice(0,8)+"01";
  function period(end) {
    const index = activityIndex(events,end.slice(0,8)+"01",end);
    const totals = { sent:0, approved:0, rejected:0 };
    for (const doc of documents) {
      if (!doc.archived_at) for (const key of index.get(doc.id) || []) totals[key]++;
    }
    return { index, totals, end };
  }
  return { current:period(today), prior:period(previous.toISOString().slice(0,10)),
    agencies:agencyReport(documents,datedCycles(events),start,today).rows.filter(r=>r.cycles.length) };
}
