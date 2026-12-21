"use client";

import { actions, activityEntries, filterActivity } from "@/lib/activity.mjs";
import { overview, monthly } from "@/lib/executive.mjs";
import { comparePending } from "@/lib/case-signals.mjs";
import CaseSignals, { CaseSignalSummary } from "./components/case-signals";
import { activityIndex, metrics, productivity } from "@/lib/productivity.mjs";
import { deadline, defaultSent, labels as deadlineLabels } from "@/lib/deadlines.mjs";
import { useEffect, useMemo, useRef, useState } from "react";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/client";
import SectionErrorBoundary from "./section-error-boundary";
import { BrandHeader } from "./components/brand";
import Icon, { ActionButton } from "./components/ui";
import { responseTimes, agencyReport, datedCycles } from "@/lib/response-times.mjs";
import WorkspaceShell from "./components/workspace-shell";
import DocumentDeletionDialog from "./components/document-deletion-dialog";
import { refreshAfterSave, scanLookupMessage } from "@/lib/operation-feedback.mjs";
import { createDocumentOperationClient, documentOperationArguments } from "@/lib/document-operations.mjs";
import { createDocumentCreationClient } from "@/lib/document-creation.mjs";
import { createCaseFileCreationClient } from "@/lib/case-file-creation.mjs";
import { createDocumentDeletionClient } from "@/lib/document-deletion.mjs";
import { findCatalogRecord, indexReportMovements } from "@/lib/office-lookups.mjs";
import { buildQrPrintHtml, createQrImageCache, preloadQrLibrary } from "@/lib/qr-labels.mjs";
import { authErrorMessage, createSessionRecovery, withAuthDeadline } from "@/lib/auth-recovery.mjs";
import { formatOfficeDateTime, matchesReportDateRange, officeDateKey, reportDateRangeError } from "@/lib/office-dates.mjs";
import { OfficeAccessError, requireOfficeProfile } from "@/lib/office-access.mjs";
import { dataLoadErrorMessage, loadCompleteData } from "@/lib/data-loading.mjs";

const supabase = createClient();
const DEFAULT_DOCUMENT_TYPES = [
  "CERTIFICADO", "AVISO PREVENTIVO", "ESCRITURA", "ACTA", "ISAI",
  "INFORME TEST. REGISTRO", "INFORME TEST. ARCHIVO", "FIRMA CANCELACION INFONAVIT", "OTROS",
];
const DEFAULT_AGENCIES = [
  "REGISTRO PÚBLICO", "TESORERÍA MUNICIPAL", "ARCHIVO GENERAL DE NOTARÍAS", "INFONAVIT",
];
const USER_DOMAIN = "usuarios.rastreadoc.mx";
const SUPABASE_PAGE_SIZE = 1000;
const DATABASE_STORAGE_LIMIT_BYTES = (Number(process.env.NEXT_PUBLIC_DATABASE_STORAGE_LIMIT_MB) || 500) * 1024 ** 2;
const ROLE_LABELS = {
  admin: "Administrador",
  supervisor: "Supervisor",
  empleado: "Empleado",
  consulta: "Consulta",
};
const DOCUMENT_SELECT = "id, qr_token, label, lawyer_id, auxiliary_id, folio_forma, municipality, cadastral_file_number, deed_entries, status, last_movement_at, archived_at, case_files(number), document_types(name), agencies(name)";
const LEGACY_DOCUMENT_SELECT = "id, qr_token, label, status, last_movement_at, archived_at, case_files(number), document_types(name), agencies(name)";
const REPORT_MOVEMENT_SELECT = "receipt_number, documents!inner(id)";

const DOCUMENT_AGENCY_MAP = {
  PREVENTIVO: "REGISTRO PÚBLICO",
  PREVEVENTIVO: "REGISTRO PÚBLICO",
  CERTIFICADO: "REGISTRO PÚBLICO",
  ESCRITURA: "REGISTRO PÚBLICO",
  ACTA: "REGISTRO PÚBLICO",
  "INFORME TEST. REGISTRO": "REGISTRO PÚBLICO",
  "AVISO PREVENTIVO": "REGISTRO PÚBLICO",
  ISAI: "TESORERÍA MUNICIPAL",
  "INFORME TEST. ARCHIVO": "ARCHIVO GENERAL DE NOTARÍAS",
  "FIRMA CANCELACION INFONAVIT": "INFONAVIT",
  "FIRMA CANCELACIÓN INFONAVIT": "INFONAVIT",
};

async function fetchAllPages(buildQuery, signal) {
  const rows = [];

  for (let from = 0; ; from += SUPABASE_PAGE_SIZE) {
    if (signal?.aborted) throw signal.reason;
    const query = buildQuery(from, from + SUPABASE_PAGE_SIZE - 1);
    const { data, error } = await (signal ? query.abortSignal(signal) : query);
    if (error) return { data: null, error };
    if (!Array.isArray(data)) return { data: null, error: new Error("Incomplete page response.") };
    const page = data;
    rows.push(...page);
    if (page.length < SUPABASE_PAGE_SIZE) return { data: rows, error: null };
  }
}

function fetchReportMovements(signal) {
  return fetchAllPages((from, to) => supabase
    .from("movements")
    .select(REPORT_MOVEMENT_SELECT)
    .not("receipt_number", "is", null)
    .is("documents.archived_at", null)
    .order("occurred_at", { ascending: false })
    .order("id", { ascending: false })
    .range(from, to), signal);
}

async function fetchDocuments(archived = false, signal) {
  const buildQuery = (select, from, to) => {
    let query = supabase
      .from("documents")
      .select(select);

    // Supabase's filters do not share the same signature: `is` receives two
    // arguments while `not` receives three. Keep the calls explicit so active
    // documents use `archived_at=is.null`, not the invalid `is.is` filter.
    query = archived
      ? query.not("archived_at", "is", null)
      : query.is("archived_at", null);

    return query
      .order(archived ? "archived_at" : "created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, to);
  };

  const result = await fetchAllPages((from, to) => buildQuery(DOCUMENT_SELECT, from, to), signal);
  if (!result.error) return result;
  if (signal?.aborted || !["42703", "PGRST204"].includes(result.error.code)) return result;

  // Keep existing records visible while PostgREST refreshes its schema cache or
  // when the optional deed/catalog migration has not reached this environment.
  // New fields remain empty, but a missing column must never blank the dashboard.
  const fallback = await fetchAllPages((from, to) => buildQuery(LEGACY_DOCUMENT_SELECT, from, to), signal);
  if (fallback.error) return fallback;

  return {
    data: fallback.data.map((document) => ({
      ...document,
      lawyer_id: null,
      auxiliary_id: null,
      folio_forma: null,
      municipality: null,
      cadastral_file_number: null,
      deed_entries: [],
    })),
    error: null,
  };
}

async function fetchCaseFiles(signal) {
  const fetchWithSelect = (select) => fetchAllPages((from, to) => supabase
    .from("case_files")
    .select(select)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(from, to), signal);
  return fetchWithSelect("id, number");
}

function usernameToEmail(username) {
  const cleanUsername = username.trim().toLocaleLowerCase("es-MX").replace(/\s+/g, "_");
  return cleanUsername.includes("@") ? cleanUsername : `${cleanUsername}@${USER_DOMAIN}`;
}

function formatDocumentName(document) {
  const label = document.label?.trim();
  return label ? `${document.document_types.name} — ${label}` : document.document_types.name;
}

function isIsaiDocument(document) {
  return document?.document_types?.name?.trim().toLocaleUpperCase("es-MX") === "ISAI";
}

function isDeedType(typeName) {
  return typeName?.trim().toLocaleUpperCase("es-MX") === "ESCRITURA";
}

const emptyDeedEntry = () => ({ folio_forma: "", municipality: "", cadastral_file_number: "" });

function documentDeedEntries(document) {
  if (Array.isArray(document?.deed_entries) && document.deed_entries.length > 0) return document.deed_entries;
  if (document?.folio_forma || document?.municipality || document?.cadastral_file_number) {
    return [{ folio_forma: document.folio_forma ?? "", municipality: document.municipality ?? "", cadastral_file_number: document.cadastral_file_number ?? "" }];
  }
  return [];
}

function searchText(value) {
  return String(value ?? "").trim().toLocaleLowerCase("es-MX")
    .normalize("NFD").replace(/[\u0301\u0308]/g, "").normalize("NFC");
}

function searchDetails(item, receipts) {
  return [
    ["Abogado", item.lawyers?.name],
    ["Auxiliar", item.auxiliaries?.name],
    ...documentDeedEntries(item).flatMap(entry => [
      ["Folio forma", entry?.folio_forma],
      ["Municipio", entry?.municipality],
      ["Expediente catastral", entry?.cadastral_file_number],
    ]),
    ...(receipts ?? []).map(number => ["Boleta", number]),
  ];
}

function deedColumn(document, field) {
  return documentDeedEntries(document).map((entry) => entry[field]).filter(Boolean).join("; ");
}

function formatStorageSize(bytes) {
  if (!Number.isFinite(bytes)) return "No disponible";
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function storageLevel(percentage) {
  if (percentage >= 90) return { className: "critical", message: "Espacio casi agotado. Libera espacio o amplía la capacidad." };
  if (percentage >= 75) return { className: "warning", message: "El almacenamiento comienza a llenarse. Conviene revisarlo." };
  return { className: "healthy", message: "El almacenamiento tiene espacio suficiente." };
}

function formatStatus(status) {
  if (status === "EN_OFICINA") return "LISTO PARA ENVIAR";
  if (status === "REENVIADO") return "REINGRESADO";
  return status.replaceAll("_", " ");
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]);
}

function formatTimeOutside(date, currentTime) {
  const totalHours = Math.max(0, Math.floor((currentTime - new Date(date).getTime()) / 3600000));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days === 0) return `${hours} ${hours === 1 ? "hora" : "horas"}`;
  return `${days} ${days === 1 ? "día" : "días"}, ${hours} ${hours === 1 ? "hora" : "horas"}`;
}

function elapsedDays(date, currentTime) {
  return Math.max(0, Math.floor((currentTime - new Date(date).getTime()) / 86400000));
}

function statusTimeLabel(status) {
  if (status === "EN_OFICINA") return "Listo para enviar desde hace";
  if (status === "RECHAZADO") return "Rechazado desde hace";
  if (isOutsideOffice(status)) return "Fuera de la oficina";
  return "En el estatus actual desde hace";
}

function sortByElapsedTime(items, direction, getDate, currentTime) {
  if (!direction) return items;
  const multiplier = direction === "desc" ? -1 : 1;
  return [...items].sort((first, second) => (
    elapsedDays(getDate(first), currentTime) - elapsedDays(getDate(second), currentTime)
  ) * multiplier);
}

function isOutsideOffice(status) {
  return ["ENVIADO", "REENVIADO"].includes(status);
}

function DeadlineBadge({ item }) {
  const due = item?.due;
  return due ? <small className="due-tag" data-due={due.state}>{due.text}</small> : null;
}

function DeadlineSettings({ agencies, setAgencies }) {
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  async function save(event, agency) {
    event.preventDefault();
    if (saving) return;
    const fields = new FormData(event.currentTarget);
    const limits = { sent_days: Number(fields.get("sent")) || null, rejected_days: Number(fields.get("rejected")) || null };
    const shared = "sent_days" in agency && "rejected_days" in agency;
    setSaving(true);
    setNotice("");
    try {
      if (shared) {
        const { error } = await supabase.from("agencies").update(limits).eq("id",agency.id).select("id").single().abortSignal(AbortSignal.timeout(15000));
        if (error) throw error;
      }
      setAgencies(list => list.map(a => a.id === agency.id ? { ...a, ...(shared ? limits : { trial: limits }) } : a));
      setNotice(agency.name + (shared ? " · Plazos guardados. Los demás equipos los verán al actualizar datos." : " · Prueba aplicada hasta la próxima actualización de datos."));
    } catch {
      setNotice("No se confirmó el cambio. Actualiza los datos antes de volver a intentar.");
    } finally {
      setSaving(false);
    }
  }
  return <details className="due-settings">
    <summary>Plazos de seguimiento por dependencia</summary>
    <p>Días completos desde el último movimiento. El aviso comienza tres días antes. Deja el campo vacío para volver al valor indicado.</p>
    {agencies.some(a => !("sent_days" in a)) && <p>Los botones «Probar» solo cambian esta vista. Para compartir los plazos se requiere la actualización de la base de datos.</p>}
    {agencies.map(a => <form key={a.id} onSubmit={event => save(event,a)}>
      <strong>{a.name}</strong>
      <label>Envíos y reingresos<input name="sent" type="number" min="1" max="3650" placeholder={defaultSent(a.name) ?? "Sin plazo"} defaultValue={a.trial?.sent_days ?? a.sent_days ?? ""}/></label>
      <label>Rechazos<input name="rejected" type="number" min="1" max="3650" placeholder="5" defaultValue={a.trial?.rejected_days ?? a.rejected_days ?? ""}/></label>
      <button disabled={saving}>{"sent_days" in a ? "Guardar" : "Probar"}</button>
    </form>)}
    <p aria-live="polite">{notice}</p>
  </details>;
}


function isObsoleteAgencyName(name) {
  const upperName = name.trim().toLocaleUpperCase("es-MX");
  return upperName.startsWith("RESISTO PUBLICO")
    || upperName.startsWith("RESISTO PÚBLICO")
    || upperName.startsWith("REGISTRÓ PUBLICO")
    || upperName.startsWith("REGISTRÓ PÚBLICO");
}

function normalizeScannedToken(value) {
  const cleanValue = value.trim();
  const uuid = cleanValue.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuid) return uuid[0].toLowerCase();

  // Algunos lectores configurados con un teclado distinto sustituyen los dos
  // puntos y guiones del QR (por ejemplo, "RDOC:" puede llegar como "RDOCÑ").
  // Después del prefijo solo esperamos los 32 caracteres hexadecimales del UUID,
  // así que podemos reconstruirlo sin depender de esos signos del teclado.
  const prefixPosition = cleanValue.toUpperCase().indexOf("RDOC");
  const tokenPart = prefixPosition >= 0 ? cleanValue.slice(prefixPosition + 4) : cleanValue;
  const compactUuid = tokenPart.replace(/[^0-9a-f]/gi, "").toLowerCase();

  if (compactUuid.length === 32) {
    return `${compactUuid.slice(0, 8)}-${compactUuid.slice(8, 12)}-${compactUuid.slice(12, 16)}-${compactUuid.slice(16, 20)}-${compactUuid.slice(20)}`;
  }

  return tokenPart.trim();
}

const blankActivity = { actor:"", action:"", start:"", end:"", query:"" };

