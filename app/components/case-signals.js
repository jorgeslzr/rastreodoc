import { useMemo, useRef, useState } from "react";
import { caseSignals } from "@/lib/case-signals.mjs";
import Icon from "./ui";

const labels = { LATE: "Vencido", SOON: "Por vencer", ON_TIME: "En plazo", UNSET: "Sin plazo" };
function SignalBadge({ state, children }) {
  return <span className="signal-badge" data-due={state}>{children ?? labels[state]}</span>;
}

export function CaseSignalSummary({ documents }) {
  const [item] = caseSignals(documents);
  if (!item) return null;
  const { pending, late, soon, unset } = item;
  const onTime = pending - late - soon - unset;
  return <div className="signal-summary">
    <strong>Semáforo</strong>
    {late > 0 && <SignalBadge state="LATE">{late} {late === 1 ? "vencido" : "vencidos"}</SignalBadge>}
    {soon > 0 && <SignalBadge state="SOON">{soon} por vencer</SignalBadge>}
    {unset > 0 && <SignalBadge state="UNSET">{unset} sin plazo</SignalBadge>}
    {onTime > 0 && <SignalBadge state="ON_TIME">{onTime} en plazo</SignalBadge>}
  </div>;
}

export default function CaseSignals({ documents, openCase, documentName }) {
  const [filter, setFilter] = useState("ALL");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(5);
  const results = useRef(null);
  const cases = useMemo(() => caseSignals(documents), [documents]);
  const term = query.trim().toLocaleLowerCase("es-MX");
  const matches = cases.filter(item => item.number.toLocaleLowerCase("es-MX").includes(term));
  const rows = filter === "ALL" ? matches : matches.filter(item => item.state === filter);
  const last = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const current = Math.min(page, last);
  const offset = current * pageSize;
  const visible = rows.slice(offset, offset + pageSize);
  function goToPage(index) {
    setPage(index);
    results.current.focus({ preventScroll: true });
    results.current.scrollIntoView({ block: "start" });
  }

  return <section className="case-signals" aria-label="Semáforo de expedientes">
    <div className="signal-heading">
      <div>
        <h3>Semáforo de expedientes</h3>
        <p>Cada expediente activo aparece una vez, con su pendiente más urgente.</p>
      </div>
      <label>
        <Icon name="search" />
        <input type="search" aria-label="Buscar por número de expediente" placeholder="N.º de expediente"
          value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} />
      </label>
    </div>
    <div className="signal-filters" role="group" aria-label="Filtrar por semáforo">
      {Object.entries({ ALL: "Todos", ...labels }).map(([key, name]) => (
        <button key={key} type="button" data-due={key} aria-pressed={filter === key}
          onClick={() => { setFilter(key); setPage(0); }}>
          <span>{name}</span>
          <strong>{key === "ALL" ? matches.length : matches.filter(item => item.state === key).length}</strong>
        </button>
      ))}
    </div>
    <details className="signal-help">
      <summary>¿Cómo se asigna el color?</summary>
      <p>El rojo tiene prioridad si algún documento está vencido. El amarillo indica que al menos uno vence hoy o en los próximos 3 días.
        El gris indica que falta un plazo o una fecha válida, incluso si el documento sigue en oficina.
        El verde requiere que todos los pendientes tengan más de 3 días restantes. Se excluyen documentos archivados y autorizados.</p>
    </details>
    <div className="signal-results" tabIndex={-1} ref={results}>
      {visible.map(({ number, pending, state, lead }) => (
        <button key={number} type="button" className="signal-row" onClick={() => openCase(number)} aria-haspopup="dialog">
          <span>Exp. {number}<small>{pending} {pending === 1 ? "pendiente" : "pendientes"}</small></span>
          <span className="signal-doc">{documentName(lead)}<small>{lead.agencies.name}</small></span>
          <span className="signal-reason">
            <SignalBadge state={state} />
            {lead.due?.text !== labels[state] && <small>{lead.due?.text ?? "En oficina"}</small>}
          </span>
          <span className="signal-arrow" aria-hidden="true">›</span>
        </button>
      ))}
    </div>
    <div className="signal-footer">
      <span role="status">{rows.length ? `${offset + 1}–${offset + visible.length} de ${rows.length}`
        : cases.length ? "Sin expedientes para estos filtros." : "Sin expedientes activos."}</span>
      {rows.length > 5 && <label>Por página
        <select value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); goToPage(0); }}>
          {[5, 10, 25, 50].map(size => <option key={size}>{size}</option>)}
        </select>
      </label>}
      {last > 0 && <div>
        <button className="secondary" disabled={!current} onClick={() => goToPage(current - 1)}>Anterior</button>
        <button className="secondary" disabled={current === last} onClick={() => goToPage(current + 1)}>Siguiente</button>
      </div>}
      {!rows.length && cases.length > 0 && <button className="secondary" onClick={() => {
        setFilter("ALL"); setPage(0); setQuery("");
      }}>Limpiar filtros</button>}
    </div>
  </section>;
}
