import test from "node:test";
import assert from "node:assert/strict";
import { activityEntries, filterActivity } from "../lib/activity.mjs";

const created_at="2026-12-01T05:59:59.000001+00:00";
const documents={created_at,case_files:{number:"AB-12"},archived_at:"2026-12-04"};
const rows=activityEntries([
  {id:3,documents,status:"RECHAZADO",created_by:null,occurred_at:"2026-12-01T06:00:00Z"},
  {id:2,documents,status:"EN_OFICINA",created_by:"old",occurred_at:"2026-12-01T05:59:59.000002+00:00"},
  {id:1,documents,status:"EN_OFICINA",created_by:"a",occurred_at:created_at,receipt_number:"B-99"}
],[{id:"a",username:"Ana"}]);
test("Conserva actividad archivada y distingue el alta de un regreso",()=>{
  assert.deepEqual(rows.map(r=>r.action),["RECHAZADO","EN_OFICINA","ALTA"]);
  assert.equal(rows[2].user,"Ana");
});
test("Nunca atribuye registros sin autor a un perfil activo",()=>{
  assert.equal(rows[0].user,"Sin autor registrado");
  assert.equal(rows[1].user,"Sin perfil · old");
  assert.equal(filterActivity(rows,{actor:"a"}).length,1);
});
test("Combina fechas de México, usuario, acción, boleta y expediente",()=>{
  assert.deepEqual(filterActivity(rows,{actor:"a",action:"ALTA",query:" b-99 ",end:"2026-11-30"}),[rows[2]]);
  assert.deepEqual(filterActivity(rows,{start:"2026-12-01",query:"ab-12"}),[rows[0]]);
  assert.deepEqual(filterActivity(rows,{start:"2026-12-01",end:"2026-11-30"}),[]);
});
