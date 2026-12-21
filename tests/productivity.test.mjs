import { test } from "node:test";
import assert from "node:assert/strict";
import { activityIndex, productivity } from "../lib/productivity.mjs";
const docs = [
  { id:1, lawyer_id:"a", auxiliary_id:"x", status:"REENVIADO",due:{state:"LATE"} },
  { id:2, lawyer_id:"a", status:"AUTORIZADO" },
  { id:3, archived_at:"2026-12-01",status:"ENVIADO" },
  { id:4, status:"EN_OFICINA" }
];
const events = ["ENVIADO","REENVIADO","RECHAZADO"].map(status=>({document_id:1,status,occurred_at:"2026-12-02T05:59:59Z"}));
events.push({document_id:2,status:"AUTORIZADO",occurred_at:"2026-12-02T06:00:00Z"});
test("Fechas inclusivas de México y un conteo por documento e indicador",()=>{
  const first=activityIndex(events,"2026-12-01","2026-12-01");
  assert.deepEqual([...first.get(1)],["sent","rejected"]);
  assert.equal(first.has(2),false);
  assert.deepEqual([...activityIndex(events,"2026-12-02","").get(2)],["approved"]);
  assert.equal(activityIndex(events,"2026-12-02","2026-12-01").size,0);
});
test("Carga actual independiente del periodo, sin archivados, con personal sin actividad",()=>{
  const rows=productivity(docs,new Map(),true,[{id:"a",name:"Ana"},{id:"b",name:"Ana"}]);
  assert.equal(rows.length,3);
  assert.equal(rows[0].late.length,1);
  assert.equal(rows[0].pending.length,1);
  assert.equal(rows.find(row=>row.id==="b").pending.length,0);
  assert.deepEqual(rows.find(row=>row.id==="none").pending.map(d=>d.id),[4]);
});
test("Agrupación por auxiliar y autorizados sin asignación",()=>{
  const rows=productivity(docs,activityIndex(events,"",""),false,[{id:"x",name:"X"}]);
  assert.equal(rows[0].sent.length,1);
  assert.equal(rows[0].rejected.length,1);
  assert.deepEqual(rows[1].approved.map(d=>d.id),[2]);
});
