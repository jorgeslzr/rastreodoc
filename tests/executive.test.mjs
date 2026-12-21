import {test} from "node:test";
import assert from "node:assert/strict";
import {overview,monthly} from "../lib/executive.mjs";
const now = Date.parse("2026-03-31T12:00Z");
const doc = (number,days,status="ENVIADO")=>({id:number,case_files:{number},agencies:{name:"A"},status,last_movement_at:new Date(now-days*86400000).toISOString()});
test("Último movimiento de todo el expediente, límite inclusivo y exclusión de archivados",()=>{
  const rows=[{...doc(1,30),due:{state:"LATE"}},doc(1,2,"AUTORIZADO"),doc(2,30,"AUTORIZADO"),{...doc(3,15),due:{state:"SOON"}},{...doc(4,40),archived_at:"ayer"}];
  const result=overview(rows,now,15);
  assert.deepEqual([result.active,result.closed,result.tracked,result.due.LATE,result.idle.map(c=>c.number)],[2,1,2,1,[3]]);
  assert.equal(overview([],now,15).tracked,0);
});
test("Compara febrero con marzo en horario de oficina y cuenta reenvíos una sola vez",()=>{
  const events=["2026-03-01T05:59Z","2026-03-01T06:00Z","2026-03-02T06:00Z"].map(occurred_at=>({document_id:1,status:"REENVIADO",occurred_at}));
  const {prior,current}=monthly([doc(1,1)],events,now);
  assert.equal(prior.end,"2026-02-28");
  assert.equal(prior.totals.sent,1);
  assert.equal(current.totals.sent,1);
});