function ActivityReport({profiles}) {
  const [events,setEvents] = useState(null);
  const [attempt,setAttempt] = useState(0);
  const [filters,setFilters] = useState(blankActivity);
  const [page,setPage] = useState(0);
  const top = useRef(null);
  useEffect(()=>{
    const controller = new AbortController();
    loadCompleteData([signal => fetchAllPages((from,to)=>supabase.from("movements")
      .select("id,document_id,created_by,occurred_at,status,receipt_number,rejection_reason,notes,documents!inner(created_at,archived_at,label,case_files(number),document_types(name),agencies(name))")
      .order("occurred_at",{ascending:false}).order("id",{ascending:false}).range(from,to),signal)
    ],{signal:controller.signal}).then(([data])=>{
      if (!controller.signal.aborted) setEvents(data);
    }).catch(()=>{ if (!controller.signal.aborted) setEvents(false); });
    return ()=>controller.abort();
  },[attempt]);
  const entries = useMemo(()=>activityEntries(events || [],profiles),[events,profiles]);
  const people = useMemo(()=>{
    const names = new Map(profiles.map(p=>[p.id,p.username]));
    for (const row of entries) names.set(row.actor,row.user);
    return [...names].sort((a,b)=>a[1].localeCompare(b[1],"es"));
  },[entries,profiles]);
  const error = reportDateRangeError(filters.start,filters.end);
  const rows = useMemo(()=>filterActivity(entries,filters),[entries,filters]);
  const size = 25;
  function change(key) {
    return { value:filters[key], onChange:e=>{ setFilters({...filters,[key]:e.target.value}); setPage(0); } };
  }
  function refresh() {
    setEvents(null);
    setPage(0);
    setAttempt(n=>n+1);
  }
  function download() {
    const lines = [["Movimiento","Fecha y hora CDMX","Usuario","Acción","Expediente","Documento actual","Dependencia","Boleta","Motivo","Observaciones","Archivado actualmente"],
      ...rows.map(r=>[r.id,formatOfficeDateTime(r.occurred_at),r.user,actions[r.action] || r.action,r.number,r.title,r.agency,
        r.receipt_number || "",r.rejection_reason || "",r.notes || "",r.documents.archived_at?"Sí":"No"])];
    downloadCsv(lines,"bitacora-"+officeDateKey(Date.now())+".csv");
  }
  return <section className="team-report activity" aria-label="Bitácora por usuario">
    <h2>Bitácora de actividad por usuario</h2>
    <p>Altas y cambios de estado registrados, incluidos los documentos archivados. Horario de Ciudad de México. Se muestran los nombres actuales de usuarios y documentos.</p>
    <div className="activity-filters">
      <label>Usuario<select {...change("actor")}><option value="">Todos los usuarios</option>{people.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
      <label>Acción<select {...change("action")}><option value="">Todas las acciones</option>{Object.entries(actions).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
      <label>Desde<input type="date" {...change("start")}/></label>
      <label>Hasta<input type="date" {...change("end")}/></label>
      <label>Expediente o boleta<input type="search" placeholder="Buscar número" {...change("query")}/></label>
    </div>
    <div className="activity-tools">
      <button className="secondary" onClick={()=>{setFilters(blankActivity);setPage(0);}}>Limpiar filtros</button>
      <button className="secondary" disabled={events===null} onClick={refresh}>{events===false?"Reintentar":"Actualizar bitácora"}</button>
      <button onClick={download} disabled={!rows.length || Boolean(error)}>Descargar CSV</button>
    </div>
    {error ? <p role="alert">{error}</p> : events===null ? <p role="status">Consultando movimientos…</p> : events===false ?
      <p role="alert">No se pudo consultar el historial completo. Vuelve a intentarlo.</p> :
      !rows.length ? <p className="empty-state">No hay movimientos con estos filtros.</p> : <>
      <p ref={top} tabIndex={-1} aria-live="polite">Mostrando {page*size+1}–{Math.min(rows.length,(page+1)*size)} de <b>{rows.length} {rows.length===1?"movimiento":"movimientos"}</b> · Más recientes primero</p>
      {rows.slice(page*size,(page+1)*size).map(r=><details key={r.id} className="activity-entry">
        <summary>
          <span><strong>{r.user}</strong><small>{formatOfficeDateTime(r.occurred_at)}</small></span>
          <span className="activity-action" data-status={r.status}>{actions[r.action] || r.action}</span>
          <span><strong>Exp. {r.number || "—"}</strong>{r.documents.archived_at && " · Archivado"}<small>{r.title}</small></span>
          <span aria-hidden="true">⌄</span>
        </summary>
        <dl>{[["Movimiento",r.id],["Dependencia",r.agency],["Boleta",r.receipt_number],["Motivo de rechazo",r.rejection_reason],["Observaciones",r.notes]].map(([label,value])=>
          <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>)}</dl>
      </details>)}
      {rows.length>size && <div className="activity-tools">
        <button disabled={!page} onClick={()=>{setPage(page-1);top.current.focus();}}>Anterior</button>
        <span>{page+1} / {Math.ceil(rows.length/size)}</span>
        <button disabled={(page+1)*size>=rows.length} onClick={()=>{setPage(page+1);top.current.focus();}}>Siguiente</button>
      </div>}
    </>}
  </section>;
}

function Executive({ documents, lawyers, auxiliaries, openCase, currentTime, navigate }) {
  const [threshold,setThreshold] = useState(15);
  const [legal,setLegal] = useState(true);
  const [limit,setLimit] = useState(5);
  const { events,retry } = useMovementHistory();
  const { active,closed,idle,due,tracked } = overview(documents,currentTime,threshold);
  const report = useMemo(()=>events && monthly(documents,events,currentTime),[documents,events,currentTime]);
  const staff = report && productivity(documents,report.current.index,legal,legal ? lawyers : auxiliaries)
    .filter(row=>row.sent.length || row.approved.length || row.rejected.length)
    .sort((a,b)=>b.approved.length-a.approved.length || b.sent.length-a.sent.length);
  const inTime = tracked-due.LATE;
  const date = day=>day.split("-").reverse().join("/");
  return <section className="team-report executive" aria-label="Dashboard ejecutivo">
    <h2>Dashboard ejecutivo</h2>
    <p>{date(officeDateKey(currentTime))} · Ciudad de México · Solo expedientes con documentos sin archivar</p>
    <div className="exec-stats">
      {[[active,"Expedientes activos","Con pendientes"],[closed,"Concluidos","Todo autorizado"],
        [due.LATE,"Documentos vencidos","Fuera de plazo"],[due.SOON,"Por vencer","Hoy o en 1 a 3 días"]].map(([n,title,hint])=>
        <div key={title}><span>{title}</span><strong>{n.toLocaleString("es-MX")}</strong><small>{hint}</small></div>)}
    </div>
    <CaseSignals documents={documents} openCase={openCase} documentName={formatDocumentName} />
    <div className="exec-grid">
      <article>
        <h3>Cumplimiento de plazos</h3>
        <strong className="exec-rate">{tracked ? (100*inTime/tracked).toFixed(1)+" %" : "—"}</strong>
        {tracked ? <><progress aria-label="Seguimientos en plazo" value={inTime} max={tracked}/>
          <p>{inTime} de {tracked} documentos con plazo vigente o vencido siguen a tiempo. Incluye los que están por vencer.</p></> :
          <p>Sin documentos con plazo evaluable.</p>}
        <button className="secondary" onClick={()=>navigate("docs")}>Consultar documentos</button>
      </article>
      <article>
        <h3>Sin movimiento · {idle.length}</h3>
        <label>Último movimiento hace al menos <select value={threshold} onChange={e=>{setThreshold(Number(e.target.value));setLimit(5);}}>
          {[7,15,30].map(n=><option key={n} value={n}>{n} días</option>)}</select></label>
        {!idle.length && <p>Sin expedientes activos en este rango.</p>}
        {idle.slice(0,limit).map(c=><button className="exec-line" key={c.number} onClick={()=>openCase(c.number)}>
          <span>Exp. {c.number}</span><b>{elapsedDays(c.last,currentTime)} días ›</b></button>)}
        {idle.length>limit && <button className="secondary" onClick={()=>setLimit(limit+10)}>Ver más</button>}
      </article>
    </div>
    {events===null ? <p role="status">Cargando movimientos…</p> : events===false ?
      <p role="alert">No se pudo cargar el historial. <button onClick={retry}>Reintentar</button></p> :
      <div className="exec-grid">
        <article>
          <h3>Comparativa mensual</h3>
          <p>Documentos únicos por indicador desde el día 1 de cada mes.</p>
          <div className="exec-line"><span>Hasta el</span><b>{date(report.prior.end)}</b><b>{date(report.current.end)}</b></div>
          {Object.keys(report.current.totals).map(key=><div className="exec-line" key={key}>
            <span>{metrics[key]}</span><b>{report.prior.totals[key]}</b><b>{report.current.totals[key]}</b></div>)}
        </article>
        <article>
          <h3>Respuesta por dependencia</h3>
          <p>Mayor tiempo promedio primero · Respuestas de este mes</p>
          {report.agencies.slice(0,5).map(r=><div className="exec-line" key={r.name}><span>{r.name} ({r.cycles.length})</span><b>{durationLabel(r.mean)}</b></div>)}
          {!report.agencies.length && <p>Sin ciclos cerrados este mes.</p>}
          <button className="secondary" onClick={()=>navigate("times")}>Ver tiempos de respuesta</button>
        </article>
        <article className="exec-team">
          <h3>Productividad del mes</h3>
          <p>Hasta cinco responsables con actividad, por autorizaciones y luego por envíos. Se usa la asignación actual.</p>
          <div className="team-switch">{["Abogados","Auxiliares"].map((s,i)=><button key={s} aria-pressed={legal===!i} onClick={()=>setLegal(!i)}>{s}</button>)}</div>
          {staff.length ? <><div className="exec-line"><span>Responsable</span><b>Enviados</b><b>Autorizados</b></div>
          {staff.slice(0,5).map(row=><div className="exec-line" key={row.id}><span>{row.name}</span><b>{row.sent.length}</b><b>{row.approved.length}</b></div>)}</> : <p>Sin actividad este mes.</p>}
          <button className="secondary" onClick={()=>navigate("team")}>Ver productividad completa</button>
        </article>
      </div>}
  </section>;
}

function ReportViews({ children, allowed, ...props }) {
  const [view, setView] = useState("docs");
  return <>
    <div className="team-switch report-views" role="group" aria-label="Vista del reporte">
      <button aria-pressed={view==="docs"} onClick={() => setView("docs")}>Documentos</button>
      {allowed && <button aria-pressed={view==="executive"} onClick={()=>setView("executive")}>Ejecutivo</button>}
      {allowed && <button aria-pressed={view==="team"} onClick={() => setView("team")}>Productividad</button>}
      {allowed && <button aria-pressed={view==="activity"} onClick={()=>setView("activity")}>Bitácora</button>}
      <button aria-pressed={view==="times"} onClick={() => setView("times")}>Tiempos de respuesta</button>
    </div>
    {allowed && view==="executive" ? <Executive {...props} navigate={setView}/> : allowed && view==="activity" ? <ActivityReport profiles={props.profiles}/> : view==="times" ? <AgencyTimes {...props}/> : allowed && view==="team" ? <TeamReport {...props}/> : children}
  </>;
}

const outcomes = { EN_OFICINA:"Recepción en oficina", AUTORIZADO:"Autorización", RECHAZADO:"Rechazo" };
function durationLabel(days) {
  if (days == null) return "—";
  if (days > 0 && days < 1/1440) return "< 1 min";
  if (days < 1/24) return Math.round(days*1440)+" min";
  if (days < 1) return Number((days*24).toFixed(1))+" h";
  const value = Number(days.toFixed(2));
  return value + (value === 1 ? " día" : " días");
}

function AgencyTimes({ documents, openCase }) {
  const { events, retry } = useMovementHistory();
  const [start,setStart] = useState("");
  const [end,setEnd] = useState("");
  const [outcome,setOutcome] = useState("");
  const [selected,setSelected] = useState(null);
  const detail = useRef(null);
  useEffect(()=>{ if (selected) detail.current?.focus(); },[selected]);
  const cycles = useMemo(()=>datedCycles(events || []),[events]);
  const {rows,total} = useMemo(()=>agencyReport(documents,cycles,start,end,outcome),[documents,cycles,start,end,outcome]);
  const error = reportDateRangeError(start,end);
  const chosen = rows.find(row=>row.name===selected);
  const peak = rows[0]?.mean || 1;
  function download() {
    const lines = [["Dependencia","Desde","Hasta","Respuesta","Ciclos","Promedio (días)","Mediana (días)","Máximo (días)"]];
    for (const row of [...rows,total]) {
      lines.push([row.name ?? "General",start,end,outcomes[outcome] || "Todas",row.cycles.length,
        ...[row.mean,row.median,row.max].map(n=>n==null?"":Number(n.toFixed(5)))]);
    }
    downloadCsv(lines,"tiempos-por-dependencia-"+officeDateKey(Date.now())+".csv");
  }
  return <section className="team-report agency-times" aria-label="Tiempos por dependencia">
    <h2>Tiempos de respuesta por dependencia</h2>
    <p>Del envío o reingreso a la primera respuesta registrada. Se cuentan días naturales de 24 horas, incluidos fines de semana. Se excluyen documentos archivados y envíos abiertos.</p>
    <div className="team-controls" onChange={()=>setSelected(null)}>
      <label>Desde<input type="date" value={start} onChange={e=>setStart(e.target.value)}/></label>
      <label>Hasta<input type="date" value={end} onChange={e=>setEnd(e.target.value)}/></label>
      <label>Respuesta<select value={outcome} onChange={e=>setOutcome(e.target.value)}>
        <option value="">Todas</option>{Object.entries(outcomes).map(([key,name])=><option key={key} value={key}>{name}</option>)}
      </select></label>
      <button disabled={Boolean(error) || !total.cycles.length} onClick={download}>Descargar CSV</button>
    </div>
    <p>Las fechas corresponden a la respuesta en horario de Ciudad de México. Sin fechas se incluye todo el historial.</p>
    {error ? <p role="alert">{error}</p> : events===null ? <p role="status">Calculando tiempos…</p> : events===false ?
      <p role="alert">No se pudo cargar el historial completo. <button onClick={retry}>Reintentar</button></p> :
      !total.cycles.length ? <p className="empty-state">Sin respuestas registradas para estos filtros.</p> : <>
      <div className="time-overview">
        <div>Promedio general<strong>{durationLabel(total.mean)}</strong></div>
        <div>Mediana<strong>{durationLabel(total.median)}</strong></div>
        <div>Ciclos cerrados<strong>{total.cycles.length}</strong></div>
      </div>
      <p>Cada ciclo pesa igual en el promedio. Selecciona una dependencia para consultar sus envíos y respuestas.</p>
      {rows.map(row=><button className="time-row" key={row.name} disabled={!row.cycles.length}
        aria-expanded={selected===row.name} onClick={()=>setSelected(selected===row.name?null:row.name)}>
        <span><strong>{row.name}</strong><small>{row.cycles.length ? row.cycles.length+(row.cycles.length===1?" ciclo":" ciclos") : "Sin ciclos cerrados"}</small></span>
        <span>Promedio <b>{durationLabel(row.mean)}</b><i aria-hidden="true" style={{width:100*row.mean/peak+"%"}}/></span>
        <span>Mediana <b>{durationLabel(row.median)}</b></span>
        <span>Máximo <b>{durationLabel(row.max)}</b></span>
      </button>)}
      {chosen && <div className="team-details" ref={detail} tabIndex={-1}>
        <h3>{chosen.name} · {chosen.cycles.length} {chosen.cycles.length===1?"ciclo":"ciclos"}</h3>
        <button className="secondary" onClick={()=>setSelected(null)}>Cerrar detalle</button>
        <div className="cycle-list">{[...chosen.cycles].reverse().map((cycle,i)=>
          <button className="team-doc" key={i} onClick={()=>openCase(cycle.doc.case_files.number)}>
            <span>Exp. {cycle.doc.case_files.number} · {formatDocumentName(cycle.doc)}</span>
            <span>Salida · {formatOfficeDateTime(cycle.start)}<br/>{outcomes[cycle.status]} · {formatOfficeDateTime(cycle.end)}</span>
            <strong>{durationLabel(cycle.days)}</strong>
          </button>)}</div>
      </div>}
    </>}
  </section>;
}

function downloadCsv(lines,filename) {
    const csv = lines.map(line => line.map(cell => {
      const value = String(cell).replace(/^([\s]*[=+@-])/, "'$1").replaceAll('"','""');
      return '"'+value+'"';
    }).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob(["\ufeff",csv],{type:"text/csv;charset=utf-8"}));
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),1000);
  }

function useMovementHistory() {
  const [events, setEvents] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    loadCompleteData([signal => fetchAllPages((from,to) => supabase.from("movements")
      .select("id, document_id, status, occurred_at, documents!inner(archived_at)")
      .is("documents.archived_at",null).order("occurred_at").order("id").range(from,to),signal)
    ], { signal: controller.signal }).then(([data]) => {
      if (!controller.signal.aborted) setEvents(data);
    }).catch(() => {
      if (!controller.signal.aborted) setEvents(false);
    });
    return () => controller.abort();
  }, [attempt]);
  return { events, retry: () => { setEvents(null); setAttempt(a=>a+1); } };
}

function TeamReport({ documents, lawyers, auxiliaries, openCase }) {
  const [today] = useState(() => officeDateKey(Date.now()));
  const [start, setStart] = useState(today.slice(0,8)+"01");
  const [end, setEnd] = useState(today);
  const [byLawyer, setByLawyer] = useState(true);
  const [selection, setSelection] = useState(null);
  const detail = useRef(null);
  useEffect(() => { if (selection) detail.current?.focus(); }, [selection]);
  const { events, retry } = useMovementHistory();
  const index = useMemo(() => activityIndex(events || [],start,end),[events,start,end]);
  const rows = productivity(documents,index,byLawyer,byLawyer ? lawyers : auxiliaries);
  const error = reportDateRangeError(start,end);
  const keys = Object.keys(metrics);
  const selected = rows.find(row => row.id === selection?.id);
  const totals = keys.map(key => rows.reduce((sum,row) => sum + row[key].length,0));
  const role = byLawyer ? "Abogado" : "Auxiliar";
  function download() {
    const lines = [[role,"Desde","Hasta",...Object.values(metrics)],...rows.map(row =>
      [row.name,start,end,...keys.map(key => row[key].length)]),["Total",start,end,...totals]];
    downloadCsv(lines,"productividad-"+role.toLowerCase()+"-"+today+".csv");
  }
  return <section className="team-report" aria-label="Productividad">
    <h2>Productividad por responsable</h2>
    <p>Los pendientes y vencidos reflejan la carga actual. Las fechas solo filtran envíos, autorizaciones y rechazos de documentos sin archivar.</p>
    <div className="team-controls">
      <div className="team-switch" role="group" aria-label="Agrupar por">
        {[true,false].map(value => <button key={String(value)} aria-pressed={value===byLawyer} onClick={() => {setByLawyer(value); setSelection(null);}}>{value ? "Abogados" : "Auxiliares"}</button>)}
      </div>
      <label>Desde<input type="date" value={start} onChange={e=>{setStart(e.target.value);setSelection(null);}}/></label>
      <label>Hasta<input type="date" value={end} onChange={e=>{setEnd(e.target.value);setSelection(null);}}/></label>
      <button disabled={!events || Boolean(error)} onClick={download}>Descargar CSV</button>
    </div>
    {error ? <p role="alert">{error}</p> : events === null ? <p role="status">Consultando movimientos…</p> : events === false ?
      <p role="alert">No se pudo cargar el historial completo. <button onClick={retry}>Reintentar</button></p> : <>
      <p>Se usa la asignación actual. Cada documento cuenta una vez por indicador, incluso si se reenvió. Los vencidos forman parte de los pendientes. Horario de Ciudad de México.</p>
      <div className="team-scroll">
        <table><thead><tr><th rowSpan={2}>{role}</th><th colSpan={2}>Carga actual</th><th colSpan={3}>Actividad del periodo</th></tr>
          <tr>{keys.map(key=><th key={key}>{metrics[key]}</th>)}</tr></thead>
          <tbody>{rows.map(row => <tr key={row.id}><th scope="row">{row.name}</th>
            {keys.map(key => <td key={key}>{row[key].length ? <button className={key} aria-pressed={selected===row && selection.key===key}
              aria-label={row.name+" · "+metrics[key]+" "+row[key].length}
              onClick={()=>setSelection({id:row.id,key})}>{row[key].length}</button> : 0}</td>)}
          </tr>)}</tbody>
          <tfoot><tr><th>Total</th>{totals.map((n,i)=><td key={keys[i]}>{n}</td>)}</tr></tfoot>
        </table>
      </div>
      {selected ? <div className="team-details" ref={detail} tabIndex={-1}><h3>{selected.name} · {metrics[selection.key]} ({selected[selection.key].length})</h3>
        <button className="secondary" onClick={()=>setSelection(null)}>Cerrar detalle</button>
        {selected[selection.key].map(doc => <button key={doc.id} className="team-doc" onClick={()=>openCase(doc.case_files.number)}>
          <span>Exp. {doc.case_files.number} · {formatDocumentName(doc)}</span>
          <span>Actual · {formatStatus(doc.status)}</span><DeadlineBadge item={doc}/>
        </button>)}</div> : <p>Selecciona una cifra para consultar sus documentos y abrir el expediente.</p>}
    </>}
  </section>;
}

function ReportSummary({ rows, onAgency, onAlert, alert }) {
  const [attempt, setAttempt] = useState(0);
  const [history, setHistory] = useState(null);
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    loadCompleteData([signal => fetchAllPages((from, to) => supabase.from("movements")
      .select("id, document_id, status, occurred_at, documents!inner(archived_at)")
      .is("documents.archived_at", null)
      .order("occurred_at").order("id").range(from, to), signal)
    ], { signal: controller.signal }).then(([events]) => {
      if (!controller.signal.aborted) setHistory({ attempt, totals: responseTimes(events) });
    }).catch(() => {
      if (!controller.signal.aborted) setHistory({ attempt, error: true });
    });
    return () => controller.abort();
  }, [attempt]);

  const loading = attempt > 0 && history?.attempt !== attempt;
  const groups = new Map();
  let sent = 0, rejected = 0, outside = 0;
  for (const { documents: item } of rows) {
    const name = item.agencies.name;
    const group = groups.get(name) ?? { name, count: 0, outside: 0, late: 0, days: 0, returns: 0 };
    group.count++;
    if (isOutsideOffice(item.status)) {
      group.outside++;
      outside++;
    }
    const category = item.due?.category;
    if (category) group.late++;
    if (category === "SENT_OVERDUE") sent++;
    if (category === "REJECTED_OVERDUE") rejected++;
    const times = history?.totals?.get(item.id);
    if (times) {
      group.days += times.days;
      group.returns += times.count;
    }
    groups.set(name, group);
  }
  const ordered = [...groups.values()].sort((a,b) => b.late - a.late || b.outside - a.outside || a.name.localeCompare(b.name, "es"));
  const peak = ordered.reduce((max, row) => Math.max(max, row.count), 1);
  const daysLabel = new Intl.NumberFormat("es-MX", {
    style: "unit", unit: "day", unitDisplay: "long", maximumFractionDigits: 1,
  });
  return <section className="report-insights" aria-label="Resumen de resultados">
    <div className="report-counts">
      <div><strong>{outside}</strong>Fuera de oficina</div>
      {[[sent,"Enviados vencidos","SENT_OVERDUE"],[rejected,"Rechazados vencidos","REJECTED_OVERDUE"]].map(([value,label,key]) =>
        <button key={key} aria-pressed={alert === key} disabled={!value && alert !== key}
          onClick={() => onAlert(alert === key ? "" : key)}><strong>{value}</strong>{label}</button>)}
    </div>
    <div className="response-heading">
      <h3>Seguimiento por dependencia</h3>
      <button className="secondary" disabled={loading || !rows.length} onClick={() => setAttempt(value => value + 1)}>
        {loading ? "Calculando…" : history?.error ? "Reintentar cálculo" : history ? "Actualizar tiempos" : "Calcular tiempos de respuesta"}
      </button>
    </div>
    {history?.error && !loading && <p role="alert">No se pudo consultar el historial. Los conteos siguen disponibles.</p>}
    {ordered.length > 0 && <div className="agency-list">
      {ordered.map(group => <button key={group.name} className="agency-line" onClick={() => onAgency(group.name)}>
        <span><b>{group.name}</b><i aria-hidden="true" style={{width:group.count / peak * 100 + "%"}} /></span>
        <span>{group.count} {group.count === 1 ? "documento" : "documentos"}</span>
        <span>{group.outside} fuera</span>
        <span className={group.late ? "case-late" : ""}>{group.late} {group.late === 1 ? "vencido" : "vencidos"}</span>
        {history?.totals && !loading && <span>{group.returns ? <><b>{daysLabel.format(group.days / group.returns)}</b> · {group.returns} {group.returns === 1 ? "ciclo" : "ciclos"}</> : "Sin ciclos cerrados"}</span>}
      </button>)}
    </div>}
    <p>Selecciona una dependencia para filtrar el detalle. Las fechas filtran por último movimiento.</p>
    {history?.totals && !loading && <p>Promedio en días naturales entre envío o reingreso y la primera recepción en oficina, autorización o rechazo registrado. Incluye todos los ciclos cerrados de los documentos filtrados, incluso anteriores al periodo.</p>}
  </section>;
}

function CaseTimeline({ documents }) {
  const [result, setResult] = useState(null);
  const ids = documents.map(item => item.id).join(",");
  useEffect(() => {
    const controller = new AbortController();
    const keys = ids.split(",").filter(Boolean);
    const loaders = [];
    for (let start = 0; start < keys.length; start += 40) {
      const batch = keys.slice(start, start + 40);
      loaders.push(signal => fetchAllPages((from, to) => supabase.from("movements")
        .select("id, document_id, status, occurred_at, receipt_number, rejection_reason, notes")
        .in("document_id", batch).order("occurred_at", { ascending: false })
        .order("id", { ascending: false }).range(from, to), signal));
    }
    loadCompleteData(loaders, { signal: controller.signal }).then(groups => {
      if (!controller.signal.aborted) setResult({ rows: groups.flat().sort((a,b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at)) });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ error: true });
    });
    return () => controller.abort();
  }, [ids]);
  if (!result) return <p role="status">Cargando movimientos…</p>;
  if (result.error) return <p role="alert">No se pudieron cargar los movimientos.</p>;
  if (!result.rows.length) return <p>Sin movimientos registrados.</p>;
  const byId = new Map(documents.map(item => [item.id, item]));
  return <ol className="timeline case-timeline">{result.rows.map(move => {
    const item = byId.get(move.document_id);
    if (!item) return null;
    return <li key={move.id}>
      <span>{formatOfficeDateTime(move.occurred_at)}</span>
      <strong className="document-status" data-status={move.status}>{formatStatus(move.status)}</strong>
      <p><b>{formatDocumentName(item)}</b> · {item.agencies.name}</p>
      {move.receipt_number && <p>Boleta {move.receipt_number}</p>}
      {move.rejection_reason && <p>Motivo del rechazo · {move.rejection_reason}</p>}
      {move.notes && <p>{move.notes}</p>}
    </li>;
  })}</ol>;
}

