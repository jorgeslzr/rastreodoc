import test from "node:test";
import assert from "node:assert/strict";
import { deadline } from "../lib/deadlines.mjs";
const doc = {status:"ENVIADO",last_movement_at:"2026-01-01T12:00:00Z",agencies:{name:"Registro Público"}};
const at = (days, changes={}, limits={}) => deadline({...doc,...changes},limits,Date.parse(doc.last_movement_at)+days*86400000);
test("Tres días de aviso y retraso desde el día posterior",()=>{
  assert.equal(at(26.99).state,"ON_TIME");
  assert.equal(at(27).state,"SOON");
  assert.equal(at(30.99).text,"Vence hoy");
  assert.equal(at(31).text,"1 día de retraso");
  assert.equal(at(32).category,"SENT_OVERDUE");
});
test("Reingreso, rechazo y plazos por dependencia",()=>{
  assert.equal(at(15,{status:"REENVIADO",agencies:{name:"Tesoreria"}}).left,0);
  assert.equal(at(6,{status:"RECHAZADO"}).category,"REJECTED_OVERDUE");
  assert.equal(at(6,{status:"RECHAZADO"},{rejected_days:10}).state,"ON_TIME");
  assert.equal(at(12,{}, {sent_days:10}).left,-2);
});
test("No inventa vencimientos sin regla, fecha o seguimiento activo",()=>{
  assert.equal(at(45,{agencies:{name:"Otro"}}).state,"UNSET");
  assert.equal(at(45,{last_movement_at:null}).state,"UNSET");
  for(const change of [{status:"AUTORIZADO"},{status:"EN_OFICINA"},{archived_at:"2026-02-05"}]) assert.equal(at(50,change),null);
});
