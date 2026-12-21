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