function CaseContents({ documents, children }) {
  const [view, setView] = useState("all");
  const [attempt, setAttempt] = useState(0);
  const pending = documents.filter(item => item.status !== "AUTORIZADO").sort(comparePending);
  return <>
    <div className="case-views" role="group" aria-label="Vista del expediente">
      {[["all", "Documentos", documents.length], ["pending", "Pendientes", pending.length], ["history", "Movimientos"]].map(([key,label,count]) =>
        <button key={key} aria-label={count == null ? label : label + " " + count} aria-pressed={view === key} onClick={() => setView(key)}>{label}{count != null && <span>{count}</span>}</button>)}
    </div>
    {view === "history" ? <>
      <div className="case-info">Historial de documentos activos<button className="secondary" onClick={() => setAttempt(value => value + 1)}>Actualizar historial</button></div>
      <CaseTimeline key={attempt} documents={documents} />
    </> : <>
      {view === "pending" && <p className="case-info">{pending.length ? "Documentos sin autorizar, con los vencidos primero." : "No hay documentos pendientes de autorización."}</p>}
      {children(view === "pending" ? pending : documents, view)}
    </>}
  </>;
}

export default function HomePage({ initialView = "panel" } = {}) {
  const [session, setSession] = useState(null);
  const sessionUserId = session?.user?.id;
  const sessionEmail = session?.user?.email;
  const [loadingSession, setLoadingSession] = useState(true);
  const [authMessage, setAuthMessage] = useState(null);
  const [sessionRecoveryError, setSessionRecoveryError] = useState(null);
  const [dataLoad, setDataLoad] = useState(null);
  const [dataLoadAttempt, setDataLoadAttempt] = useState(0);
  const sessionRecoveryRef = useRef(null);
  const signInInFlight = useRef(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [number, setNumber] = useState("");
  const [caseFiles, setCaseFiles] = useState([]);
  const [caseSearch, setCaseSearch] = useState("");
  const [documentType, setDocumentType] = useState("");
  const [documentLabel, setDocumentLabel] = useState("");
  const [deedEntries, setDeedEntries] = useState(() => [emptyDeedEntry()]);
  const [lawyerId, setLawyerId] = useState("");
  const [auxiliaryId, setAuxiliaryId] = useState("");
  const [agency, setAgency] = useState("");
  const [documentTypes, setDocumentTypes] = useState([]);
  const [agencies, setAgencies] = useState([]);
  const [lawyers, setLawyers] = useState([]);
  const [auxiliaries, setAuxiliaries] = useState([]);
  const [municipalities, setMunicipalities] = useState([]);
  const [newDocumentTypeName, setNewDocumentTypeName] = useState("");
  const [newAgencyName, setNewAgencyName] = useState("");
  const [newLawyerName, setNewLawyerName] = useState("");
  const [newAuxiliaryName, setNewAuxiliaryName] = useState("");
  const [newMunicipalityName, setNewMunicipalityName] = useState("");
  const [sourceDocuments, setDocuments] = useState([]);
  const [archivedDocuments, setArchivedDocuments] = useState([]);
  const [qrPreview, setQrPreview] = useState(null);
  const [qrTask, setQrTask] = useState(null);
  const qrWorkInFlight = useRef(false);
  const lastLabelWindow = useRef(null);
  const [qrImages] = useState(() => createQrImageCache());
  const [recentCreation, setRecentCreation] = useState(null);
  const lastCreatedDocument = recentCreation && recentCreation.userId === sessionUserId ? recentCreation.document : null;
  const [selectedQrIds, setSelectedQrIds] = useState([]);
  const [scanToken, setScanToken] = useState("");
  const [scannedDocument, setScannedDocument] = useState(null);
  const [rejectionReason, setRejectionReason] = useState("");
  const [movementNotes, setMovementNotes] = useState("");
  const [receiptNumber, setReceiptNumber] = useState("");
  const [individualSend, setIndividualSend] = useState(false);
  const [receiptRequired, setReceiptRequired] = useState(false);
  const [editPreview, setEditPreview] = useState(null);
  const [correctedStatus, setCorrectedStatus] = useState("");
  const [correctedDocumentLabel, setCorrectedDocumentLabel] = useState("");
  const [correctionNote, setCorrectionNote] = useState("");
  const [searchAgency, setSearchAgency] = useState("");
  const [exactCase, setExactCase] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [searchDaySort, setSearchDaySort] = useState("");
  const [historyPreview, setHistoryPreview] = useState(null);
  const [scanMode, setScanMode] = useState("");
  const [activeView, setActiveView] = useState(initialView);
  const [receiptCaseSearch, setReceiptCaseSearch] = useState("");
  const [receiptDrafts, setReceiptDrafts] = useState({});
  const [receiptErrorDocumentId, setReceiptErrorDocumentId] = useState(null);
  const [reportMovements, setReportMovements] = useState([]);
  const [reportStatus, setReportStatus] = useState("");
  const [reportType, setReportType] = useState("");
  const [reportAgency, setReportAgency] = useState("");
  const [reportStart, setReportStart] = useState("");
  const [reportEnd, setReportEnd] = useState("");
  const [reportCase, setReportCase] = useState("");
  const [reportLawyer, setReportLawyer] = useState("");
  const [reportAuxiliary, setReportAuxiliary] = useState("");
  const [reportAlert, setReportAlert] = useState("");
  const [reportDaySort, setReportDaySort] = useState("");
  const [reportAdvancedOpen, setReportAdvancedOpen] = useState(false);
  const [casePreview, setCasePreview] = useState(null);
  const [currentTime, setCurrentTime] = useState(() => Date.now());
  const documents = useMemo(() => {
    const rules = new Map(agencies.map(a => [a.name, a.trial ?? a]));
    return sourceDocuments.map(doc => ({ ...doc, due: deadline(doc, rules.get(doc.agencies?.name), currentTime) }));
  }, [sourceDocuments, agencies, currentTime]);
  const scanInputRef = useRef(null);
  const caseSearchRef = useRef(null);
  const scanReceiptRef = useRef(null);
  const scanResultRef = useRef(null);
  const individualSendHeadingRef = useRef(null);
  const caseModalRef = useRef(null);
  const historyModalRef = useRef(null);
  const qrModalRef = useRef(null);
  const editModalRef = useRef(null);
  const dialogReturnFocusRef = useRef(null);
  const historyParentCaseRef = useRef(null);
  const historyReturnFocusRef = useRef(null);
  const activeDialogTypeRef = useRef(null);
  const [message, setMessage] = useState(null);
  const [currentRole, setCurrentRole] = useState(null);
  const [currentUsername, setCurrentUsername] = useState("");
  const [profiles, setProfiles] = useState([]);
  const [newUsername, setNewUsername] = useState("");
  const [newUserPassword, setNewUserPassword] = useState("");
  const [newUserRole, setNewUserRole] = useState("consulta");
  const [passwordDrafts, setPasswordDrafts] = useState({});
  const [storageUsage, setStorageUsage] = useState(null);
  const [storageError, setStorageError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingSave, setPendingSave] = useState(null);
  const [pendingCreation, setPendingCreation] = useState(false);
  const [pendingCaseCreation, setPendingCaseCreation] = useState(false);
  const [deletePreview, setDeletePreview] = useState(null);
  const [pendingDeletion, setPendingDeletion] = useState(false);
  const deletionInFlight = useRef(false);
  const [deletionClient] = useState(() => createDocumentDeletionClient(
    (args, signal) => supabase.rpc("delete_archived_document", args).abortSignal(signal),
  ));
  const caseCreationInFlight = useRef(false);
  const creationInFlight = useRef(false);
  const [processingScan, setProcessingScan] = useState(false);
  const [operationClient] = useState(() => createDocumentOperationClient(
    (args) => supabase.rpc("save_document_operation", args).abortSignal(AbortSignal.timeout(20000)),
  ));
  const [creationClient] = useState(() => createDocumentCreationClient({
    insert: (input) => supabase.from("documents").insert(input).select(DOCUMENT_SELECT)
      .single().abortSignal(AbortSignal.timeout(20000)),
    find: (id) => supabase.from("documents").select(DOCUMENT_SELECT).eq("id", id)
      .maybeSingle().abortSignal(AbortSignal.timeout(20000)),
  }));
  const [caseCreationClient] = useState(() => createCaseFileCreationClient({
    insert: (input, signal) => supabase.from("case_files").insert(input).select("id, number").single().abortSignal(signal),
    findById: (id, signal) => supabase.from("case_files").select("id, number").eq("id", id).maybeSingle().abortSignal(signal),
    findByNumber: (value, signal) => supabase.from("case_files").select("id, number").eq("number", value).maybeSingle().abortSignal(signal),
  }));
  const scanInFlight = useRef(false);
  const reportRefreshVersion = useRef(0);
  const documentSaveBlocked = busy || processingScan || Boolean(pendingSave) || pendingCreation || pendingCaseCreation || pendingDeletion;
  const canRefresh = !documentSaveBlocked && !qrTask && !selectedQrIds.length &&
    !casePreview && !editPreview && !historyPreview && !qrPreview && !deletePreview;
  function refreshOffice() {
    if (canRefresh) setDataLoadAttempt(attempt => attempt + 1);
  }

  useEffect(() => {
    if (!canRefresh || dataLoad?.status !== "ready" || dataLoad.attempt !== dataLoadAttempt ||
        !["panel", "consulta"].includes(activeView)) return;
    function onReturn() {
      if (document.visibilityState === "visible" && Date.now() - dataLoad.loadedAt >= 60000) {
        setDataLoadAttempt(attempt => attempt + 1);
      }
    }
    document.addEventListener("visibilitychange", onReturn);
    return () => document.removeEventListener("visibilitychange", onReturn);
  }, [activeView, canRefresh, dataLoad, dataLoadAttempt]);

  const reportRangeError = reportDateRangeError(reportStart, reportEnd);
  const activeDialogType = editPreview ? "edit" : qrPreview ? "qr" : historyPreview ? "history" : casePreview ? "case" : null;

  useEffect(() => {
    if (activeView !== "escanear" || documentSaveBlocked) return;
    if (individualSend || receiptRequired) {
      (scanReceiptRef.current ?? individualSendHeadingRef.current)?.focus();
    } else {
      scanInputRef.current?.focus();
    }
  }, [activeView, documentSaveBlocked, individualSend, receiptRequired]);

  useEffect(() => {
    if (activeView !== "escanear" || !scannedDocument?.id || scanMode || individualSend) return;
    window.requestAnimationFrame(() => scanResultRef.current?.focus());
  }, [activeView, scannedDocument?.id, scanMode, individualSend]);

  useEffect(() => {
    const dialog = {
      case: caseModalRef.current,
      history: historyModalRef.current,
      qr: qrModalRef.current,
      edit: editModalRef.current,
    }[activeDialogType];
    if (!dialog) {
      activeDialogTypeRef.current = null;
      const origin = dialogReturnFocusRef.current;
      dialogReturnFocusRef.current = null;
      if (origin?.isConnected) window.requestAnimationFrame(() => origin.focus());
      return;
    }

    const previousDialogType = activeDialogTypeRef.current;
    activeDialogTypeRef.current = activeDialogType;
    const focusableSelector = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const focusableElements = () => [...dialog.querySelectorAll(focusableSelector)];
    window.requestAnimationFrame(() => {
      if (previousDialogType === "history" && activeDialogType === "case") {
        const documentId = historyReturnFocusRef.current;
        historyReturnFocusRef.current = null;
        const trigger = [...dialog.querySelectorAll("[data-history-document-id]")]
          .find((element) => element.dataset.historyDocumentId === documentId);
        if (trigger?.isConnected) {
          trigger.focus();
          return;
        }
      }
      (focusableElements()[0] ?? dialog).focus();
    });

    function handleDialogKeydown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        if (activeDialogType === "history") {
          const parentCase = historyParentCaseRef.current;
          historyParentCaseRef.current = null;
          setHistoryPreview(null);
          if (parentCase) setCasePreview(parentCase);
        } else if (activeDialogType === "qr") setQrPreview(null);
        else if (activeDialogType === "edit") setEditPreview(null);
        else setCasePreview(null);
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = focusableElements();
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleDialogKeydown);
    return () => document.removeEventListener("keydown", handleDialogKeydown);
  }, [activeDialogType]);

  useEffect(() => {
    if (!pendingCreation && !pendingSave && !pendingCaseCreation && !pendingDeletion) return;
    const preserveVerification = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preserveVerification);
    return () => window.removeEventListener("beforeunload", preserveVerification);
  }, [pendingCreation, pendingSave, pendingCaseCreation, pendingDeletion]);

  function openView(view) {
    if (activeView === "escanear" && view !== "escanear") {
      setScanMode("");
      setIndividualSend(false);
      setScannedDocument(null);
      setScanToken("");
      setReceiptRequired(false);
      setReceiptNumber("");
      setRejectionReason("");
      setMovementNotes("");
    }
    setActiveView(view);
  }

  useEffect(() => {
    if (!sessionUserId) return;
    const warm = () => {
      preloadQrLibrary().then(() => lastCreatedDocument
        ? qrImages.get(lastCreatedDocument.qr_token) : undefined).catch(() => {});
    };
    if (window.requestIdleCallback) {
      const task = window.requestIdleCallback(warm, { timeout: 1500 });
      return () => window.cancelIdleCallback(task);
    }
    const task = window.setTimeout(warm, 0);
    return () => window.clearTimeout(task);
  }, [sessionUserId, lastCreatedDocument, qrImages]);

  useEffect(() => {
    if (!isSupabaseConfigured) return undefined;

    const recovery = createSessionRecovery({
      getSession: () => supabase.auth.getSession(),
      onSession: (nextSession) => {
        setSession(nextSession);
        if (!nextSession) { setDataLoad(null); setCurrentRole(null); }
      },
      onError: setSessionRecoveryError,
      onLoading: setLoadingSession,
    });
    sessionRecoveryRef.current = recovery;

    const { data } = supabase.auth.onAuthStateChange((event, nextSession) => {
      // An empty INITIAL_SESSION must not hide a failed recovery. getSession
      // handles that result; later sign-in/out events supersede older reads.
      if (event !== "INITIAL_SESSION" || nextSession) recovery.accept(nextSession);
    });
    recovery.load();

    return () => {
      recovery.dispose();
      if (sessionRecoveryRef.current === recovery) sessionRecoveryRef.current = null;
      data.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setCurrentTime(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!sessionUserId) return;
    let active = true;
    const controller = new AbortController();

    loadCompleteData([
      (signal) => fetchCaseFiles(signal),
      (signal) => supabase.from("document_types").select("id, name").order("name").abortSignal(signal),
      (signal) => supabase.from("agencies").select("*").order("name").abortSignal(signal),
      (signal) => supabase.from("lawyers").select("id, name").order("name").abortSignal(signal),
      (signal) => supabase.from("auxiliaries").select("id, name").order("name").abortSignal(signal),
      (signal) => supabase.from("municipalities").select("id, name").order("name").abortSignal(signal),
      (signal) => supabase.from("profiles").select("id, username, role").order("created_at", { ascending: false }).abortSignal(signal),
      (signal) => fetchDocuments(false, signal),
      (signal) => fetchDocuments(true, signal),
      (signal) => fetchReportMovements(signal),
    ], { signal: controller.signal, beforeLoad: async (signal) => {
      const { data: profile, error } = await supabase.from("profiles")
        .select("id, username, role").eq("id", sessionUserId).maybeSingle().abortSignal(signal);
      if (error) throw error;
      requireOfficeProfile(profile, sessionUserId);
    } }).then(([loadedCases, loadedTypes, loadedAgencies, loadedLawyers, loadedAuxiliaries, loadedMunicipalities, loadedProfiles, loadedDocuments, loadedArchives, loadedMovements]) => {
      if (!active) return;
      const sessionProfile = requireOfficeProfile(loadedProfiles.find((profile) => profile.id === sessionUserId), sessionUserId);
      setCaseFiles(loadedCases);
      setDocumentTypes(loadedTypes);
      setAgencies(loadedAgencies);
      const lawyersById = new Map(loadedLawyers.map((lawyer) => [lawyer.id, lawyer]));
      const auxiliariesById = new Map(loadedAuxiliaries.map((auxiliaryRecord) => [auxiliaryRecord.id, auxiliaryRecord]));
      const attachCatalogs = (document) => ({
        ...document,
        lawyers: lawyersById.get(document.lawyer_id) ?? null,
        auxiliaries: auxiliariesById.get(document.auxiliary_id) ?? null,
      });
      setLawyers(loadedLawyers);
      setAuxiliaries(loadedAuxiliaries);
      setMunicipalities(loadedMunicipalities);
      setProfiles(loadedProfiles);
      setCurrentRole(sessionProfile.role);
      setCurrentUsername(sessionProfile?.username ?? sessionEmail?.split("@")[0] ?? "usuario");
      setDocuments(loadedDocuments.map(attachCatalogs));
      setArchivedDocuments(loadedArchives.map(attachCatalogs));
      setReportMovements(loadedMovements);
      setDataLoad({ userId: sessionUserId, email: sessionEmail, attempt: dataLoadAttempt, status: "ready", loadedAt: Date.now(), error: null });
      if (sessionProfile?.role === "admin") refreshStorageUsage();
    }).catch((error) => {
      if (active) setDataLoad({ userId: sessionUserId, email: sessionEmail, attempt: dataLoadAttempt, status: error instanceof OfficeAccessError ? "denied" : "error", error: error instanceof OfficeAccessError ? error.message : dataLoadErrorMessage(error) });
    });
    return () => { active = false; controller.abort(); };
  }, [sessionUserId, sessionEmail, dataLoadAttempt]);

  async function refreshReportAfterSave(successText) {
    const version = ++reportRefreshVersion.current;
    setMessage({ type: "success", text: successText });
    await refreshAfterSave(fetchReportMovements, setReportMovements, () => {
      setMessage({
        type: "error",
        text: `${successText} No se pudo actualizar el reporte. Los datos del reporte pueden estar desactualizados; recarga la página. No repitas la operación.`,
      });
    }, () => reportRefreshVersion.current === version);
  }

  async function refreshStorageUsage() {
    setStorageError(false);
    try {
      const { data, error } = await supabase.rpc("get_database_storage_usage").abortSignal(AbortSignal.timeout(20000));
      if (error) throw error;
      setStorageUsage(Number(data));
    } catch {
      setStorageUsage(null);
      setStorageError(true);
    }
  }

  async function signIn(event) {
    event.preventDefault();
    if (signInInFlight.current) return;
    signInInFlight.current = true;
    sessionRecoveryRef.current?.invalidate();
    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    setAuthMessage(null);
    setSessionRecoveryError(null);
    try {
      const { data, error } = await withAuthDeadline(() => supabase.auth.signInWithPassword({ email: usernameToEmail(email), password }));
      if (error) setAuthMessage(authErrorMessage(error));
      else if (data?.session) {
        sessionRecoveryRef.current?.accept(data.session);
        setPassword("");
      } else setAuthMessage(authErrorMessage(null));
    } catch (error) {
      setAuthMessage(authErrorMessage(error));
    } finally {
      signInInFlight.current = false;
      setBusy(false);
    }
  }

  async function createSystemUser(event) {
    event.preventDefault();
    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    const { data: sessionData } = await supabase.auth.getSession();
    const response = await fetch("/api/users", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionData.session?.access_token ?? ""}`,
      },
      body: JSON.stringify({ username: newUsername, password: newUserPassword, role: newUserRole }),
    });
    const result = await response.json();
    setBusy(false);

    if (!response.ok) {
      setMessage({ type: "error", text: result.error ?? "No fue posible crear el usuario." });
      return;
    }

    setProfiles((current) => [result.user, ...current.filter((profile) => profile.id !== result.user.id)]);
    setNewUsername("");
    setNewUserPassword("");
    setNewUserRole("consulta");
    setMessage({ type: "success", text: `Usuario ${result.user.username} creado correctamente.` });
  }

  async function changeUserPassword(profile) {
    const password = passwordDrafts[profile.id] ?? "";
    if (password.length < 6) {
      setMessage({ type: "error", text: "La nueva contraseña debe tener al menos 6 caracteres." });
      return;
    }

    const confirmed = window.confirm(`¿Cambiar la contraseña de ${profile.username}? En su próximo acceso deberá usar la nueva contraseña.`);
    if (!confirmed) return;

    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    const { data: sessionData } = await supabase.auth.getSession();
    const response = await fetch("/api/users", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionData.session?.access_token ?? ""}`,
      },
      body: JSON.stringify({ userId: profile.id, password }),
    });
    const result = await response.json();
    setBusy(false);

    if (!response.ok) {
      setMessage({ type: "error", text: result.error ?? "No fue posible cambiar la contraseña." });
      return;
    }

    setPasswordDrafts((current) => ({ ...current, [profile.id]: "" }));
    setMessage({ type: "success", text: `Contraseña de ${profile.username} actualizada correctamente.` });
  }

  async function deleteSystemUser(profile) {
    const confirmed = window.confirm(`¿Eliminar el usuario ${profile.username}? Ya no podrá iniciar sesión. Sus movimientos históricos se conservarán.`);
    if (!confirmed) return;

    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    const { data: sessionData } = await supabase.auth.getSession();
    const response = await fetch("/api/users", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionData.session?.access_token ?? ""}`,
      },
      body: JSON.stringify({ userId: profile.id }),
    });
    const result = await response.json();
    setBusy(false);

    if (!response.ok) {
      setMessage({ type: "error", text: result.error ?? "No fue posible eliminar el usuario." });
      return;
    }

    setProfiles((current) => current.filter((item) => item.id !== profile.id));
    setMessage({ type: "success", text: `Usuario ${profile.username} eliminado correctamente.` });
  }

  function findCase(value) {
    const key = value.trim().toLocaleLowerCase("es-MX");
    return key && caseFiles.find(item => item.number.toLocaleLowerCase("es-MX") === key);
  }
  const knownCase = activeView === "alta" && findCase(number);
  const selectedCase = activeView === "alta" && findCase(caseSearch);
  const caseDocuments = selectedCase ? documents.filter(item => item.case_files.number === selectedCase.number) : [];
  const previousDocument = caseDocuments.find(item => item.lawyers?.name && item.auxiliaries?.name);
  const conflictingCase = Boolean(number.trim() && knownCase?.id !== selectedCase?.id);

  function clearCaseNotice() {
    if (message?.scope === "caseCreation" && !pendingCaseCreation) setMessage(null);
  }

  function selectCaptureCase(value) {
    clearCaseNotice();
    if (value !== caseSearch) {
      setLawyerId("");
      setAuxiliaryId("");
    }
    setCaseSearch(value);
  }

  async function createCaseFile(event) {
    event.preventDefault();
    if (documentSaveBlocked || caseCreationInFlight.current || caseCreationClient.hasPending()
      || creationInFlight.current || creationClient.hasPending() || operationClient.isInFlight() || operationClient.hasPending()) return;
    const cleanNumber = number.trim();
    if (!cleanNumber) return;
    if (knownCase) {
      finishCaseCreation({ kind: "existing", data: knownCase });
      return;
    }
    caseCreationInFlight.current = true;
    setPendingCaseCreation(true);
    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    try {
      finishCaseCreation(await caseCreationClient.save(cleanNumber));
    } catch {
      finishCaseCreation({ kind: caseCreationClient.hasPending() ? "uncertain" : "failed" });
    } finally {
      caseCreationInFlight.current = false;
      setBusy(false);
    }
  }

  function finishCaseCreation(result) {
    setPendingCaseCreation(caseCreationClient.hasPending());
    if (result.kind === "uncertain") {
      setMessage({ scope: "caseCreation", type: "error", text: "No se pudo confirmar el expediente. Podría haberse guardado. Pulsa Verificar expediente antes de volver a capturarlo o recargar." });
      return;
    }
    if (result.kind === "failed") {
      setMessage({ scope: "caseCreation", type: "error", text: "No se guardó el expediente. Revisa el número y vuelve a intentar; si continúa, comunícalo al administrador de la oficina." });
      return;
    }
    if (!["saved", "existing"].includes(result.kind)) return;
    const data = result.data;
    setNumber("");
    setCaseFiles((current) => [data, ...current.filter((item) => item.id !== data.id)]);
    selectCaptureCase(data.number);
    setMessage({ scope: "caseCreation", type: "success", text: result.kind === "existing"
      ? `El expediente ${data.number} ya existe. Se seleccionó para agregar documentos.`
      : `Expediente ${data.number} guardado correctamente.` });
  }

  async function verifyCaseCreation() {
    if (caseCreationInFlight.current || !caseCreationClient.hasPending()) return;
    caseCreationInFlight.current = true;
    setBusy(true);
    try { finishCaseCreation(await caseCreationClient.verify()); }
    finally { caseCreationInFlight.current = false; setBusy(false); }
  }

  async function findOrCreate(table, name) {
    const cleanName = name.trim();
    const existing = await supabase.from(table).select(table === "agencies" ? "*" : "id, name").eq("name", cleanName).maybeSingle()
      .abortSignal(AbortSignal.timeout(20000));
    if (existing.error) return null;
    if (existing.data) return existing.data;

    const created = await supabase.from(table).insert({ name: cleanName }).select(table === "agencies" ? "*" : "id, name").single()
      .abortSignal(AbortSignal.timeout(20000));
    if (created.data) return created.data;

    const repeated = await supabase.from(table).select(table === "agencies" ? "*" : "id, name").eq("name", cleanName).single()
      .abortSignal(AbortSignal.timeout(20000));
    return repeated.data;
  }

  function changeDocumentType(nextType) {
    setDocumentType(nextType);
    const mappedAgency = DOCUMENT_AGENCY_MAP[nextType.toLocaleUpperCase("es-MX")];
    setAgency(mappedAgency ?? "");
    if (!isDeedType(nextType)) {
      setDeedEntries([emptyDeedEntry()]);
    }
  }

  function updateDeedEntry(index, field, value) {
    setDeedEntries((current) => current.map((entry, entryIndex) => entryIndex === index ? { ...entry, [field]: value } : entry));
  }

  async function addCatalogItem(event, table, value, setter, collectionSetter, successLabel) {
    event.preventDefault();
    const cleanName = value.trim().toLocaleUpperCase("es-MX");
    if (!cleanName) return;

    if (table === "agencies" && isObsoleteAgencyName(cleanName)) {
      setMessage({ type: "error", text: "Esa dependencia no es válida. Utiliza REGISTRO PÚBLICO." });
      return;
    }

    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    const record = await findOrCreate(table, cleanName);
    setBusy(false);

    if (!record) {
      setMessage({ type: "error", text: `No fue posible guardar ${successLabel}.` });
      return;
    }

    collectionSetter((current) => current.some(({ id, name }) => id === record.id || name.toLocaleUpperCase("es-MX") === cleanName) ? current : [...current, record].sort((a, b) => a.name.localeCompare(b.name, "es")));
    setter("");
    setMessage({ type: "success", text: `${successLabel} guardado correctamente.` });
  }

  async function deleteCatalogItem(table, record, collectionSetter, itemLabel) {
    const confirmed = window.confirm(`¿Eliminar ${itemLabel.toLocaleLowerCase("es-MX")} "${record.name}" del catálogo?`);
    if (!confirmed) return;

    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    const { error } = await supabase.from(table).delete().eq("id", record.id);
    setBusy(false);

    if (error?.code === "23503") {
      setMessage({ type: "error", text: `No se puede eliminar ${record.name} porque ya está siendo utilizado por uno o más documentos.` });
      return;
    }

    if (error) {
      setMessage({ type: "error", text: `No fue posible eliminar ${itemLabel.toLocaleLowerCase("es-MX")}.` });
      return;
    }

    collectionSetter((current) => current.filter(({ id }) => id !== record.id));
    setMessage({ type: "success", text: `${itemLabel} eliminado correctamente.` });
  }

  async function createDocument(event) {
    event.preventDefault();
    if (deletionClient.hasPending() || creationInFlight.current || creationClient.hasPending() || caseCreationInFlight.current || caseCreationClient.hasPending()
      || operationClient.isInFlight() || operationClient.hasPending()) return;
    if (conflictingCase) return;
    if (!selectedCase) {
      setMessage({ scope: "caseSearch", type: "error", text: "El número debe coincidir con un expediente existente. Selecciónalo de la lista o verifica que esté guardado." });
      caseSearchRef.current?.focus();
      return;
    }
    if (!documentType.trim() || !agency.trim() || !lawyerId || !auxiliaryId) return;

    creationInFlight.current = true;
    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    try {
      // Catalogs are already loaded. Only query/create an entry when absent.
      const [typeRecord, agencyRecord] = await Promise.all([
        findCatalogRecord(documentTypes, documentType) || findOrCreate("document_types", documentType),
        findCatalogRecord(agencies, agency) || findOrCreate("agencies", agency),
      ]);
      if (!typeRecord || !agencyRecord) {
        setMessage({ type: "error", text: "No fue posible preparar el tipo o la dependencia. Revisa tu conexión y los datos de captura." });
        return;
      }
      setDocumentTypes((current) => current.some(({ id }) => id === typeRecord.id) ? current : [...current, typeRecord]);
      setAgencies((current) => current.some(({ id }) => id === agencyRecord.id) ? current : [...current, agencyRecord]);
      const cleanDeedEntries = isDeedType(documentType) ? deedEntries.map((entry) => ({
        folio_forma: entry.folio_forma.trim(),
        municipality: entry.municipality.trim(),
        cadastral_file_number: entry.cadastral_file_number.trim(),
      })) : [];
      const firstDeedEntry = cleanDeedEntries[0];
      const result = await creationClient.save({
        case_file_id: selectedCase.id,
        document_type_id: typeRecord.id,
        agency_id: agencyRecord.id,
        lawyer_id: lawyerId,
        auxiliary_id: auxiliaryId,
        label: documentLabel.trim() || null,
        folio_forma: firstDeedEntry?.folio_forma || null,
        municipality: firstDeedEntry?.municipality || null,
        cadastral_file_number: firstDeedEntry?.cadastral_file_number || null,
        deed_entries: cleanDeedEntries,
        status: "EN_OFICINA",
      });
      finishDocumentCreation(result);
    } catch {
      setMessage({ type: "error", text: "No fue posible preparar el alta. Revisa tu conexión y los datos de captura." });
    } finally {
      creationInFlight.current = false;
      setBusy(false);
    }
  }

  function finishDocumentCreation(result) {
    if (result.kind === "uncertain") {
      setPendingCreation(true);
      setMessage({ type: "error", text: "No se pudo confirmar el alta. El documento podría haberse guardado. Usa Verificar alta antes de recargar o capturarlo de nuevo." });
      return;
    }
    if (result.kind === "failed") {
      setPendingCreation(false);
      setMessage({ type: "error", text: "El alta no se guardó. Revisa el expediente y los catálogos; conserva los datos de captura para volver a intentar." });
      return;
    }
    if (result.kind !== "saved") return;
    setPendingCreation(false);
    const data = result.data;
    const created = {
      ...data,
      lawyers: lawyers.find((lawyer) => lawyer.id === data.lawyer_id) ?? null,
      auxiliaries: auxiliaries.find((auxiliary) => auxiliary.id === data.auxiliary_id) ?? null,
    };
    setDocuments((current) => created.archived_at ? current.filter((item) => item.id !== created.id)
      : current.some((item) => item.id === created.id)
        ? current.map((item) => item.id === created.id ? created : item) : [created, ...current]);
    setArchivedDocuments((current) => !created.archived_at ? current.filter((item) => item.id !== created.id)
      : current.some((item) => item.id === created.id)
        ? current.map((item) => item.id === created.id ? created : item) : [created, ...current]);
    setRecentCreation({ userId: sessionUserId, document: created });
    setDocumentType("");
    setDocumentLabel("");
    setDeedEntries([emptyDeedEntry()]);
    setAgency("");
    setLawyerId("");
    setAuxiliaryId("");
    // A new document's initial movement has no receipt. The report already
    // derives its rows from documents, so no history download is needed here.
    setMessage({ type: "success", text: `Documento guardado. Estatus actual: ${formatStatus(created.status)}. ${created.archived_at ? "Puedes consultarlo en Archivados." : "Su QR está disponible para imprimir."}` });
  }

  async function verifyDocumentCreation() {
    if (creationInFlight.current || !creationClient.hasPending()) return;
    creationInFlight.current = true;
    setBusy(true);
    try { finishDocumentCreation(await creationClient.verify()); }
    finally {
      creationInFlight.current = false;
      setBusy(false);
    }
  }

  async function showQr(document) {
    if (qrWorkInFlight.current) return;
    rememberDialogOrigin();
    qrWorkInFlight.current = true;
    setQrTask({ done: 0, total: 1 });
    setQrPreview({ document, dataUrl: null, error: false });
    try {
      const dataUrl = await qrImages.get(document.qr_token);
      setQrPreview((current) => current?.document.id === document.id ? { document, dataUrl, error: false } : current);
    } catch {
      setQrPreview((current) => current?.document.id === document.id ? { ...current, error: true } : current);
    } finally {
      qrWorkInFlight.current = false;
      setQrTask(null);
    }
  }

  function buildLabelHtml(document, dataUrl) {
    return `<section class="label"><img class="qr" src="${dataUrl}"><div class="info"><div class="case">${escapeHtml(document.case_files.number)}</div><div class="document-type">${escapeHtml(document.document_types.name)}</div></div></section>`;
  }

  function labelPrintStyles() {
    return `@page{size:40mm 30mm;margin:0}*{box-sizing:border-box}html,body{margin:0;padding:0}body{font-family:Arial,sans-serif;color:#111}.label{width:40mm;height:30mm;display:grid;grid-template-columns:20mm 1fr;gap:1.2mm;align-items:center;padding:1.5mm;overflow:hidden;break-after:page;page-break-after:always}.label:last-child{break-after:auto;page-break-after:auto}.qr{width:20mm;height:20mm}.info{height:20mm;min-width:0;display:flex;align-items:center;justify-content:center;gap:1.2mm;overflow:hidden}.case,.document-type{max-height:20mm;writing-mode:vertical-rl;text-orientation:mixed;overflow:hidden}.case{font-size:8pt;font-weight:800;line-height:1.1;white-space:nowrap}.document-type{font-size:6pt;font-weight:600;line-height:1.15;overflow-wrap:anywhere}@media screen{body{display:grid;place-items:center;gap:8px;min-height:100vh;background:#eee}.label{background:white;border:1px solid #ddd;transform:scale(2.5);transform-origin:center;margin:26mm}}@media print{button{display:none}}`;
  }

  function openLabelWindow(key) {
    const previous = lastLabelWindow.current;
    if (previous?.key === key && !previous.popup.closed) {
      previous.popup.focus();
      return null;
    }
    const popup = window.open("", "_blank", "width=900,height=700");
    if (!popup) {
      const text = "El navegador bloqueó la ventana de impresión. Permite las ventanas emergentes para este sitio y vuelve a intentar.";
      setMessage({ type: "error", text });
      setQrPreview((current) => current ? { ...current, printError: text } : current);
      return null;
    }
    lastLabelWindow.current = { key, popup };
    popup.document.write('<!doctype html><html lang="es"><head><title>Preparando etiquetas RASTREADOC</title></head><body><p>Preparando etiquetas…</p></body></html>');
    popup.document.close();
    return popup;
  }

  function printQr() {
    if (!qrPreview?.dataUrl || qrWorkInFlight.current) return;
    const { document, dataUrl } = qrPreview;
    const popup = openLabelWindow(document.id);
    if (!popup) return;
    popup.document.write(buildQrPrintHtml({ title: `QR ${document.case_files.number}`, labels: [buildLabelHtml(document, dataUrl)], styles: labelPrintStyles() }));
    popup.document.close();
  }

  async function printSelectedQrLabels() {
    if (qrWorkInFlight.current) return;
    const selectedIds = new Set(selectedQrIds);
    const selectedDocuments = documents.filter((document) => selectedIds.has(document.id) && document.status === "EN_OFICINA");
    if (selectedDocuments.length === 0) {
      setMessage({ type: "error", text: "Selecciona al menos un documento listo para enviar." });
      return;
    }

    // Open inside the click event, before awaiting image generation, so popup
    // blockers do not discard a fully prepared batch of labels.
    const popup = openLabelWindow(selectedDocuments.map(({ id }) => id).join(","));
    if (!popup) return;
    qrWorkInFlight.current = true;
    setQrTask({ done: 0, total: selectedDocuments.length });
    try {
      const labels = [];
      for (const document of selectedDocuments) {
        if (popup.closed) return;
        const dataUrl = await qrImages.get(document.qr_token);
        labels.push(buildLabelHtml(document, dataUrl));
        if (labels.length % 8 === 0 || labels.length === selectedDocuments.length) {
          setQrTask({ done: labels.length, total: selectedDocuments.length });
          // Yield between small batches while keeping the original label order.
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        }
      }
      if (popup.closed) return;
      popup.document.write(buildQrPrintHtml({ title: "Etiquetas RASTREADOC", labels, styles: labelPrintStyles() }));
      popup.document.close();
    } catch {
      if (!popup.closed) popup.close();
      setMessage({ type: "error", text: "No fue posible preparar todos los QR. Vuelve a intentar la impresión de las etiquetas seleccionadas." });
    } finally {
      qrWorkInFlight.current = false;
      setQrTask(null);
    }
  }

  function toggleQrSelection(documentId) {
    setSelectedQrIds((current) => current.includes(documentId) ? current.filter((id) => id !== documentId) : [...current, documentId]);
  }

  function applyServerDocument(saved, original) {
    const merged = { ...original, ...saved };
    setDocuments((current) => {
      if (saved.archived_at) return current.filter(({ id }) => id !== saved.id);
      if (current.some(({ id }) => id === saved.id)) {
        return current.map((item) => item.id === saved.id ? { ...item, ...saved } : item);
      }
      return merged.case_files ? [merged, ...current] : current;
    });
    setArchivedDocuments((current) => {
      if (!saved.archived_at) return current.filter(({ id }) => id !== saved.id);
      if (current.some(({ id }) => id === saved.id)) {
        return current.map((item) => item.id === saved.id ? { ...item, ...saved } : item);
      }
      return merged.case_files ? [merged, ...current] : current;
    });
    setScannedDocument((current) => current?.id === saved.id
      ? (saved.archived_at ? null : { ...current, ...saved }) : current);
  }

  async function persistDocumentChange(document, changes, retry = false) {
    if (deletionClient.hasPending()) return null;
    if (operationClient.isInFlight() || creationInFlight.current || creationClient.hasPending()) return null;
    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    try {
      const result = retry ? await operationClient.retry()
        : await operationClient.save(documentOperationArguments(document, changes));
      if (result.kind === "saved") {
        setPendingSave(null);
        applyServerDocument(result.data.document, document);
        return result.data;
      }
      if (["uncertain", "pending"].includes(result.kind)) {
        setPendingSave((current) => current ?? { document });
        setMessage({ type: "error", text: "No se pudo confirmar el guardado. El cambio podría haberse registrado. Usa Verificar guardado para comprobar la misma operación antes de continuar." });
      } else if (result.kind === "conflict") {
        setPendingSave(null);
        // Reload the document, but require the user to review the new state.
        let refreshed = false;
        try {
          const { data, error } = await supabase.from("documents")
            .select(DOCUMENT_SELECT).eq("id", document.id).maybeSingle()
            .abortSignal(AbortSignal.timeout(20000));
          if (!error && data) {
            applyServerDocument(data, document);
            refreshed = true;
          }
        } catch { /* The conflict is still reported if the refresh fails. */ }
        if (editPreview?.id === document.id) setEditPreview(null);
        setMessage({ type: "error", text: refreshed
          ? "El documento cambió desde que lo abriste. Se actualizó su información; revísala antes de intentar otro cambio. Esta operación no se guardó."
          : "El documento cambió desde que lo abriste y no pudimos actualizar su información. Recarga la página y revisa su historial antes de continuar. Esta operación no se guardó." });
      } else if (result.kind === "invalid") {
        setPendingSave(null);
        setMessage({ type: "error", text: result.error.message || "Revisa los datos de la operación. No se guardó ningún cambio." });
      } else if (result.kind === "unavailable") {
        setPendingSave(null);
        setMessage({ type: "error", text: "El guardado no está disponible o la sesión requiere iniciar de nuevo. No se guardó ningún cambio. Si continúa, comunícalo al administrador." });
      }
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function verifyPendingSave() {
    if (!pendingSave) return;
    const result = await persistDocumentChange(pendingSave.document, null, true);
    if (!result) return;
    setReceiptDrafts((current) => ({ ...current, [result.document.id]: "" }));
    setReceiptNumber("");
    setRejectionReason("");
    setMovementNotes("");
    setReceiptRequired(false);
    if (individualSend) setScannedDocument(null);
    setIndividualSend(false);
    setEditPreview(null);
    await refreshReportAfterSave(`Guardado confirmado. Estatus actual: ${formatStatus(result.document.status)}.`);
  }

  async function scanDocument(event) {
    event.preventDefault();
    if (individualSend || (scanMode && receiptRequired) || deletionClient.hasPending()) return;
    if (scanInFlight.current || operationClient.isInFlight() || operationClient.hasPending()
      || creationInFlight.current || creationClient.hasPending()) return;
    if (documentSaveBlocked) return;
    const token = normalizeScannedToken(scanToken);
    if (!token) return;
    scanInFlight.current = true;
    setProcessingScan(true);
    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    try {
      let result;
      try {
        result = await supabase.from("documents").select(DOCUMENT_SELECT)
          .eq("qr_token", token).is("archived_at", null).maybeSingle()
          .abortSignal(AbortSignal.timeout(20000));
      } catch {
        result = { data: null, error: { message: "Consulta interrumpida" } };
      }
      const { data, error } = result;
      if (error || !data) {
        setScannedDocument(null);
        setMessage({ type: "error", text: scanLookupMessage(error, data) });
        return;
      }
      if (!scanMode && data.id !== scannedDocument?.id) {
        setReceiptNumber("");
        setMovementNotes("");
        setRejectionReason("");
      }
      setScannedDocument(data);
      setReceiptRequired(false);
      setScanToken("");
      if (scanMode) await registerMovement(scanMode, data);
      else setReceiptNumber("");
    } finally {
      scanInFlight.current = false;
      setProcessingScan(false);
      setBusy(false);
    }
  }

  function confirmSensitiveMovement(status, document) {
    if (!document || !["AUTORIZADO", "RECHAZADO"].includes(status)) return true;
    return window.confirm(`Vas a marcar ${formatDocumentName(document)} del expediente ${document.case_files.number} como ${formatStatus(status)}. ¿Confirmas que es correcto?`);
  }

  function resetScanner(nextMode = "") {
    setScanMode(nextMode);
    setReceiptRequired(false);
    setIndividualSend(false);
    setScanToken("");
    setScannedDocument(null);
    setReceiptNumber("");
    setMovementNotes("");
    setRejectionReason("");
    setMessage(null);
  }

  function activateScanMode(status) {
    if ((!status && !scanMode) || documentSaveBlocked || scanInFlight.current || operationClient.isInFlight() || operationClient.hasPending()) return;
    const next = status === scanMode ? "" : status;
    if (["AUTORIZADO", "RECHAZADO"].includes(next) &&
        !window.confirm(`Activar modo ${formatStatus(next)}. Cada QR escaneado se guardará automáticamente con ese estatus. ¿Confirmas?`)) return;
    resetScanner(next);
    scanInputRef.current?.focus();
  }

  async function registerMovement(status, targetDocument = scannedDocument) {
    if (!targetDocument || operationClient.isInFlight()) return;
    if (!scanMode && !confirmSensitiveMovement(status, targetDocument)) return;
    if (status === "ENVIADO" && !isIsaiDocument(targetDocument) && !receiptNumber.trim()) {
      setMessage(null);
      setReceiptRequired(true);
      scanReceiptRef.current?.focus();
      return;
    }
    const result = await persistDocumentChange(targetDocument, {
      status,
      rejectionReason: status === "RECHAZADO" ? rejectionReason.trim() || null : null,
      notes: movementNotes.trim() || null,
      receiptNumber: ["ENVIADO", "REENVIADO"].includes(status) && !isIsaiDocument(targetDocument)
        ? receiptNumber.trim() || null : null,
    });
    if (!result) return;
    if (!scanMode) setRejectionReason("");
    setMovementNotes("");
    if (["ENVIADO", "REENVIADO"].includes(result.recorded_status)) setReceiptNumber("");
    setReceiptRequired(false);
    if (individualSend) setScannedDocument(null);
    setIndividualSend(false);
    await refreshReportAfterSave(`Movimiento registrado: ${formatStatus(result.recorded_status)}.`);
  }

  async function registerReceiptSend(document) {
    const cleanReceipt = (receiptDrafts[document.id] ?? "").trim();
    if (!isIsaiDocument(document) && !cleanReceipt) {
      setReceiptErrorDocumentId(document.id);
      window.requestAnimationFrame(() => window.document.getElementById(`receipt-number-${document.id}`)?.focus());
      return;
    }
    setReceiptErrorDocumentId(null);
    const result = await persistDocumentChange(document, {
      status: "ENVIADO",
      receiptNumber: cleanReceipt || null,
      notes: isIsaiDocument(document) ? "Envío de ISAI sin número de boleta" : "Captura de boleta sin escaneo QR",
    });
    if (!result) return;
    setReceiptDrafts((current) => ({ ...current, [document.id]: "" }));
    await refreshReportAfterSave(`Boleta guardada. Documento marcado como ${formatStatus(result.recorded_status)}.`);
  }

  async function markRejectedDocumentReady(document) {
    if (operationClient.isInFlight()) return;
    const confirmed = window.confirm(`¿Marcar ${formatDocumentName(document)} del expediente ${document.case_files.number} como listo para enviar nuevamente?`);
    if (!confirmed) return;
    const result = await persistDocumentChange(document, {
      status: "EN_OFICINA", notes: "Documento corregido y listo para reenviar",
    });
    if (!result) return;
    await refreshReportAfterSave("Documento listo para enviar. Ya aparece en Boletas; al capturar su número se marcará como REINGRESADO.");
  }

  async function showHistory(targetDocument) {
    const activeElement = window.document.activeElement;
    if (casePreview) {
      historyParentCaseRef.current = casePreview;
      historyReturnFocusRef.current = targetDocument.id;
    } else {
      historyParentCaseRef.current = null;
      historyReturnFocusRef.current = null;
      rememberDialogOrigin(activeElement);
    }
    setBusy(true);
    const { data, error } = await supabase
      .from("movements")
      .select("id, status, occurred_at, receipt_number, rejection_reason, notes")
      .eq("document_id", targetDocument.id)
      .order("occurred_at", { ascending: false });
    setBusy(false);

    if (error) {
      historyParentCaseRef.current = null;
      historyReturnFocusRef.current = null;
      setMessage({ type: "error", text: "No fue posible consultar el historial." });
      return;
    }

    if (casePreview) setCasePreview(null);
    setHistoryPreview({ document: targetDocument, movements: data });
  }

  function rememberDialogOrigin(activeElement = window.document.activeElement) {
    if (!(activeElement instanceof HTMLElement) || activeElement.closest(".modal-backdrop") && dialogReturnFocusRef.current?.isConnected) return;
    dialogReturnFocusRef.current = activeElement;
  }

  function openCasePreview(caseNumber) {
    rememberDialogOrigin();
    setCasePreview(caseNumber);
  }

  function prepareSend(document) {
    if (documentSaveBlocked || scanInFlight.current || operationClient.hasPending()) return;
    setScannedDocument(document);
    setScanMode("");
    setScanToken("");
    setReceiptRequired(false);
    setReceiptNumber("");
    setMovementNotes("");
    setRejectionReason("");
    setIndividualSend(true);
    setActiveView("escanear");
    reportRefreshVersion.current += 1;
    setMessage(null);
  }

  function prepareCorrection(document) {
    if (operationClient.isInFlight() || operationClient.hasPending()) return;
    rememberDialogOrigin();
    reportRefreshVersion.current += 1;
    setMessage(null);
    setEditPreview(document);
    setCorrectedStatus(document.status);
    setCorrectedDocumentLabel(document.label ?? "");
    setCorrectionNote("");
  }

  async function saveStatusCorrection(event) {
    event.preventDefault();
    if (!editPreview || !correctedStatus || operationClient.isInFlight()) return;
    const cleanLabel = correctedDocumentLabel.trim();
    const statusChanged = correctedStatus !== editPreview.status;
    const labelChanged = cleanLabel !== (editPreview.label?.trim() ?? "");
    if (!statusChanged && !labelChanged) {
      setEditPreview(null);
      setMessage({ type: "success", text: "No había cambios por guardar." });
      return;
    }
    const confirmed = window.confirm(`¿Guardar los cambios de ${formatDocumentName(editPreview)}?`);
    if (!confirmed) return;
    const note = correctionNote.trim()
      ? `CORRECCIÓN DE CAPTURA: ${correctionNote.trim()}` : "CORRECCIÓN DE CAPTURA";
    const result = await persistDocumentChange(editPreview, {
      status: statusChanged ? correctedStatus : null,
      changeLabel: labelChanged,
      label: cleanLabel || null,
      notes: note,
      isCorrection: true,
    });
    if (!result) return;
    setEditPreview(null);
    await refreshReportAfterSave("Cambios del documento guardados correctamente.");
  }

  async function archiveDocument(document) {
    if (documentSaveBlocked || deletionClient.hasPending()) return;
    const confirmed = window.confirm(`Vas a archivar ${formatDocumentName(document)} del expediente ${document.case_files.number}. No se borrará el historial, solo se ocultará de la operación diaria. ¿Confirmas?`);
    if (!confirmed) return;
    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    const archivedAt = new Date().toISOString();
    const { error } = await supabase.from("documents").update({ archived_at: archivedAt }).eq("id", document.id);
    setBusy(false);

    if (error) {
      setMessage({ type: "error", text: "No fue posible archivar el documento." });
      return;
    }

    setDocuments((current) => current.filter((item) => item.id !== document.id));
    setArchivedDocuments((current) => [{ ...document, archived_at: archivedAt }, ...current]);
    setReportMovements((current) => current.filter((movement) => movement.documents?.id !== document.id));
    if (scannedDocument?.id === document.id) setScannedDocument(null);
    setMessage({ type: "success", text: "Documento archivado. Su historial se conservó." });
  }

  async function restoreDocument(document) {
    if (documentSaveBlocked || deletionClient.hasPending()) return;
    setBusy(true);
    reportRefreshVersion.current += 1;
    setMessage(null);
    const { error } = await supabase.from("documents").update({ archived_at: null }).eq("id", document.id);
    setBusy(false);

    if (error) {
      setMessage({ type: "error", text: "No fue posible restaurar el documento." });
      return;
    }

    setArchivedDocuments((current) => current.filter((item) => item.id !== document.id));
    setDocuments((current) => [{ ...document, archived_at: null }, ...current]);
    await refreshReportAfterSave("Documento restaurado y disponible nuevamente.");
  }

  function prepareDeletion(document) {
    if (documentSaveBlocked || deletionClient.hasPending() || !["admin", "supervisor"].includes(currentRole)) return;
    setMessage(null);
    setDeletePreview(document);
  }

  async function deleteArchivedDocument(confirmation, verify = false) {
    if (deletionInFlight.current || !deletePreview || (documentSaveBlocked && !verify)) return;
    deletionInFlight.current = true;
    setBusy(true);
    setPendingDeletion(true);
    setMessage(null);
    reportRefreshVersion.current += 1;
    const document = deletePreview;
    try {
      const result = verify ? await deletionClient.verify() : await deletionClient.remove(document, confirmation);
      setPendingDeletion(deletionClient.hasPending());
      if (result.kind === "deleted") {
        setArchivedDocuments((current) => current.filter(({ id }) => id !== document.id));
        setDocuments((current) => current.filter(({ id }) => id !== document.id));
        setReportMovements((current) => current.filter((movement) => movement.documents?.id !== document.id));
        setSelectedQrIds((current) => current.filter((id) => id !== document.id));
        setScannedDocument((current) => current?.id === document.id ? null : current);
        setHistoryPreview((current) => current?.document.id === document.id ? null : current);
        setQrPreview((current) => current?.document.id === document.id ? null : current);
        setRecentCreation((current) => current?.document.id === document.id ? null : current);
        setDeletePreview(null);
        setMessage({ type: "success", text: `Documento ${formatDocumentName(document)} del expediente ${document.case_files.number} eliminado definitivamente junto con su historial. El expediente y sus otros documentos se conservaron.` });
      } else if (result.kind === "conflict") {
        setDeletePreview(null);
        setMessage({ type: "error", text: "El documento cambió, fue restaurado o ya no está disponible. No se realizó esta eliminación. Recarga Archivados y revisa su información antes de continuar." });
      } else if (result.kind === "failed") {
        setMessage({ scope: "documentDeletion", type: "error", text: "No se eliminó el documento. La eliminación no está disponible o tu sesión no permite realizarla. Revisa la configuración antes de volver a intentar." });
      } else {
        setMessage({ scope: "documentDeletion", type: "error", text: "No pudimos confirmar la eliminación. El documento podría haberse eliminado. Usa Verificar eliminación para comprobar la misma solicitud antes de continuar." });
      }
    } finally {
      deletionInFlight.current = false;
      setBusy(false);
    }
  }

  function exportReportToExcel() {
    if (reportRangeError) {
      setMessage({ type: "error", text: reportRangeError });
      return;
    }
    const headers = ["Último movimiento", "Días en estatus", "Expediente", "Auxiliar", "Documento", "Folio forma", "Municipio", "No. de Exp. Catastral", "Abogado", "Dependencia", "Estatus actual", "Número de boleta", "Quién recibe", "Firma", "Seguimiento"];
    const safeCsvCell = (value) => {
      let text = String(value ?? "");
      if (/^[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replaceAll('"', '""')}"`;
    };
    const rows = filteredReportDocuments.map((movement) => [
      movement.date_label,
      elapsedDays(movement.occurred_at, currentTime),
      movement.documents?.case_files?.number,
      movement.documents?.auxiliaries?.name || "",
      movement.documents ? formatDocumentName(movement.documents) : "",
      deedColumn(movement.documents, "folio_forma"),
      deedColumn(movement.documents, "municipality"),
      deedColumn(movement.documents, "cadastral_file_number"),
      movement.documents?.lawyers?.name || "",
      movement.documents?.agencies?.name,
      formatStatus(movement.documents?.status),
      movement.receipt_number || "",
      "",
      "",
      movement.documents.due?.text || "",
    ]);
    const csv = [headers, ...rows].map((row) => row.map(safeCsvCell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `reporte-rastreadoc-${officeDateKey(Date.now())}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function clearReportFilters() {
    setReportAlert("");
    setReportCase("");
    setReportStart("");
    setReportEnd("");
    setReportStatus("");
    setReportType("");
    setReportAgency("");
    setReportLawyer("");
    setReportAuxiliary("");
    setReportDaySort("");
    setReportAdvancedOpen(false);
  }

  function openPrintableReport(autoPrint) {
    if (reportRangeError) {
      setMessage({ type: "error", text: reportRangeError });
      return;
    }
    const popup = window.open("", "_blank", "width=1100,height=750");
    if (!popup) {
      setMessage({ type: "error", text: "El navegador bloqueó la ventana del reporte. Permite las ventanas emergentes para este sitio y vuelve a intentarlo." });
      return;
    }
    const rows = filteredReportDocuments.map((movement) => `<tr><td>${escapeHtml(movement.date_label)}</td><td>${elapsedDays(movement.occurred_at, currentTime)}<br>${escapeHtml(movement.documents.due?.text || "")}</td><td>${escapeHtml(movement.documents?.case_files?.number)}</td><td>${escapeHtml(movement.documents?.auxiliaries?.name || "—")}</td><td>${escapeHtml(movement.documents ? formatDocumentName(movement.documents) : "")}</td><td>${escapeHtml(deedColumn(movement.documents, "folio_forma") || "—")}</td><td>${escapeHtml(deedColumn(movement.documents, "municipality") || "—")}</td><td>${escapeHtml(deedColumn(movement.documents, "cadastral_file_number") || "—")}</td><td>${escapeHtml(movement.documents?.lawyers?.name || "—")}</td><td>${escapeHtml(movement.documents?.agencies?.name)}</td><td>${escapeHtml(formatStatus(movement.documents?.status))}</td><td>${escapeHtml(movement.receipt_number || "—")}</td><td class="signature-line"></td><td class="signature-line"></td></tr>`).join("");
    const alertLabel = deadlineLabels[reportAlert] || "";
    const filters = [alertLabel && `Seguimiento: ${alertLabel}`, reportCase && `Expediente: ${reportCase}`, reportStart && `Desde: ${reportStart}`, reportEnd && `Hasta: ${reportEnd}`, reportStatus && `Estatus: ${formatStatus(reportStatus)}`, reportType && `Tipo: ${reportType}`, reportAgency && `Dependencia: ${reportAgency}`, reportLawyer && `Abogado: ${lawyers.find(({ id }) => id === reportLawyer)?.name}`, reportAuxiliary && `Auxiliar: ${auxiliaries.find(({ id }) => id === reportAuxiliary)?.name}`].filter(Boolean).join(" · ") || "Todos los movimientos";
    popup.document.write(`<!doctype html><html lang="es"><head><title>Reporte RASTREADOC</title><style>@page{size:landscape;margin:8mm}body{font-family:Arial;margin:32px;color:#17232d}header{border-bottom:3px solid #18324a;margin-bottom:24px;padding-bottom:14px}h1{margin:0;color:#18324a}p{color:#667580}.toolbar{margin-bottom:20px}.toolbar button{padding:10px 18px;border:0;border-radius:6px;background:#246b8e;color:white;font-weight:bold}table{width:100%;border-collapse:collapse;font-size:9px}th,td{padding:7px 5px;border-bottom:1px solid #dce3e8;text-align:left}th{background:#f4f6f7}.signature-line{min-width:75px;border-bottom:1px solid #17232d}@media print{.toolbar{display:none}body{margin:8mm}}</style></head><body><div class="toolbar"><button onclick="window.print()">Guardar como PDF / Imprimir</button></div><header><h1>RASTREADOC</h1><p>Reporte de documentos actuales — ${escapeHtml(filters)}</p><p>Fechas y horas de la Ciudad de México.</p><strong>${filteredReportDocuments.length.toLocaleString("es-MX")} documentos</strong></header><table><thead><tr><th>Último movimiento</th><th>Días en estatus</th><th>Expediente</th><th>Auxiliar</th><th>Documento</th><th>Folio forma</th><th>Municipio</th><th>No. de Exp. Catastral</th><th>Abogado</th><th>Dependencia</th><th>Estatus actual</th><th>Número de boleta</th><th>Quién recibe</th><th>Firma</th></tr></thead><tbody>${rows || '<tr><td colspan="14">No hay documentos para mostrar.</td></tr>'}</tbody></table>${autoPrint ? '<script>window.onload=()=>window.print()</script>' : ""}</body></html>`);
    popup.document.close();
  }

  const receiptHistory = useMemo(() => {
    const byDocument = new Map();
    for (const movement of reportMovements) {
      const id = movement.documents?.id;
      if (!id || !movement.receipt_number) continue;
      if (!byDocument.has(id)) byDocument.set(id, []);
      byDocument.get(id).push(movement.receipt_number);
    }
    return byDocument;
  }, [reportMovements]);

  function clearSearch() {
    setExactCase(false);
    setSearch("");
    setSearchAgency("");
    setStatusFilter("");
    setSearchDaySort("");
  }

  const reportIndexes = useMemo(() => indexReportMovements(reportMovements), [reportMovements]);
  const documentDates = useMemo(() => activeView === "reportes" ? new Map(documents.map((document) => [document.id, {
    day: officeDateKey(document.last_movement_at),
    label: formatOfficeDateTime(document.last_movement_at),
  }])) : null, [documents, activeView]);
  // Keep every active document, including those without a receipt, and use its
  // current server status/time rather than a historical movement's snapshot.
  const latestReportDocuments = useMemo(() => documentDates ? documents.map((document) => ({
    id: document.id,
    occurred_at: document.last_movement_at,
    date_key: documentDates.get(document.id).day,
    date_label: documentDates.get(document.id).label,
    receipt_number: reportIndexes.latest.get(document.id)?.receipt_number ?? null,
    documents: document,
  })) : [], [documents, reportIndexes, documentDates]);
  const summaryCounts = useMemo(() => {
    const counts = { documents: documents.length, authorized: 0, sent: 0, byStatus: new Map() };
    for (const document of documents) {
      counts.byStatus.set(document.status, (counts.byStatus.get(document.status) ?? 0) + 1);
      if (document.status === "AUTORIZADO") counts.authorized++;
      if (document.status === "ENVIADO") counts.sent++;
    }
    return counts;
  }, [documents]);

  const { overdueSentDocuments, overdueRejectedDocuments, priorityDocuments, priorityTotal } = useMemo(() => {
    const sent = [], rejected = [], ready = [], soon = [];
    for (const item of documents) {
      if (item.status === "EN_OFICINA") {
        if (activeView === "panel") ready.push(item);
        continue;
      }
      if (item.due?.state === "SOON") soon.push(item);
      const category = item.due?.category;
      if (category === "SENT_OVERDUE") sent.push(item);
      if (category === "REJECTED_OVERDUE") rejected.push(item);
    }
    const queue = activeView !== "panel" ? [] : sent.length || rejected.length ? sent.concat(rejected) : soon.length ? soon : ready;
    const oldest = [];
    for (const item of queue) {
      const date = item.due?.left ?? (Date.parse(item.last_movement_at) || Infinity);
      const index = oldest.findIndex(entry => date < entry.date);
      if (index >= 0) oldest.splice(index, 0, { item, date });
      else if (oldest.length < 5) oldest.push({ item, date });
      if (oldest.length > 5) oldest.pop();
    }
    return { overdueSentDocuments: sent, overdueRejectedDocuments: rejected,
      priorityDocuments: oldest.map(entry => entry.item), priorityTotal: queue.length };
  }, [documents, activeView]);
  const upcoming = priorityDocuments[0]?.due?.state === "SOON";
  const overdueCount = overdueSentDocuments.length + overdueRejectedDocuments.length;

  if (!isSupabaseConfigured) {
    return <><BrandHeader /><main className="center-shell"><section className="panel"><h1>Falta configurar Supabase</h1><p>Agrega en Vercel las variables NEXT_PUBLIC_SUPABASE_URL y NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY para este ambiente y vuelve a desplegar.</p></section></main></>;
  }

  if (loadingSession) {
    return <><BrandHeader /><main className="center-shell"><p role="status">Recuperando tu sesión…</p></main></>;
  }

  if (!session) {
    return (
      <><BrandHeader />
      <main className="login-shell">
        <section className="login-copy">
          <h1>Todo documento,<br />siempre localizado.</h1>
          <p className="intro">Controla expedientes, documentos y movimientos desde un solo lugar.</p>
        </section>
        <form className="panel login-panel" onSubmit={signIn}>
          <h2>Iniciar sesión</h2>
          <p>Ingresa con tu usuario de la oficina.</p>
          <label>Usuario o correo<input value={email} onChange={(event) => setEmail(event.target.value)} placeholder="Ejemplo: supervisor" required disabled={busy} /></label>
          <label>Contraseña<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} required disabled={busy} /></label>
          {(authMessage || sessionRecoveryError) && <div role="status" aria-live="polite" className="notice error">{authMessage || sessionRecoveryError}</div>}
          <ActionButton type="submit" icon="check" disabled={busy}>{busy ? "Ingresando…" : "Ingresar"}</ActionButton>
          {sessionRecoveryError && <button type="button" className="secondary" disabled={busy} onClick={() => { setAuthMessage(null); sessionRecoveryRef.current?.load(); }}>Reintentar sesión</button>}
        </form>
      </main>
      </>
    );
  }

  const dataIsCurrent = dataLoad?.userId === sessionUserId && dataLoad?.email === sessionEmail && dataLoad?.attempt === dataLoadAttempt;
  if (!dataIsCurrent || dataLoad.status !== "ready") {
    const denied = dataIsCurrent && dataLoad.status === "denied";
    const failed = dataIsCurrent && ["error", "denied"].includes(dataLoad.status);
    return <><BrandHeader /><main className="center-shell"><section className="panel data-load-panel" aria-busy={!failed}>
      <h1>{denied ? "Acceso pendiente de autorización" : failed ? "No se pudo cargar la información" : "Cargando información…"}</h1>
      <p role={failed ? "alert" : "status"}>{failed ? dataLoad.error : "Estamos cargando tus expedientes y documentos. Espera un momento."}</p>
      {failed && <button onClick={() => setDataLoadAttempt((attempt) => attempt + 1)}>{denied ? "Revisar acceso" : "Reintentar carga"}</button>}
      <button className="secondary" onClick={() => supabase.auth.signOut()}>Cerrar sesión</button>
    </section></main></>;
  }

  const normalizedSearch = searchText(search);
  const matchDetails = new Map();
  const matchingDocuments = activeView !== "consulta" ? [] : documents.filter(item => {
    if (statusFilter && item.status !== statusFilter) return false;
    if (searchAgency && item.agencies.name !== searchAgency) return false;
    if (exactCase) return item.case_files.number === search;
    if (!normalizedSearch) return true;
    const matches = value => searchText(value).includes(normalizedSearch);
    if ([item.case_files.number, formatDocumentName(item), item.agencies.name].some(matches)) return true;
    const detail = searchDetails(item, receiptHistory.get(item.id)).find(([, value]) => matches(value));
    if (!detail) return false;
    matchDetails.set(item.id, detail.join(" · "));
    return true;
  });
  const filteredDocuments = sortByElapsedTime(matchingDocuments, searchDaySort, (document) => document.last_movement_at, currentTime);
  const activeDocumentsByCase = new Map();
  for (const document of documents) {
    const caseNumber = document.case_files?.number;
    if (caseNumber) activeDocumentsByCase.set(caseNumber, (activeDocumentsByCase.get(caseNumber) ?? 0) + 1);
  }
  const visibleCaseNumbers = new Set(filteredDocuments.map((document) => document.case_files?.number).filter(Boolean));
  const caseSearchResults = activeView === "consulta" && normalizedSearch && !exactCase
    ? caseFiles.filter((caseFile) => searchText(caseFile.number).includes(normalizedSearch))
      .map((caseFile) => {
        const activeDocumentCount = activeDocumentsByCase.get(caseFile.number) ?? 0;
        return visibleCaseNumbers.has(caseFile.number) ? null : { ...caseFile, activeDocumentCount };
      })
      .filter(Boolean)
    : [];
  const statusCards = [
    ["EN_OFICINA", "Listos para enviar"], ["ENVIADO", "Enviados"],
    ["RECHAZADO", "Rechazados"], ["AUTORIZADO", "Autorizados"],
    ["REENVIADO", "Reingresados"],
  ];
  const canManageAll = ["admin", "supervisor"].includes(currentRole);
  const canOperate = canManageAll || currentRole === "empleado";
  const canManageUsers = canManageAll;
  const availableDocumentTypes = [...new Set([...DEFAULT_DOCUMENT_TYPES, ...documentTypes.map(({ name }) => name).filter((name) => !["PREPRE", "REGISTRO"].includes(name.toLocaleUpperCase("es-MX")))])].sort((a, b) => a.localeCompare(b, "es"));
  const availableAgencies = [...new Set([...DEFAULT_AGENCIES, ...agencies.map(({ name }) => name)].filter((name) => !isObsoleteAgencyName(name)))].sort((a, b) => a.localeCompare(b, "es"));
  // Reporting must include every catalog agency, even older names unavailable
  // for new captures, so existing documents can still be filtered accurately.
  const reportAgencyNames = agencies.map(({ name }) => name).sort((a, b) => a.localeCompare(b, "es"));
  // El reporte y el panel deben partir de la misma lista de documentos actuales.
  // Usar el historial como fuente hacía que faltaran documentos cuando la consulta
  // de movimientos alcanzaba el límite de filas de Supabase.
  const matchingReportDocuments = latestReportDocuments.filter((movement) => {
    if (!movement.documents || movement.documents.archived_at) return false;
    const caseNumber = movement.documents?.case_files?.number ?? "";
    return matchesReportDateRange(movement.date_key, reportStart, reportEnd)
      && (!reportStatus || movement.documents.status === reportStatus)
      && (!reportType || movement.documents?.document_types?.name === reportType)
      && (!reportAgency || movement.documents?.agencies?.name === reportAgency)
      && (!reportLawyer || movement.documents?.lawyer_id === reportLawyer)
      && (!reportAuxiliary || movement.documents?.auxiliary_id === reportAuxiliary)
      && (!reportAlert || movement.documents.due?.category === reportAlert || movement.documents.due?.state === reportAlert)
      && (!reportCase.trim() || caseNumber.toLocaleLowerCase("es-MX").includes(reportCase.trim().toLocaleLowerCase("es-MX")));
  });
  const filteredReportDocuments = sortByElapsedTime(matchingReportDocuments, reportDaySort, (movement) => movement.occurred_at, currentTime);
  const hasActiveAdvancedReportFilters = Boolean(reportAlert || reportType || reportAgency || reportLawyer || reportAuxiliary || reportDaySort);
  const activeAdvancedReportFilterCount = [reportAlert, reportType, reportAgency, reportLawyer, reportAuxiliary, reportDaySort].filter(Boolean).length;
  const hasActiveReportFilters = Boolean(hasActiveAdvancedReportFilters || reportCase.trim() || reportStart || reportEnd || reportStatus);
  const casePreviewDocuments = casePreview
    ? documents.filter((document) => document.case_files.number === casePreview)
    : [];
  const caseStatusSummary = statusCards
    .map(([status, label]) => [status, label, casePreviewDocuments.filter((document) => document.status === status).length])
    .filter(([, , count]) => count > 0);
  const normalizedReceiptCaseSearch = receiptCaseSearch.trim().toLocaleLowerCase("es-MX");
  const receiptDocuments = activeView !== "boletas" ? [] : documents.filter((document) => document.status === "EN_OFICINA" && (!normalizedReceiptCaseSearch || document.case_files.number.toLocaleLowerCase("es-MX").includes(normalizedReceiptCaseSearch)));
  const latestReceiptFor = (documentId) => reportIndexes.receipts.get(documentId);
  const storagePercentage = storageUsage === null ? 0 : Math.min(100, (storageUsage / DATABASE_STORAGE_LIMIT_BYTES) * 100);
  const storageStatus = storageLevel(storagePercentage);
  const viewTitles = {
    panel: ["PANEL PRINCIPAL", "Trabajo de hoy"],
    alta: ["CAPTURA", "Alta de expedientes y documentos"],
    escanear: ["OPERACIÓN RÁPIDA", "Escanear documentos"],
    boletas: ["ENVÍO", "Capturar boletas"],
    consulta: ["CONSULTA", "Buscar documentos"],
    reportes: ["ANÁLISIS", "Reportes"],
    catalogos: ["CONFIGURACIÓN", "Catálogos"],
    usuarios: ["SEGURIDAD", "Usuarios"],
    archivados: ["CONTROL", "Documentos archivados"],
  };
  const caseFeedback = <>
    {message?.scope === "caseCreation" && <div role={message.type === "error" ? "alert" : "status"} aria-live={message.type === "error" ? undefined : "polite"} className={`notice ${activeView === "alta" ? "" : "page-notice"} ${message.type}`}>{message.text}</div>}
    {pendingCaseCreation && <div className={activeView === "alta" ? "case-creation-verify" : "page-notice"}><ActionButton type="button" icon="check" className="secondary" onClick={verifyCaseCreation} disabled={busy}>{busy ? "Procesando expediente…" : "Verificar expediente"}</ActionButton></div>}
  </>;
  const manualMovementReady = scanMode === "ENVIADO" && receiptRequired;
  const showReceiptError = receiptRequired && !receiptNumber.trim();
  const qrEntryBlocked = documentSaveBlocked || Boolean(scanMode && receiptRequired);
  const scanReceiptField = <div>
    <label>{individualSend ? "Número de boleta" : scanMode ? "Número de boleta (excepto ISAI)" : "Número de boleta (solo para enviar)"}
      <input ref={scanReceiptRef} value={receiptNumber} disabled={documentSaveBlocked}
        onChange={(event) => setReceiptNumber(event.target.value)} maxLength="100"
        aria-invalid={showReceiptError || undefined}
        aria-describedby={showReceiptError ? "scan-receipt-error" : undefined} />
    </label>
    {showReceiptError && <p id="scan-receipt-error" className="notice error" role="alert">Escribe el número de boleta antes de registrar el envío.</p>}
  </div>;

  return (
    <WorkspaceShell activeView={activeView} eyebrow={viewTitles[activeView][0]} title={viewTitles[activeView][1]}
      navigation={[["panel", "Panel"], ...(canOperate ? [["alta", "Alta"], ["boletas", "Boletas"], ["escanear", "Escanear"]] : []), ["consulta", "Buscar"], ["reportes", "Reportes"], ["archivados", "Archivados"], ...(canManageAll ? [["catalogos", "Catálogos"], ["usuarios", "Usuarios"]] : [])]}
      onNavigate={openView} username={currentUsername} roleLabel={ROLE_LABELS[currentRole]} onSignOut={() => supabase.auth.signOut()}
      search={search} onSearch={value => {
        if (activeView !== "consulta") {
          clearSearch();
          openView("consulta");
        }
        setExactCase(false);
        setSearch(value);
      }} overdueCount={overdueCount}
      priorityNotice={activeView === "panel" && (overdueSentDocuments.length > 0 || overdueRejectedDocuments.length > 0) && <section className="overdue-alert overdue-alert-priority" role="alert" aria-label="Documentos que requieren atención">
        <div className="overdue-alert-copy"><Icon name="bell" className="overdue-alert-icon" /><div><h3>Documentos con seguimiento vencido</h3><p>Abre los reportes para darles seguimiento.</p></div></div>
        <div className="overdue-alert-actions">
          {overdueSentDocuments.length > 0 && <button type="button" onClick={() => { clearReportFilters(); setReportAdvancedOpen(true); setReportAlert("SENT_OVERDUE"); setActiveView("reportes"); }}><strong>{overdueSentDocuments.length}</strong><span>Enviados vencidos</span><small>Registro: más de 30 días · Tesorería: más de 15 días</small></button>}
          {overdueRejectedDocuments.length > 0 && <button type="button" onClick={() => { clearReportFilters(); setReportAdvancedOpen(true); setReportAlert("REJECTED_OVERDUE"); setActiveView("reportes"); }}><strong>{overdueRejectedDocuments.length}</strong><span>Rechazados vencidos</span><small>Más de 5 días en rechazo</small></button>}
        </div>
      </section>}
      summaries={[{ label: "Documentos", value: summaryCounts.documents, icon: "document" }, { label: "Autorizados", value: summaryCounts.authorized, icon: "check" }, { label: "Enviados", value: summaryCounts.sent, icon: "clock" }]}>
      {["panel", "consulta"].includes(activeView) && <div className="office-refresh">
        <span>Última carga a las {new Date(dataLoad.loadedAt).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })}</span>
        <button className="secondary" disabled={!canRefresh} onClick={refreshOffice}>Actualizar datos</button>
        {selectedQrIds.length > 0 && <span>Quita la selección de QR para actualizar.</span>}
      </div>}
      {activeView === "panel" && <section className="dashboard-view">
        <section className="due-board" aria-label="Plazos de seguimiento">
          <div><h2>Vencimientos</h2><p>Aviso desde 3 días antes · Abre un grupo para filtrar por abogado o auxiliar.</p></div>
          {["ON_TIME","SOON","LATE","UNSET"].map(state => {
            const count = documents.filter(item => item.due?.state === state).length;
            if (state === "UNSET" && !count) return null;
            return <button key={state} data-due={state} onClick={() => {
              clearReportFilters();
              setReportAdvancedOpen(true);
              setReportAlert(state);
              setActiveView("reportes");
            }}><span>{deadlineLabels[state]}</span><strong>{count}</strong></button>;
          })}
        </section>
        <div className="day-grid">
          <section className="day-list" aria-label="Seguimiento de documentos">
            <header>
              <h2>{overdueCount ? "Seguimiento vencido" : upcoming ? "Por vencer" : "Próximos envíos"}</h2>
              <p>{overdueCount ? "Mayor retraso primero." : upcoming ? "Ordenados por días restantes." : "Sin seguimientos vencidos."}</p>
            </header>
            {priorityDocuments.map(item => {
              const days = elapsedDays(item.last_movement_at, currentTime);
              return <button key={item.id} className="day-row" onClick={() => openCasePreview(item.case_files.number)}>
                <span><strong>Exp. {item.case_files.number}</strong><small>{formatDocumentName(item)}</small></span>
                <span><b>{formatStatus(item.status)}</b><small>{item.agencies.name}</small></span>
                <span className={overdueCount ? "day-late" : ""}>{item.due ? <DeadlineBadge item={item}/> : !Number.isFinite(days) ? "Sin fecha" : days === 0 ? "Hoy" : days === 1 ? "1 día" : days + " días"}</span>
                <span aria-hidden="true">›</span>
              </button>;
            })}
            {!priorityDocuments.length && <p className="day-empty">No hay documentos pendientes de envío.</p>}
            {priorityTotal > priorityDocuments.length && <footer>Se muestran 5 de {priorityTotal}. {upcoming ? "Abre Por vencer para consultar el resto." : overdueCount ? "Abre los reportes de vencidos para ver el resto." : "Selecciona Listos para enviar para ver el resto."}</footer>}
          </section>
          {canOperate && <section className="day-actions" aria-label="Acciones principales">
            <h2>Acciones rápidas</h2>
            {[
              ["alta", "plus", "Nuevo expediente"],
              ["escanear", "scan", "Escanear"],
              ["boletas", "ticket", "Capturar boletas"],
            ].map(([view, icon, label]) => <button key={view} onClick={() => openView(view)}><Icon name={icon} />{label}</button>)}
          </section>}
        </div>
        <section className="day-summary" aria-label="Resumen de documentos">
          <h2>Documentos por estatus</h2>
          <div>{statusCards.map(([status, label]) => (
            <button key={status} onClick={() => { clearSearch(); setStatusFilter(status); setActiveView("consulta"); }}>
              <strong>{summaryCounts.byStatus.get(status) ?? 0}</strong>{label}
            </button>
          ))}</div>
        </section>
        {currentRole === "admin" && <section className={`storage-card ${storageStatus.className}`} aria-label="Almacenamiento de la base de datos">
          <div className="storage-details"><h3>Espacio utilizado por RASTREADOC</h3><strong>{storageError ? "No disponible" : storageUsage === null ? "Consultando…" : `${formatStorageSize(storageUsage)} de ${formatStorageSize(DATABASE_STORAGE_LIMIT_BYTES)}`}</strong>{!storageError && storageUsage !== null && <><div className="storage-meter" role="progressbar" aria-label="Porcentaje de almacenamiento utilizado" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(storagePercentage)}><span style={{ width: `${storagePercentage}%` }} /></div><p className="storage-reading"><b>{storagePercentage.toFixed(1)}% utilizado</b> · Quedan aproximadamente {formatStorageSize(Math.max(0, DATABASE_STORAGE_LIMIT_BYTES - storageUsage))}</p><p className="storage-alert">{storageStatus.message}</p></>}<p>Incluye expedientes, documentos, movimientos, usuarios y catálogos. Límite configurado: {formatStorageSize(DATABASE_STORAGE_LIMIT_BYTES)}.</p></div>
          <button className="secondary" onClick={refreshStorageUsage}>Actualizar</button>
        </section>}
      </section>}
      {activeView === "alta" && <>
      <div className="workspace-grid">
      <div className="case-creation-column">
      <form className="panel case-panel" onSubmit={createCaseFile}>
        <div>
          <h2>Nuevo expediente</h2>
          <p>Si ya existe, puedes seleccionarlo aquí o buscarlo en Agregar documento.</p>
        </div>
        <label>Número de expediente<input value={number} onChange={(event) => { clearCaseNotice(); setNumber(event.target.value); }} placeholder="Ejemplo: 2548/2026" autoFocus required disabled={documentSaveBlocked} /></label>
        {knownCase && <div className="capture-note">Ya existe · {knownCase.number}</div>}
        <ActionButton type="submit" icon="check" disabled={documentSaveBlocked}>{busy ? "Guardando…" : knownCase ? "Usar expediente existente" : "Guardar expediente"}</ActionButton>
      </form>
      {caseFeedback}
      </div>
      <SectionErrorBoundary render={() => (
      <form className="panel case-panel" onSubmit={createDocument}>
        <div><h2>Agregar documento</h2><p>Elige un expediente y completa los datos para generar el QR.</p></div>
        <fieldset className="document-fields" disabled={documentSaveBlocked}>
        <label>Buscar expediente<input ref={caseSearchRef} list="case-files" value={caseSearch} onChange={(event) => { selectCaptureCase(event.target.value); if (message?.scope === "caseSearch") setMessage(null); }} placeholder="Escribe o selecciona el número completo" aria-invalid={message?.scope === "caseSearch" || undefined} aria-describedby={message?.scope === "caseSearch" ? "case-search-error" : undefined} required /></label>
        {message?.scope === "caseSearch" && <p id="case-search-error" className="notice error" role="alert">{message.text}</p>}
        <datalist id="case-files">{caseFiles.map((caseFile) => <option key={caseFile.id} value={caseFile.number} />)}</datalist>
        {selectedCase ? <div className="capture-note" aria-live="polite">
          <strong>Expediente {selectedCase.number}</strong>
          <span>{caseDocuments.length === 1 ? "1 documento activo" : caseDocuments.length + " documentos activos"}</span>
        </div> : caseSearch.trim() && <div className="capture-note capture-warning">Selecciona un número completo de la lista o guárdalo en Nuevo expediente.</div>}
        <label>Tipo de documento<select value={documentType} onChange={(event) => changeDocumentType(event.target.value)} required><option value="">Seleccionar tipo</option>{availableDocumentTypes.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
        {previousDocument && !lawyerId && !auxiliaryId && <button type="button" className="secondary reuse-team" onClick={() => {
          setLawyerId(previousDocument.lawyer_id);
          setAuxiliaryId(previousDocument.auxiliary_id);
        }}>Usar responsables de {formatDocumentName(previousDocument)}<small>{previousDocument.lawyers.name} · {previousDocument.auxiliaries.name}</small></button>}
        <div className="capture-team">
        <label>Abogado<select value={lawyerId} onChange={(event) => setLawyerId(event.target.value)} required><option value="">Seleccionar abogado</option>{lawyers.map((lawyer) => <option key={lawyer.id} value={lawyer.id}>{lawyer.name}</option>)}</select></label>
        <label>Auxiliar<select value={auxiliaryId} onChange={(event) => setAuxiliaryId(event.target.value)} required><option value="">Seleccionar auxiliar</option>{auxiliaries.map((auxiliaryRecord) => <option key={auxiliaryRecord.id} value={auxiliaryRecord.id}>{auxiliaryRecord.name}</option>)}</select></label>
        </div>
        <label>Identificador para distinguirlo (opcional)<input value={documentLabel} onChange={(event) => setDocumentLabel(event.target.value)} placeholder="Ejemplo: Original, Copia 1, Segundo certificado" maxLength="120" /></label>
        {isDeedType(documentType) && <div className="deed-entry-list">
          {deedEntries.map((entry, index) => <fieldset className="deed-entry" key={index}>
            <legend>Datos de Lote {index + 1}</legend>
            <div className="deed-fields">
              <label>Folio forma<input value={entry.folio_forma} onChange={(event) => updateDeedEntry(index, "folio_forma", event.target.value)} maxLength="120" required /></label>
              <label>Municipio<input list="municipality-options" value={entry.municipality} onChange={(event) => updateDeedEntry(index, "municipality", event.target.value)} placeholder="Selecciona o escribe otro municipio" maxLength="120" required /></label>
              <label>No. de Exp. Catastral<input value={entry.cadastral_file_number} onChange={(event) => updateDeedEntry(index, "cadastral_file_number", event.target.value)} maxLength="120" required /></label>
            </div>
            {deedEntries.length > 1 && <button type="button" className="secondary remove-deed-entry" onClick={() => setDeedEntries((current) => current.filter((_, entryIndex) => entryIndex !== index))}>Quitar este grupo</button>}
          </fieldset>)}
          <button type="button" className="secondary" onClick={() => setDeedEntries((current) => [...current, emptyDeedEntry()])}>+ Agregar otro folio, municipio y expediente catastral</button>
        </div>}
        <datalist id="municipality-options">{municipalities.map((item) => <option key={item.id} value={item.name} />)}</datalist>
        {documentType === "OTROS" ? <label>Dependencia manual<input list="agency-options" value={agency} onChange={(event) => setAgency(event.target.value)} placeholder="Escribe o selecciona dependencia" required /></label> : <label>Dependencia automática<select value={agency} onChange={(event) => setAgency(event.target.value)} required disabled={Boolean(DOCUMENT_AGENCY_MAP[documentType.toLocaleUpperCase("es-MX")])}><option value="">Seleccionar dependencia</option>{availableAgencies.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>}
        <datalist id="agency-options">{availableAgencies.map((name) => <option key={name} value={name} />)}</datalist>
        {conflictingCase && selectedCase && <div className="capture-note capture-warning">
          Hay otro número en Nuevo expediente. Guárdalo o descártalo antes de continuar.
          <button type="button" className="secondary" onClick={() => setNumber("")}>Descartar número y usar {selectedCase.number}</button>
        </div>}
        <ActionButton type="submit" icon="plus" disabled={busy || !selectedCase || conflictingCase}>{busy ? "Guardando…" : "Agregar documento"}</ActionButton>
        </fieldset>
      </form>
      )} />
      </div>
      {lastCreatedDocument && !lastCreatedDocument.archived_at && <section className="panel recent-qr" aria-label="Último documento guardado">
        <div><p className="eyebrow">DOCUMENTO GUARDADO</p><strong>{lastCreatedDocument.case_files.number} · {formatDocumentName(lastCreatedDocument)}</strong><p>Puedes abrir e imprimir su QR desde aquí.</p></div>
        <button onClick={() => showQr(lastCreatedDocument)} disabled={Boolean(qrTask)}><Icon name="qr" />Ver e imprimir QR</button>
      </section>}
      </>}
      {message && !["caseCreation", "caseSearch"].includes(message.scope) && !(message.scope === "documentDeletion" && deletePreview) && <div role={message.type === "error" ? "alert" : "status"} aria-live={message.type === "error" ? undefined : "polite"} className={`notice page-notice ${message.type}`}>{message.text}</div>}
      {pendingSave && <div className="page-notice"><button className="secondary" onClick={verifyPendingSave} disabled={busy}>{busy ? "Verificando…" : "Verificar guardado"}</button></div>}
      {pendingCreation && <div className="page-notice"><button className="secondary" onClick={verifyDocumentCreation} disabled={busy}>{busy ? "Verificando…" : "Verificar alta"}</button></div>}
      {activeView !== "alta" && caseFeedback}
      {qrTask && <p className="page-notice" aria-live="polite">Preparando QR: {qrTask.done} de {qrTask.total}.</p>}

      {activeView === "boletas" && <section className="receipt-section standalone">
        <div className="receipt-heading">
          <div><h2>Capturar boletas de documentos enviados</h2><p>Usa esta pantalla cuando los documentos ya se quedaron en la dependencia y solo recibiste la boleta.</p></div>
          <strong>{receiptDocuments.length} listos</strong>
        </div>
        <label>Buscar expediente<input list="receipt-case-files" value={receiptCaseSearch} onChange={(event) => setReceiptCaseSearch(event.target.value)} placeholder="Escribe parte del número de expediente" /></label>
        <datalist id="receipt-case-files">{caseFiles.map((caseFile) => <option key={caseFile.id} value={caseFile.number} />)}</datalist>
        {receiptDocuments.length === 0 ? <p className="empty-state">No hay documentos listos para enviar con esa búsqueda.</p> : <div className="receipt-list">
          {receiptDocuments.map((document) => (
            <article className="receipt-row" key={document.id}>
              <div><strong>{document.case_files.number} · {formatDocumentName(document)}</strong><span>{document.agencies.name}</span></div>
              {isIsaiDocument(document) ? <span>ISAI no requiere número de boleta.</span> : <label>Número de boleta<input id={`receipt-number-${document.id}`} value={receiptDrafts[document.id] ?? ""} disabled={documentSaveBlocked} onChange={(event) => {
                const value = event.target.value;
                setReceiptDrafts((current) => ({ ...current, [document.id]: value }));
                if (receiptErrorDocumentId === document.id && value.trim()) setReceiptErrorDocumentId(null);
              }} placeholder="Ejemplo: B-12345" maxLength="100" aria-invalid={receiptErrorDocumentId === document.id || undefined} aria-describedby={receiptErrorDocumentId === document.id ? `receipt-error-${document.id}` : undefined} />{receiptErrorDocumentId === document.id && <span id={`receipt-error-${document.id}`} className="notice error receipt-field-error" role="alert">Escribe el número de boleta antes de marcar el documento como enviado.</span>}</label>}
              <button onClick={() => registerReceiptSend(document)} disabled={documentSaveBlocked}>{isIsaiDocument(document) ? "Marcar ENVIADO sin boleta" : "Marcar ENVIADO"}</button>
            </article>
          ))}
        </div>}
      </section>}
      {activeView === "escanear" && <section className="scanner-section standalone">
        <div className="scanner-heading">
          {individualSend ? <h2 ref={individualSendHeadingRef} tabIndex={-1}>Registrar envío de un documento</h2> : <h2>Escanea o captura un código QR</h2>}
        </div>
        {!individualSend && <>
        <div className="scan-modes" role="group" aria-label="Operación automática al escanear">
          {[["", "Manual"], ["ENVIADO", "ENVIADO"], ["AUTORIZADO", "AUTORIZADO"], ["RECHAZADO", "RECHAZADO"]].map(([status, label]) => (
            <button aria-pressed={scanMode === status} className={scanMode === status ? "active" : ""} key={status} onClick={() => activateScanMode(status)} disabled={documentSaveBlocked || manualMovementReady}>{label}</button>
          ))}
        </div>
        <div className="scan-guidance" aria-live="polite">
          <strong>{manualMovementReady ? "Envío pendiente de confirmar" : scanMode ? `Modo activo: ${formatStatus(scanMode)}. Cada lectura se guardará automáticamente.` : "Sin modo automático: Escanea y revisa el documento antes de elegir el movimiento."}</strong>
          {scanMode === "ENVIADO" && <span>Los envíos posteriores se registran como reingresos. ISAI no requiere boleta.</span>}
          {scanMode === "RECHAZADO" && <span>El motivo se conserva para el siguiente rechazo. Las observaciones se aplican solo a esta lectura.</span>}
        </div>
        {manualMovementReady && scannedDocument && <div className="scan-target">
          <strong>Exp. {scannedDocument.case_files.number} · {formatDocumentName(scannedDocument)}</strong>
          <span>{scannedDocument.agencies.name} · {formatStatus(scannedDocument.status)}</span>
          <span>Último movimiento · {formatOfficeDateTime(scannedDocument.last_movement_at)}</span>
          {isOutsideOffice(scannedDocument.status) && <span>Tiempo fuera · {formatTimeOutside(scannedDocument.last_movement_at, currentTime)}</span>}
        </div>}
        {scanMode === "ENVIADO" && <div className="quick-rejection">{scanReceiptField}<label>Observaciones (opcional)<input value={movementNotes} disabled={documentSaveBlocked} onChange={(event) => setMovementNotes(event.target.value)} /></label></div>}
        {scanMode === "RECHAZADO" && <div className="quick-rejection"><label>Motivo para estos rechazos (opcional)<input value={rejectionReason} disabled={documentSaveBlocked} onChange={(event) => setRejectionReason(event.target.value)} maxLength="250" /></label><label>Observaciones (opcional)<input value={movementNotes} disabled={documentSaveBlocked} onChange={(event) => setMovementNotes(event.target.value)} /></label></div>}
        {manualMovementReady && scannedDocument ? <div className="scan-confirm">
          <button disabled={documentSaveBlocked || (!isIsaiDocument(scannedDocument) && !receiptNumber.trim())} onClick={() => registerMovement("ENVIADO")}>Registrar ENVIADO</button>
          <button className="secondary" disabled={documentSaveBlocked} onClick={() => resetScanner()}>Cancelar envío</button>
        </div> : <form className="scan-form" onSubmit={scanDocument}>
          <input ref={scanInputRef} value={scanToken} onChange={(event) => setScanToken(event.target.value)} placeholder="Escanea el QR aquí" aria-label="Código QR" disabled={qrEntryBlocked} />
          <ActionButton type="submit" icon="scan" disabled={documentSaveBlocked}>{busy || processingScan ? "Procesando…" : scanMode ? "Registrar lectura" : "Buscar documento"}</ActionButton>
        </form>}
        {scanMode && !manualMovementReady && <p className="scan-mode-help">Espera la confirmación antes de escanear el siguiente documento.</p>}
        </>}
        {scannedDocument && !manualMovementReady && (
          <div ref={scanResultRef} className="scan-result" role="region" aria-label={`Documento encontrado en expediente ${scannedDocument.case_files.number}`} tabIndex={-1}>
            <h3>Última lectura</h3>
            <div className="document-summary">
              <div><span>Expediente</span><strong>{scannedDocument.case_files.number}</strong></div>
              <div><span>Documento</span><strong>{formatDocumentName(scannedDocument)}</strong></div>
              <div><span>Dependencia</span><strong>{scannedDocument.agencies.name}</strong></div>
              <div><span>Estatus actual</span><strong className="status-pill" data-status={scannedDocument.status}>{formatStatus(scannedDocument.status)}</strong></div>
              <div><span>Último movimiento</span><strong>{formatOfficeDateTime(scannedDocument.last_movement_at)}</strong></div>
              {isOutsideOffice(scannedDocument.status) && <div><span>Tiempo fuera</span><strong>{formatTimeOutside(scannedDocument.last_movement_at, currentTime)}</strong></div>}
            </div>
            {!scanMode && <div className="movement-fields">
              {!isIsaiDocument(scannedDocument) && scanReceiptField}
              {!individualSend && <label>Motivo del rechazo (opcional)<input value={rejectionReason} disabled={documentSaveBlocked} onChange={(event) => setRejectionReason(event.target.value)} maxLength="250" /></label>}
              <label>Observaciones (opcional)<input value={movementNotes} disabled={documentSaveBlocked} onChange={(event) => setMovementNotes(event.target.value)} /></label>
            </div>}
            {individualSend ? <div className="movement-actions">
              <button onClick={() => registerMovement("ENVIADO")} disabled={documentSaveBlocked}><Icon name="send" />Registrar envío</button>
              <button className="secondary" onClick={() => openView("consulta")} disabled={documentSaveBlocked}>Cancelar envío</button>
            </div> : !scanMode && <div className="movement-actions">
              <button onClick={() => registerMovement("ENVIADO")} disabled={documentSaveBlocked}><Icon name="send" />Enviar</button>
              <button onClick={() => registerMovement("EN_OFICINA")} disabled={documentSaveBlocked}><Icon name="history" />Recibir en oficina</button>
              <button onClick={() => registerMovement("AUTORIZADO")} disabled={documentSaveBlocked}><Icon name="check" />Autorizar</button>
              <button className="danger-button" onClick={() => registerMovement("RECHAZADO")} disabled={documentSaveBlocked}><Icon name="close" />Rechazar</button>
            </div>}
          </div>
        )}
      </section>}
      {activeView === "consulta" && <section className="documents-section standalone">
        <div className="documents-heading"><div><p className="eyebrow">CONSULTA</p><h2>{exactCase ? `Expediente ${search}` : "Todos los documentos"}</h2>
          {exactCase && <button className="secondary" onClick={clearSearch}>Ver todos los documentos</button>}</div><button className="secondary" onClick={printSelectedQrLabels} disabled={Boolean(qrTask)}><Icon name="print" />Imprimir QR seleccionados ({selectedQrIds.length})</button></div>
        <p className="search-hint">Busca por expediente, documento, dependencia, abogado, auxiliar, folio forma, municipio, expediente catastral o boleta.</p>
        <div className="document-filters">
          <select aria-label="Filtrar por dependencia" value={searchAgency} onChange={event => setSearchAgency(event.target.value)}>
            <option value="">Todas las dependencias</option>
            {reportAgencyNames.map(name => <option key={name} value={name}>{name}</option>)}
          </select>
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filtrar por estatus">
            <option value="">Todos los estatus</option>
            {statusCards.map(([status, label]) => <option value={status} key={status}>{label}</option>)}
          </select>
          <select value={searchDaySort} onChange={(event) => setSearchDaySort(event.target.value)} aria-label="Ordenar por días en estatus">
            <option value="">Orden original</option>
            <option value="desc">Más días primero</option>
            <option value="asc">Menos días primero</option>
          </select>
        </div>
        <div className="search-results-bar">
          <strong aria-live="polite" aria-atomic="true">{filteredDocuments.length === 1 ? "1 documento" : filteredDocuments.length + " documentos"}</strong>
          {!exactCase && (search || searchAgency || statusFilter || searchDaySort) && <button className="secondary" onClick={clearSearch}>Limpiar filtros</button>}
        </div>
        {caseSearchResults.length > 0 && <div className="documents-list case-search-results" aria-label="Expedientes encontrados">
          {caseSearchResults.map((caseFile) => (
            <article className="document-row case-search-row" key={caseFile.id}>
              <div className="document-row-main"><div><strong>Expediente {caseFile.number}</strong><span>{caseFile.activeDocumentCount === 0 ? "Sin documentos activos" : caseFile.activeDocumentCount === 1 ? "1 documento activo; no coincide con los filtros actuales." : `${caseFile.activeDocumentCount} documentos activos; ninguno coincide con los filtros actuales.`}</span></div></div>
              <div className="row-actions"><button type="button" onClick={() => openCasePreview(caseFile.number)}><Icon name="document" />Ver expediente</button></div>
            </article>
          ))}
        </div>}
        {filteredDocuments.length === 0 && caseSearchResults.length === 0 && <p className="empty-state">{normalizedSearch ? "No hay documentos que coincidan con la búsqueda." : statusFilter ? "No hay documentos con el estatus seleccionado." : "No hay documentos registrados."}</p>}
        {filteredDocuments.length > 0 && (
          <div className="documents-list">
            {filteredDocuments.map((document) => (
              <article className="document-row" data-status={document.status} key={document.id}>
                <div className="document-row-main">{document.status === "EN_OFICINA" && <label className="qr-select"><input type="checkbox" checked={selectedQrIds.includes(document.id)} onChange={() => toggleQrSelection(document.id)} /> QR</label>}<div><strong>{document.case_files.number} · {formatDocumentName(document)}</strong><DeadlineBadge item={document}/>{matchDetails.has(document.id) && <span className="search-match">{matchDetails.get(document.id)}</span>}<span>{document.agencies.name} — {formatStatus(document.status)}</span>{["EN_OFICINA", "RECHAZADO", "ENVIADO", "REENVIADO"].includes(document.status) && <span className="time-outside">{statusTimeLabel(document.status)}: {formatTimeOutside(document.last_movement_at, currentTime)}</span>}</div></div>
                <div className="row-actions"><button onClick={() => openCasePreview(document.case_files.number)}><Icon name="document" />Ver expediente</button>{canOperate && document.status === "RECHAZADO" && <button onClick={() => markRejectedDocumentReady(document)} disabled={documentSaveBlocked}>Listo para enviar</button>}{canOperate && document.status !== "RECHAZADO" && <button onClick={() => prepareSend(document)}><Icon name="send" />Registrar envío</button>}{canManageAll && <button className="secondary" onClick={() => prepareCorrection(document)}><Icon name="edit" />Editar</button>}<button className="secondary" onClick={() => showHistory(document)} disabled={busy}><Icon name="history" />Historial</button><button className="secondary" onClick={() => showQr(document)}><Icon name="qr" />Ver QR</button>{canManageAll && <button className="archive-button" onClick={() => archiveDocument(document)}><Icon name="archive" />Archivar</button>}</div>
              </article>
            ))}
          </div>
        )}
      </section>}
      {activeView === "reportes" && <section className="reports-section">
        <ReportViews currentTime={currentTime} allowed={canManageAll} profiles={profiles} documents={documents} lawyers={lawyers} auxiliaries={auxiliaries} openCase={openCasePreview}>
        <div className="reports-heading"><div><p className="eyebrow">DOCUMENTOS ACTUALES</p><h2>Seguimiento de documentos</h2></div><strong>{reportRangeError ? "Revisa las fechas" : `${filteredReportDocuments.length} documentos`}</strong></div>
        <p className="report-timezone">Fechas y horas de la Ciudad de México.</p>
        <div className="report-actions"><ActionButton icon="print" onClick={() => openPrintableReport(true)} disabled={Boolean(reportRangeError)}>Imprimir</ActionButton><ActionButton icon="spreadsheet" className="secondary export-excel" onClick={exportReportToExcel} disabled={Boolean(reportRangeError)}>Descargar CSV para Excel</ActionButton><ActionButton icon="pdf" className="secondary export-pdf" onClick={() => openPrintableReport(false)} disabled={Boolean(reportRangeError)}>Vista para guardar como PDF</ActionButton></div>
        {reportRangeError && <p role="alert" className="notice error">{reportRangeError}</p>}
        {!reportRangeError && <ReportSummary rows={filteredReportDocuments}
          onAgency={name => { setReportAdvancedOpen(true); setReportAgency(current => current === name ? "" : name); }}
          alert={reportAlert} onAlert={value => { setReportAdvancedOpen(true); setReportAlert(value); }} />}
        <div className="report-filters report-primary-filters">
          <label>Expediente<input list="report-case-files" value={reportCase} onChange={(event) => setReportCase(event.target.value)} placeholder="Escribe parte del número" /></label>
          <datalist id="report-case-files">{caseFiles.map((caseFile) => <option key={caseFile.id} value={caseFile.number} />)}</datalist>
          <label>Desde<input type="date" value={reportStart} onChange={(event) => setReportStart(event.target.value)} /></label>
          <label>Hasta<input type="date" value={reportEnd} onChange={(event) => setReportEnd(event.target.value)} /></label>
          <label>Estatus<select value={reportStatus} onChange={(event) => setReportStatus(event.target.value)}><option value="">Todos</option>{statusCards.map(([status, label]) => <option key={status} value={status}>{label}</option>)}</select></label>
        </div>
        <details className="report-advanced-filters" open={reportAdvancedOpen} onToggle={(event) => setReportAdvancedOpen(event.currentTarget.open)}>
          <summary><span>Más filtros{activeAdvancedReportFilterCount > 0 && <span className="report-filter-count">{activeAdvancedReportFilterCount} activos</span>}</span><small>Seguimiento, tipo, dependencia, abogado, auxiliar y orden.</small></summary>
          <div className="report-filters report-secondary-filters">
          <label>Seguimiento<select value={reportAlert} onChange={(event) => setReportAlert(event.target.value)}><option value="">Todos los documentos</option>{Object.entries(deadlineLabels).map(([value,label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>Tipo de documento<select value={reportType} onChange={(event) => setReportType(event.target.value)}><option value="">Todos</option>{availableDocumentTypes.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
          <label>Dependencia<select value={reportAgency} onChange={(event) => setReportAgency(event.target.value)}><option value="">Todas</option>{reportAgencyNames.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
          <label>Abogado<select value={reportLawyer} onChange={(event) => setReportLawyer(event.target.value)}><option value="">Todos</option>{lawyers.map((lawyer) => <option key={lawyer.id} value={lawyer.id}>{lawyer.name}</option>)}</select></label>
          <label>Auxiliar<select value={reportAuxiliary} onChange={(event) => setReportAuxiliary(event.target.value)}><option value="">Todos</option>{auxiliaries.map((auxiliaryRecord) => <option key={auxiliaryRecord.id} value={auxiliaryRecord.id}>{auxiliaryRecord.name}</option>)}</select></label>
          <label>Ordenar por días<select value={reportDaySort} onChange={(event) => setReportDaySort(event.target.value)}><option value="">Orden original</option><option value="desc">Más días primero</option><option value="asc">Menos días primero</option></select></label>
          </div>
        </details>
        {hasActiveReportFilters && <button type="button" className="secondary report-clear-filters" onClick={clearReportFilters}>Limpiar filtros</button>}
        <p className="report-table-hint">Desplázate horizontalmente para ver todas las columnas.</p>
        <div className="report-table-wrap" role="region" aria-label="Tabla de reportes" tabIndex={0}><table className="report-table"><thead><tr><th>Último movimiento</th><th>Días en estatus</th><th>Expediente</th><th>Auxiliar</th><th>Documento</th><th>Folio forma</th><th>Municipio</th><th>No. de Exp. Catastral</th><th>Abogado</th><th>Dependencia</th><th>Estatus actual</th><th>Número de boleta</th></tr></thead><tbody>
          {filteredReportDocuments.map((movement) => <tr key={movement.id}><td>{movement.date_label}</td><td><strong>{elapsedDays(movement.occurred_at, currentTime)}</strong><DeadlineBadge item={movement.documents}/></td><td><button className="report-case-link" onClick={() => openCasePreview(movement.documents.case_files.number)}>{movement.documents.case_files.number}</button></td><td>{movement.documents?.auxiliaries?.name || "—"}</td><td>{movement.documents ? formatDocumentName(movement.documents) : ""}</td><td>{deedColumn(movement.documents, "folio_forma") || "—"}</td><td>{deedColumn(movement.documents, "municipality") || "—"}</td><td>{deedColumn(movement.documents, "cadastral_file_number") || "—"}</td><td>{movement.documents?.lawyers?.name || "—"}</td><td>{movement.documents?.agencies?.name}</td><td><strong className="document-status" data-status={movement.documents?.status}>{formatStatus(movement.documents?.status)}</strong></td><td>{movement.receipt_number || "—"}</td></tr>)}
          {filteredReportDocuments.length === 0 && <tr><td colSpan="12">{reportRangeError ? "Revisa el rango de fechas." : "No hay documentos que coincidan con estos filtros."}</td></tr>}
        </tbody></table></div>
        </ReportViews>
      </section>}

      {activeView === "catalogos" && <section className="catalogs-section standalone">
        <div className="catalogs-heading"><div><h2>Datos de captura</h2><p>Administra tipos, dependencias, abogados, auxiliares y municipios desde un solo lugar.</p></div></div>
        {canManageAll && <DeadlineSettings agencies={agencies} setAgencies={setAgencies}/>}
        <div className="catalogs-grid">
          <form className="catalog-card" onSubmit={(event) => addCatalogItem(event, "document_types", newDocumentTypeName, setNewDocumentTypeName, setDocumentTypes, "Tipo de documento")}>
            <h3>Tipos de documento</h3>
            <label>Nuevo tipo<input value={newDocumentTypeName} onChange={(event) => setNewDocumentTypeName(event.target.value)} placeholder="Ejemplo: PODER" /></label>
            <button type="submit" disabled={busy}><Icon name="plus" />Agregar tipo</button>
            <div className="catalog-tags">{availableDocumentTypes.map((name) => {
              const record = documentTypes.find((item) => item.name.toLocaleUpperCase("es-MX") === name.toLocaleUpperCase("es-MX"));
              const isDefault = DEFAULT_DOCUMENT_TYPES.includes(name.toLocaleUpperCase("es-MX"));
              return <span key={name}>{name}{record && !isDefault && canManageAll && <button type="button" className="catalog-delete" onClick={() => deleteCatalogItem("document_types", record, setDocumentTypes, "Tipo de documento")} disabled={busy} aria-label={`Eliminar ${name}`} title={`Eliminar ${name}`}><Icon name="trash" /></button>}</span>;
            })}</div>
          </form>
          <form className="catalog-card" onSubmit={(event) => addCatalogItem(event, "agencies", newAgencyName, setNewAgencyName, setAgencies, "Dependencia")}>
            <h3>Dependencias</h3>
            <label>Nueva dependencia<input value={newAgencyName} onChange={(event) => setNewAgencyName(event.target.value)} placeholder="Ejemplo: SECRETARÍA" /></label>
            <button type="submit" disabled={busy}><Icon name="plus" />Agregar dependencia</button>
            <div className="catalog-tags">
              {agencies.map((record) => <span className={isObsoleteAgencyName(record.name) ? "catalog-invalid" : ""} key={record.id}>{record.name}{canManageAll && <button type="button" className="catalog-delete" onClick={() => deleteCatalogItem("agencies", record, setAgencies, "Dependencia")} disabled={busy} aria-label={`Eliminar ${record.name}`} title={`Eliminar ${record.name}`}><Icon name="trash" /></button>}</span>)}
              {DEFAULT_AGENCIES.filter((name) => !agencies.some((record) => record.name.toLocaleUpperCase("es-MX") === name.toLocaleUpperCase("es-MX"))).map((name) => <span key={name}>{name}</span>)}
            </div>
          </form>
          <form className="catalog-card" onSubmit={(event) => addCatalogItem(event, "lawyers", newLawyerName, setNewLawyerName, setLawyers, "Abogado")}>
            <h3>Abogados</h3>
            <label>Nombre del abogado<input value={newLawyerName} onChange={(event) => setNewLawyerName(event.target.value)} placeholder="Ejemplo: LIC. ANA PÉREZ" required /></label>
            <button type="submit" disabled={busy}><Icon name="plus" />Agregar abogado</button>
            <div className="catalog-tags">{lawyers.map((record) => <span key={record.id}>{record.name}{canManageAll && <button type="button" className="catalog-delete" onClick={() => deleteCatalogItem("lawyers", record, setLawyers, "Abogado")} disabled={busy} aria-label={`Eliminar ${record.name}`} title={`Eliminar ${record.name}`}><Icon name="trash" /></button>}</span>)}</div>
          </form>
          <form className="catalog-card" onSubmit={(event) => addCatalogItem(event, "auxiliaries", newAuxiliaryName, setNewAuxiliaryName, setAuxiliaries, "Auxiliar")}>
            <h3>Auxiliares</h3>
            <label>Nombre del auxiliar<input value={newAuxiliaryName} onChange={(event) => setNewAuxiliaryName(event.target.value)} placeholder="Ejemplo: MARÍA LÓPEZ" required /></label>
            <button type="submit" disabled={busy}><Icon name="plus" />Agregar auxiliar</button>
            <div className="catalog-tags">{auxiliaries.map((record) => <span key={record.id}>{record.name}{canManageAll && <button type="button" className="catalog-delete" onClick={() => deleteCatalogItem("auxiliaries", record, setAuxiliaries, "Auxiliar")} disabled={busy} aria-label={`Eliminar ${record.name}`} title={`Eliminar ${record.name}`}><Icon name="trash" /></button>}</span>)}</div>
          </form>
          <form className="catalog-card" onSubmit={(event) => addCatalogItem(event, "municipalities", newMunicipalityName, setNewMunicipalityName, setMunicipalities, "Municipio")}>
            <h3>Municipios</h3>
            <label>Nuevo municipio<input value={newMunicipalityName} onChange={(event) => setNewMunicipalityName(event.target.value)} placeholder="Escribe un municipio adicional" required /></label>
            <button type="submit" disabled={busy}><Icon name="plus" />Agregar municipio</button>
            <div className="catalog-tags">{municipalities.map((record) => <span key={record.id}>{record.name}{canManageAll && <button type="button" className="catalog-delete" onClick={() => deleteCatalogItem("municipalities", record, setMunicipalities, "Municipio")} disabled={busy} aria-label={`Eliminar ${record.name}`} title={`Eliminar ${record.name}`}><Icon name="trash" /></button>}</span>)}</div>
          </form>
        </div>
      </section>}

      {activeView === "usuarios" && <section className="users-section standalone">
        <div className="users-heading"><div><h2>Usuarios del sistema</h2><p>El usuario entra con nombre de usuario y contraseña; no necesita escribir correo.</p></div><strong>Tu rol: {ROLE_LABELS[currentRole]}</strong></div>
        {!canManageUsers ? <p className="empty-state">Tu perfil solo permite consultar información.</p> : <div className="users-grid">
          <form className="user-card" onSubmit={createSystemUser}>
            <h3>Crear usuario</h3>
            <label>Usuario<input value={newUsername} onChange={(event) => setNewUsername(event.target.value)} placeholder="Ejemplo: supervisor1" required /></label>
            <label>Contraseña<input type="password" value={newUserPassword} onChange={(event) => setNewUserPassword(event.target.value)} placeholder="Mínimo 6 caracteres" required /></label>
            <label>Permiso<select value={newUserRole} onChange={(event) => setNewUserRole(event.target.value)}>{Object.entries(ROLE_LABELS).map(([role, label]) => <option key={role} value={role}>{label}</option>)}</select><small className="user-permission-hint">El permiso determina qué pantallas y acciones podrá usar.</small></label>
            <ActionButton type="submit" icon="users" disabled={busy}>{busy ? "Creando…" : "Crear usuario"}</ActionButton>
          </form>
          <div className="user-card">
            <h3>Usuarios creados</h3>
            <div className="user-list">{profiles.length === 0 ? <p className="empty-state">Todavía no hay usuarios registrados en perfiles.</p> : profiles.map((profile) => <div className="user-list-row" key={profile.id}><div><strong>{profile.username}</strong><span>{ROLE_LABELS[profile.role] ?? profile.role}</span></div><label>Nueva contraseña<input type="password" value={passwordDrafts[profile.id] ?? ""} onChange={(event) => setPasswordDrafts((current) => ({ ...current, [profile.id]: event.target.value }))} placeholder="Mínimo 6 caracteres" /></label><button type="button" className="secondary" onClick={() => changeUserPassword(profile)} disabled={busy}><Icon name="edit" />Cambiar contraseña</button><button type="button" className="archive-button" onClick={() => deleteSystemUser(profile)} disabled={busy || profile.id === session.user.id}>Eliminar</button></div>)}</div>
          </div>
        </div>}
      </section>}
      {activeView === "archivados" && <section className="archived-section">
        <div className="archived-heading"><div><p>Estos documentos no aparecen en la operación diaria, pero conservan todo su historial.</p></div><strong>{archivedDocuments.length.toLocaleString("es-MX")} archivados</strong></div>
        {archivedDocuments.length === 0 ? <p className="empty-state">No hay documentos archivados.</p> : <div className="documents-list">
          {archivedDocuments.map((document) => <article className="document-row archived-row" data-status={document.status} key={document.id}><div><strong>{document.case_files.number} · {formatDocumentName(document)}</strong><span>{document.agencies.name} — {formatStatus(document.status)}</span><span>Archivado: {formatOfficeDateTime(document.archived_at)}</span></div><div className="row-actions"><button onClick={() => restoreDocument(document)} disabled={documentSaveBlocked}><Icon name="history" />Restaurar</button><button className="secondary" onClick={() => showHistory(document)} disabled={busy}><Icon name="history" />Historial</button>{canManageAll && <ActionButton type="button" icon="trash" className="danger-button" onClick={() => prepareDeletion(document)} disabled={documentSaveBlocked}>Eliminar definitivamente</ActionButton>}</div></article>)}
        </div>}
      </section>}
      {deletePreview && <DocumentDeletionDialog key={deletePreview.id} document={deletePreview} name={formatDocumentName(deletePreview)} busy={busy} pending={pendingDeletion} message={message?.scope === "documentDeletion" ? message : null} onClose={() => { if (!deletionInFlight.current && !deletionClient.hasPending()) { setDeletePreview(null); setMessage(null); } }} onDelete={deleteArchivedDocument} onVerify={() => deleteArchivedDocument(null, true)} />}
      {casePreview && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`Expediente ${casePreview}`}>
          <section ref={caseModalRef} className="case-modal" tabIndex={-1}>
            <button className="modal-close" onClick={() => setCasePreview(null)} aria-label="Cerrar">×</button>
            <h2>{casePreview}</h2>
            {canManageAll && <CaseSignalSummary documents={casePreviewDocuments} />}
            <CaseContents documents={casePreviewDocuments}>
              {(visibleDocuments, view) => <>
            {view === "all" &&
            <div className="case-summary-grid" aria-label="Resumen del expediente">
              {caseStatusSummary.length === 0 ? <span>Sin documentos activos.</span> : caseStatusSummary.map(([status, label, count]) => (
                <button key={status} onClick={() => { setCasePreview(null); clearSearch(); setStatusFilter(status); setSearch(casePreview); setExactCase(true); setActiveView("consulta"); }}>
                  <strong>{count}</strong>
                  <span>{label}</span>
                </button>
              ))}
            </div>}
            <div className="case-documents">
              {visibleDocuments.map((document) => (
                <article key={document.id} className="case-document-card">
                  <div>
                    <DeadlineBadge item={document}/>
                    <strong>{formatDocumentName(document)}</strong>
                    <small>{document.agencies.name}</small>
                    {document.lawyers?.name && <small>Abogado · {document.lawyers.name}</small>}
                    {document.auxiliaries?.name && <small>Auxiliar · {document.auxiliaries.name}</small>}
                  </div>
                  <div className="case-document-status">
                    <span>Estatus</span>
                    <b className="document-status" data-status={document.status}>{formatStatus(document.status)}</b>
                    {latestReceiptFor(document.id) && <small>Boleta: {latestReceiptFor(document.id)}</small>}
                  </div>
                  <div className="case-document-date">
                    <span>Último movimiento</span>
                    <strong>{formatOfficeDateTime(document.last_movement_at)}</strong>
                    {isOutsideOffice(document.status) && <small className="time-outside">Fuera: {formatTimeOutside(document.last_movement_at, currentTime)}</small>}
                  </div>
                  <div className="case-document-actions">{canOperate && document.status === "RECHAZADO" && <button onClick={() => { setCasePreview(null); markRejectedDocumentReady(document); }}>Listo para enviar</button>}{canOperate && document.status !== "RECHAZADO" && <button onClick={() => { setCasePreview(null); prepareSend(document); }}><Icon name="send" />Registrar envío</button>}{canManageAll && <button className="secondary" onClick={() => { setCasePreview(null); prepareCorrection(document); }}><Icon name="edit" />Editar</button>}<button className="secondary" data-history-document-id={document.id} onClick={() => showHistory(document)} disabled={busy}><Icon name="history" />Historial</button><button className="secondary" onClick={() => { setCasePreview(null); showQr(document); }}>QR</button></div>
                </article>
              ))}
            </div>
              </>}
            </CaseContents>
          </section>
        </div>
      )}
      {qrPreview && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Código QR del documento">
          <section ref={qrModalRef} className="qr-modal" tabIndex={-1}>
            <button className="modal-close" onClick={() => setQrPreview(null)} aria-label="Cerrar">×</button>
            <h2>Expediente {qrPreview.document.case_files.number}</h2>
            <p>{formatDocumentName(qrPreview.document)} · {qrPreview.document.agencies.name}</p><small>Formato de impresión: etiqueta 40 × 30 mm</small>
            {qrPreview.dataUrl ? <img src={qrPreview.dataUrl} alt={`QR del expediente ${qrPreview.document.case_files.number}`} /> : qrPreview.error ? <><p role="alert">No fue posible generar el QR. El documento sigue guardado.</p><button onClick={() => showQr(qrPreview.document)}>Volver a generar QR</button></> : <p aria-live="polite">Preparando QR…</p>}
            {qrPreview.printError && <p role="alert">{qrPreview.printError}</p>}
            <button onClick={printQr} disabled={!qrPreview.dataUrl || Boolean(qrTask)}><Icon name="print" />Imprimir etiqueta 40 × 30 mm</button>
          </section>
        </div>
      )}
      {historyPreview && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Historial del documento">
          <section ref={historyModalRef} className="history-modal" tabIndex={-1}>
            <button className="modal-close" onClick={() => {
              const parentCase = historyParentCaseRef.current;
              historyParentCaseRef.current = null;
              setHistoryPreview(null);
              if (parentCase) setCasePreview(parentCase);
            }} aria-label="Cerrar">×</button>
            <h2>{historyPreview.document.case_files.number}</h2>
            <p className="history-document-name">{formatDocumentName(historyPreview.document)} · {historyPreview.document.agencies.name}</p>
            <ol className="timeline">
              {historyPreview.movements.length === 0 ? <li className="timeline-empty" role="status">Este documento no tiene movimientos registrados.</li> : historyPreview.movements.map((movement) => (
                <li key={movement.id}><span>{formatOfficeDateTime(movement.occurred_at)}</span><strong className="document-status" data-status={movement.status}>{formatStatus(movement.status)}</strong>{movement.receipt_number && <p><b>Boleta:</b> {movement.receipt_number}</p>}{movement.rejection_reason && <p><b>Motivo:</b> {movement.rejection_reason}</p>}{movement.notes && <p><b>Observaciones:</b> {movement.notes}</p>}</li>
              ))}
            </ol>
          </section>
        </div>
      )}
      {editPreview && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Editar documento">
          <form ref={editModalRef} className="edit-modal" tabIndex={-1} onSubmit={saveStatusCorrection}>
            <button type="button" className="modal-close" onClick={() => setEditPreview(null)} aria-label="Cerrar">×</button>
            <h2>Editar documento</h2>
            <p>{editPreview.case_files.number} · {formatDocumentName(editPreview)}</p>
            <div className="status-change-preview"><span>Actual</span><strong>{formatStatus(editPreview.status)}</strong><span>Nuevo</span><strong>{formatStatus(correctedStatus)}</strong></div>
            <label>Identificador para distinguirlo (opcional)<input value={correctedDocumentLabel} disabled={documentSaveBlocked} onChange={(event) => setCorrectedDocumentLabel(event.target.value)} placeholder="Ejemplo: Original, Copia 1, Segundo certificado" maxLength="120" /></label>
            <label>Estatus correcto<select value={correctedStatus} disabled={documentSaveBlocked} onChange={(event) => setCorrectedStatus(event.target.value)}>{statusCards.map(([status, label]) => <option key={status} value={status}>{label}</option>)}</select></label>
            <label>Motivo de la corrección (opcional)<input value={correctionNote} disabled={documentSaveBlocked} onChange={(event) => setCorrectionNote(event.target.value)} placeholder="Ejemplo: Se seleccionó rechazado por error" /></label>
            {message && <div className={`notice ${message.type}`} role="status" aria-live="polite">{message.text}</div>}
            {pendingSave && <button type="button" className="secondary" onClick={verifyPendingSave} disabled={busy}>Verificar guardado</button>}
            <div className="edit-actions"><button type="button" className="secondary" disabled={busy} onClick={() => { if (!operationClient.isInFlight()) setEditPreview(null); }}>Cancelar</button><button type="submit" disabled={documentSaveBlocked}>Guardar cambios</button></div>
            <small>Si cambias el estatus, el movimiento anterior permanecerá en el historial.</small>
          </form>
        </div>
      )}
    </WorkspaceShell>
  );
}
