import test from "node:test";
import assert from "node:assert/strict";
import { responseTimes } from "../lib/response-times.mjs";

const event = (id, status, day) => ({ document_id:id, status, occurred_at:new Date(day * 86400000).toISOString() });

test("separates documents, ignores open dispatches and counts each return once", () => {
  const result = responseTimes([
    event(1,"EN_OFICINA",0), event(1,"ENVIADO",1), event(2,"ENVIADO",2),
    event(1,"RECHAZADO",3), event(1,"EN_OFICINA",4), event(1,"REENVIADO",6),
    event(1,"AUTORIZADO",7.5), event(1,"REENVIADO",8),
  ]);
  assert.deepEqual([...result], [[1,{count:2,days:3.5}]]);
});

test("uses the latest dispatch and excludes invalid timestamps", () => {
  assert.deepEqual([...responseTimes([
    event(1,"ENVIADO",1), event(1,"REENVIADO",2), event(1,"EN_OFICINA",3),
    {document_id:2,status:"ENVIADO",occurred_at:"invalid"}, event(2,"AUTORIZADO",4),
  ])], [[1,{count:1,days:1}]]);
});

import { datedCycles, agencyReport } from "../lib/response-times.mjs";
const docs = [1,2,3,4].map(id=>({id,agencies:{name:String(id)},archived_at:id===4?"archived":null}));
const cycles = datedCycles([
  event(1,"ENVIADO",0),event(2,"ENVIADO",0),event(3,"ENVIADO",0),event(4,"ENVIADO",0),
  event(1,"RECHAZADO",1),event(4,"EN_OFICINA",1),event(1,"REENVIADO",2),
  event(1,"AUTORIZADO",5),event(2,"EN_OFICINA",8)
]);
test("Promedio ponderado por ciclos, mediana y máximo sin abiertos ni archivados",()=>{
  const {total,rows}=agencyReport(docs,cycles);
  assert.equal(total.mean,4);
  assert.equal(total.median,3);
  assert.equal(total.max,8);
  assert.deepEqual(rows.map(r=>r.mean),[8,2,null]);
  assert.equal(rows[1].median,2);
});
test("El periodo incluye salidas anteriores y usa la fecha de regreso en México",()=>{
  const {total}=agencyReport(docs,cycles,"1970-01-05","1970-01-05","AUTORIZADO");
  assert.equal(total.mean,3);
  assert.equal(total.cycles.length,1);
  assert.equal(agencyReport(docs,cycles,"1970-01-05","1970-01-05","RECHAZADO").total.mean,null);
});
test("Una respuesta inmediata no equivale a falta de datos",()=>{
  const same=datedCycles([event(1,"ENVIADO",1),event(1,"EN_OFICINA",1)]);
  assert.equal(agencyReport(docs,same).total.mean,0);
});
