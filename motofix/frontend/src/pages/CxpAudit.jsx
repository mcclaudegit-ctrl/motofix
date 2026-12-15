// Auditoría continua de cuentas por pagar: catálogo de controles, modelo de IA y banco de pruebas.
import { Fragment, useState } from 'react';
import { LuPlay, LuDownload, LuPrinter, LuRefreshCw, LuShieldCheck, LuChevronDown, LuChevronRight } from 'react-icons/lu';
import { get, post, download } from '../lib/api.js';
import { useAuth } from '../lib/auth.jsx';
import { Link } from '../lib/router.jsx';
import { Button, Card, Badge, Empty, Spinner, Kpi, useLoad, useToast, crc, fmtDate } from '../ui.jsx';
import { RiskBadge } from './Cxp.jsx';

const Head = ({ title, text, actions }) => (
  <div className="page-head"><div><h1>{title}</h1><p>{text}</p></div>{actions && <div className="actions no-print">{actions}</div>}</div>
);
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 20 };
const pct = (x, d = 1) => (x == null ? '—' : `${(x * 100).toLocaleString('es-CR', { maximumFractionDigits: d })} %`);
const num = (x, d = 2) => (x == null ? '—' : Number(x).toLocaleString('es-CR', { maximumFractionDigits: d }));
const TYPE_TONE = { Regla: 'brand', Modelo: 'dark', Proceso: 'ok' };
const SEV_TONE = { alta: 'danger', media: 'warn', baja: '' };

// ---------- Catálogo de controles ----------
export function CxpControls() {
  const { data, loading } = useLoad(() => get('/api/ap/controls'), []);
  const [type, setType] = useState('');
  if (loading && !data) return <Spinner />;
  const list = data.controls.filter((c) => !type || c.type === type);
  return (
    <>
      <Head title="Catálogo de controles" text="Cada control del Auditor Inteligente con su condición, sus parámetros vigentes y la alerta o el efecto que produce. Los parámetros se toman de la configuración actual."
        actions={<Button icon={LuPrinter} onClick={() => window.print()}>Imprimir</Button>} />
      <div style={{ ...grid, marginBottom: 18 }}>
        <Kpi label="Controles en total" value={data.counts.total} sub="Todos se prueban en el banco de pruebas" />
        <Kpi label="Reglas de puntuación" value={data.counts.reglas} sub="Suman su peso al puntaje de riesgo" />
        <Kpi label="Modelo de IA" value={data.counts.modelo} sub="Isolation Forest (aprendizaje no supervisado)" />
        <Kpi label="Controles de proceso" value={data.counts.proceso} sub="Bloquean o registran acciones" />
      </div>
      <div className="tabs no-print" role="tablist">
        {[['', 'Todos'], ['Regla', 'Reglas'], ['Modelo', 'Modelo de IA'], ['Proceso', 'Proceso']].map(([k, l]) => (
          <button key={k} role="tab" aria-selected={type === k} className={`tab ${type === k ? 'on' : ''}`} onClick={() => setType(k)}>{l}</button>))}
      </div>
      <Card flush>
        <div className="table-wrap"><table className="dense-table">
          <thead><tr><th>Código</th><th>Control</th><th>Condición</th><th>Parámetros</th><th>Alerta o efecto</th><th>Peso</th></tr></thead>
          <tbody>{list.map((c) => (
            <tr key={c.code}>
              <td className="mono nowrap"><b>{c.code}</b><br /><Badge tone={TYPE_TONE[c.type]}>{c.type}</Badge></td>
              <td style={{ minWidth: 180 }}><b>{c.name}</b><br /><small className="muted">{c.category}{c.rule ? ` · ${c.rule}` : ''}</small></td>
              <td style={{ minWidth: 220 }}>{c.condition}</td>
              <td style={{ minWidth: 200 }}>{c.parameters}</td>
              <td style={{ minWidth: 200 }}>{c.alert}</td>
              <td className="num nowrap">{c.weight != null ? <>+{c.weight}<br /><Badge tone={SEV_TONE[c.severity]}>{c.severity}</Badge></> : '—'}</td>
            </tr>))}</tbody></table></div>
        <small className="muted" style={{ display: 'block', padding: '10px 16px' }}>
          Puntaje de riesgo = suma de los pesos de los controles activados (tope 100). Riesgo medio desde el umbral medio y alto desde el umbral alto (ver Configuración CxP). La columna de severidad indica el nivel que tendría la factura si solo se activara ese control.
        </small>
      </Card>
    </>
  );
}

// ---------- Modelo de IA ----------
export function CxpModel() {
  const { can } = useAuth(); const toast = useToast();
  const { data, loading, reload } = useLoad(() => get('/api/ap/model'), []);
  const [busy, setBusy] = useState(false);
  if (loading && !data) return <Spinner />;
  const m = data.model;
  const retrain = async () => { setBusy(true); try { await post('/api/ap/model/retrain'); toast('Modelo reentrenado y riesgo recalculado', 'ok'); reload(); } catch (e) { toast(e.message, 'err'); } setBusy(false); };
  const maxB = m.trained ? Math.max(1, ...m.distribution.map((b) => b.count)) : 1;
  return (
    <>
      <Head title="Modelo de IA · Isolation Forest" text="Componente de inteligencia artificial del Auditor Inteligente: un modelo de aprendizaje no supervisado que aprende cómo son las facturas habituales y marca las que se apartan de ese patrón."
        actions={<>{can('ap.settings') && <Button icon={LuRefreshCw} disabled={busy} onClick={retrain}>{busy ? 'Reentrenando…' : 'Reentrenar ahora'}</Button>}<Link to="/cxp/banco-pruebas" className="btn dark">Ver evaluación</Link></>} />
      {!m.trained ? <Card><Empty>{m.reason}</Empty></Card> : (
        <div style={{ ...grid, marginBottom: 18 }}>
          <Kpi label="Facturas de entrenamiento" value={m.trainingSize} sub={`Entrenado ${fmtDate(m.trainedAt, true)}`} />
          <Kpi label="Marcadas como anómalas" value={m.flagged} sub={`${pct(m.flagged / m.trainingSize)} del historial`} />
          <Kpi label="Umbral de decisión" value={num(m.threshold)} sub="Puntaje desde el cual se marca la factura" />
          <Kpi label="Árboles · submuestra" value={`${m.trees} · ${m.psi}`} sub={`Semilla fija ${m.seed}: resultados reproducibles`} />
        </div>)}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(300px,1fr) minmax(300px,1fr)', gap: 18, alignItems: 'start' }}>
        <Card title="Cómo produce sus resultados">
          <ol className="steps">
            <li><b>Datos de entrada.</b> Por cada factura se calculan {m.features.length} variables con su monto, su fecha y el historial del mismo proveedor (tabla de la derecha).</li>
            <li><b>Entrenamiento.</b> Se construyen {m.trees} árboles de aislamiento. Cada árbol toma una submuestra de hasta {m.sampleSize} facturas y la divide con cortes aleatorios hasta separar cada factura.</li>
            <li><b>Puntaje.</b> Una factura rara se aísla con pocos cortes. El promedio de cortes se convierte en un puntaje entre 0 y 1: s = 2<sup>−E[h(x)]/c(ψ)</sup>. Cerca de 1 es anómala; 0,5 o menos es normal.</li>
            <li><b>Decisión.</b> Si el puntaje es ≥ {num(m.threshold)}, se genera el hallazgo «Modelo de IA: patrón anómalo», que suma su peso al riesgo.</li>
            <li><b>Explicación.</b> Se informa qué variables pesaron más en el aislamiento ({m.explanation}).</li>
            <li><b>Reentrenamiento.</b> Automático cada 10 minutos con todas las facturas no rechazadas, y al cambiar la configuración.</li>
          </ol>
          <p className="muted" style={{ fontSize: 12.5, marginBottom: 0 }}>
            Qué hace la IA y qué hacen las reglas: las 15 reglas revisan condiciones conocidas (duplicados, maestro de proveedores, fechas, límite). El modelo no repite esas comprobaciones: busca combinaciones poco comunes de monto, historial, frecuencia y cercanía al límite que ninguna regla describe por sí sola. Referencia: {m.algorithm}.
          </p>
        </Card>
        <Card title="Variables de entrada" flush>
          <div className="table-wrap"><table className="dense-table"><thead><tr><th>Variable</th><th>Cálculo</th><th>Mediana</th></tr></thead>
            <tbody>{m.features.map((f) => (
              <tr key={f.key}><td style={{ minWidth: 150 }}><b>{f.label}</b><br /><small className="muted mono">{f.key}</small></td><td>{f.how}</td><td className="num">{m.medians ? num(m.medians[f.key]) : '—'}</td></tr>))}</tbody></table></div>
        </Card>
      </div>
      {m.trained && (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px,1fr) minmax(320px,2fr)', gap: 18, marginTop: 18, alignItems: 'start' }}>
          <Card title="Distribución de puntajes del historial">
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 150 }}>
              {m.distribution.map((b) => (
                <div key={b.from} style={{ flex: 1, textAlign: 'center' }} title={`${b.count} factura(s) con puntaje ${num(b.from, 1)}–${num(b.to, 1)}`}>
                  <small className="num muted" style={{ fontSize: 10 }}>{b.count || ''}</small>
                  <div style={{ height: `${Math.max(2, (b.count / maxB) * 115)}px`, borderRadius: '3px 3px 0 0', background: b.from >= m.threshold - 1e-9 ? 'var(--danger)' : b.to > m.threshold ? '#d08a16' : 'var(--brand)', opacity: b.count ? 1 : 0.25 }} />
                  <small className="muted" style={{ fontSize: 10 }}>{num(b.from, 1)}</small>
                </div>))}
            </div>
            <small className="muted">Rojo: tramos sobre el umbral ({num(m.threshold)}).</small>
          </Card>
          <Card title="Facturas marcadas por el modelo" flush>
            {data.flagged.length === 0 ? <Empty>El modelo no marca facturas abiertas en este momento.</Empty> : (
              <div className="table-wrap"><table className="dense-table"><thead><tr><th>Factura</th><th>Puntaje</th><th>Qué pesó más</th></tr></thead>
                <tbody>{data.flagged.map((f) => (
                  <tr key={f.id}><td className="nowrap"><Link to={`/cxp/facturas/${f.id}`} className="mono"><b>{f.invoice_number || 's/n'}</b></Link><br /><small>{f.vendor_name}</small><br /><small className="num">{crc(f.total_crc)}</small> <RiskBadge level={f.risk_level} /></td>
                    <td className="num"><b>{num(f.score)}</b></td>
                    <td><ul className="plain">{f.factors.map((x) => <li key={x.key}>{x.text} <span className="muted">({Math.round(x.share * 100)} %)</span></li>)}</ul></td></tr>))}</tbody></table></div>)}
          </Card>
        </div>)}
    </>
  );
}

// ---------- Banco de pruebas ----------
const FILTERS = [['', 'Todos'], ['normal', 'Normales'], ['irregular', 'Irregulares'], ['proceso', 'Controles de proceso'], ['fallidos', 'Fallidos']];

export function CxpTestBench() {
  const toast = useToast();
  const { data, loading, reload } = useLoad(() => get('/api/ap/testbench'), []);
  const times = useLoad(() => get('/api/ap/review-times'), []);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState(() => new Set());
  if (loading && !data) return <Spinner />;
  const run = data.last;
  const execute = async () => {
    setBusy(true);
    try { const r = await post('/api/ap/testbench/run'); toast(`Ejecución #${r.run.id}: ${r.run.summary.passed} de ${r.run.summary.cases} casos aprobados`, 'ok'); reload(); times.reload(); } catch (e) { toast(e.message, 'err'); }
    setBusy(false);
  };
  const toggle = (id) => setOpen((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const rows = run ? run.results.filter((c) => !filter || (filter === 'fallidos' ? !c.pass : filter === 'proceso' ? c.id.startsWith('K-') : !c.id.startsWith('K-') && c.kind === filter)) : [];
  const s = run?.summary; const ml = s?.ml;
  return (
    <>
      <Head title="Banco de pruebas" text="Ejecuta la matriz de casos de prueba con datos simulados concretos contra el mismo motor que usa la app, incluidos escenarios normales para medir falsos positivos. No crea facturas ni modifica datos reales."
        actions={<>
          {run && <Button icon={LuDownload} onClick={() => download(`/api/ap/testbench/${run.id}/xlsx`, `banco-de-pruebas-${run.id}.xlsx`)}>Matriz en Excel</Button>}
          {run && <Button icon={LuPrinter} onClick={() => window.print()}>Imprimir o PDF</Button>}
          <Button variant="primary" icon={LuPlay} disabled={busy} onClick={execute}>{busy ? 'Ejecutando…' : 'Ejecutar banco de pruebas'}</Button></>} />
      {!run ? <Card><Empty><LuShieldCheck /> Aún no hay ejecuciones. Pulsa «Ejecutar banco de pruebas».</Empty></Card> : (
        <>
          <div className="run-meta">
            Ejecución <b>#{run.id}</b> · {fmtDate(run.created_at, true)} · {run.user_name} · fecha de referencia {data.ref_date} · parámetros por defecto (límite {crc(s.params.limite_aprobacion)}, umbrales {s.params.umbral_medio}/{s.params.umbral_alto}, modelo {num(s.params.umbral_modelo / 100)})
            <br />SHA-256 <span className="mono">{run.hash}</span> · {run.intact ? <Badge tone="ok">Resultados íntegros</Badge> : <Badge tone="danger">Resultados alterados</Badge>}
          </div>
          <div style={{ ...grid, marginBottom: 18 }}>
            <Kpi label="Casos aprobados" value={`${s.passed}/${s.cases}`} sub={`${s.controls_covered} de 22 controles cubiertos`} alert={s.passed < s.cases} />
            <Kpi label="Precisión" value={pct(s.risk.precision)} sub={`VP ${s.risk.tp} · FP ${s.risk.fp}`} />
            <Kpi label="Sensibilidad" value={pct(s.risk.recall)} sub={`VP ${s.risk.tp} · FN ${s.risk.fn}`} />
            <Kpi label="Tasa de falsos positivos" value={pct(s.risk.fpr)} sub={`${s.risk.normals_with_alerts} de ${s.risk.normals} escenarios normales con alguna alerta`} />
            <Kpi label="Clasificación de riesgo" value={pct(s.risk.level_accuracy)} sub="Nivel obtenido = nivel esperado" />
            <Kpi label="Tiempo del motor" value={`${num(s.risk.avg_ms)} ms`} sub="Promedio por factura evaluada" />
          </div>

          <Card title="Matriz de casos de prueba" flush>
            <div className="tabs no-print" role="tablist" style={{ padding: '0 20px', marginBottom: 0 }}>
              {FILTERS.map(([k, l]) => <button key={k} role="tab" aria-selected={filter === k} className={`tab ${filter === k ? 'on' : ''}`} onClick={() => setFilter(k)}>{l}</button>)}
            </div>
            <div className="table-wrap"><table className="dense-table matrix">
              <thead><tr><th /><th>ID</th><th>Caso</th><th>Datos simulados</th><th>Esperado</th><th>Obtenido</th><th>Resultado</th></tr></thead>
              <tbody>{rows.map((c) => (
                <Fragment key={c.id}>
                  <tr className="clickable" onClick={() => toggle(c.id)}>
                    <td className="no-print">{open.has(c.id) ? <LuChevronDown /> : <LuChevronRight />}</td>
                    <td className="mono nowrap"><b>{c.id}</b><br /><small className="muted">{c.kind === 'normal' ? 'Normal' : 'Irregular'}</small></td>
                    <td style={{ minWidth: 170 }}><b>{c.title}</b><br /><small className="muted">{c.controls}</small></td>
                    <td style={{ minWidth: 200, maxWidth: 300, whiteSpace: 'normal', wordBreak: 'break-word' }} className="mono small">{c.input}</td>
                    <td style={{ minWidth: 160 }}>{c.expected}</td>
                    <td style={{ minWidth: 160 }}>{c.obtained}</td>
                    <td className="nowrap"><Badge tone={c.pass ? 'ok' : 'danger'}>{c.pass ? 'Aprobado' : 'Fallido'}</Badge><br /><small className="muted num">{num(c.ms)} ms</small></td>
                  </tr>
                  {(open.has(c.id)) && (
                    <tr className="detail-row"><td /><td colSpan={6}>
                      <div><b>Procedimiento de verificación:</b> {c.procedure}</div>
                      <div style={{ marginTop: 6 }}><b>Evidencia:</b> {c.evidence}</div>
                    </td></tr>)}
                </Fragment>))}</tbody></table></div>
            <small className="muted" style={{ display: 'block', padding: '10px 16px' }}>Pulsa una fila para ver el procedimiento de verificación y la evidencia. La matriz completa (con procedimiento y evidencia de cada caso) se descarga en Excel.</small>
          </Card>

          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(300px,1fr) minmax(300px,1fr)', gap: 18, marginTop: 18, alignItems: 'start' }}>
            <Card title="Cómo se calculan los indicadores">
              <ul className="formulas">
                <li><b>Observación:</b> cada caso de riesgo × cada uno de los 16 controles que puntúan ({s.risk.cases} × 16 = {s.risk.tp + s.risk.fp + s.risk.fn + s.risk.tn}). Se compara si el control debía activarse y si se activó.</li>
                <li><b>Precisión</b> = VP ÷ (VP + FP) = {s.risk.tp} ÷ {s.risk.tp + s.risk.fp} = {pct(s.risk.precision)}. De las alertas emitidas, cuántas eran correctas.</li>
                <li><b>Sensibilidad</b> = VP ÷ (VP + FN) = {s.risk.tp} ÷ {s.risk.tp + s.risk.fn} = {pct(s.risk.recall)}. De las irregularidades sembradas, cuántas se detectaron.</li>
                <li><b>Tasa de falsos positivos</b> = FP ÷ (FP + VN) = {s.risk.fp} ÷ {s.risk.fp + s.risk.tn} = {pct(s.risk.fpr, 2)}.</li>
                <li><b>Escenarios normales con alerta</b> = {s.risk.normals_with_alerts} ÷ {s.risk.normals} = {pct(s.risk.false_positive_rate_cases)}.</li>
                <li><b>Exactitud de la clasificación</b> = casos con el nivel esperado ÷ casos de riesgo = {pct(s.risk.level_accuracy)}.</li>
                <li><b>F1 (modelo)</b> = 2 × precisión × sensibilidad ÷ (precisión + sensibilidad).</li>
                <li><b>Reducción del tiempo de revisión</b> = (mediana manual − mediana asistida) ÷ mediana manual.</li>
              </ul>
            </Card>
            <Card title="Evaluación del modelo de IA con datos etiquetados" flush>
              <p className="card-note">Conjunto simulado con semilla fija: {ml.dataset.normales} facturas normales de {ml.dataset.proveedores - 3} proveedores y {ml.dataset.anomalias} anomalías sembradas de 5 tipos. Umbral {num(ml.threshold)}. Se compara con una regla estadística simple (z robusto &gt; 2,5).</p>
              <div className="table-wrap"><table className="dense-table"><thead><tr><th>Indicador</th><th>Isolation Forest</th><th>Regla z simple</th></tr></thead>
                <tbody>{[['Precisión', 'precision'], ['Sensibilidad', 'recall'], ['F1', 'f1'], ['Tasa de falsos positivos', 'fpr']].map(([l, k]) => (
                  <tr key={k}><td>{l}</td><td className="num"><b>{pct(ml.isolationForest[k])}</b></td><td className="num">{pct(ml.zRule[k])}</td></tr>))}
                  <tr><td>VP · FP · FN · VN</td><td className="num">{ml.isolationForest.tp} · {ml.isolationForest.fp} · {ml.isolationForest.fn} · {ml.isolationForest.tn}</td><td className="num">{ml.zRule.tp} · {ml.zRule.fp} · {ml.zRule.fn} · {ml.zRule.tn}</td></tr>
                  <tr><td>AUC (área bajo la curva ROC)</td><td className="num"><b>{num(ml.auc, 3)}</b></td><td className="muted">—</td></tr>
                </tbody></table></div>
              <div className="table-wrap"><table className="dense-table"><thead><tr><th>Tipo de anomalía</th><th>Detectadas</th></tr></thead>
                <tbody>{Object.entries(ml.byKind).map(([k, v]) => <tr key={k}><td>{k}</td><td className="num">{v.detected} de {v.total}</td></tr>)}</tbody></table></div>
              <div className="table-wrap"><table className="dense-table"><thead><tr><th>Umbral</th><th>Precisión</th><th>Sensibilidad</th><th>Falsos positivos</th></tr></thead>
                <tbody>{ml.curve.map((c) => <tr key={c.threshold} className={Math.abs(c.threshold - ml.threshold) < 1e-9 ? 'hl' : ''}><td className="num">{num(c.threshold)}</td><td className="num">{pct(c.precision)}</td><td className="num">{pct(c.recall)}</td><td className="num">{pct(c.fpr)}</td></tr>)}</tbody></table></div>
              <small className="muted" style={{ display: 'block', padding: '10px 16px' }}>La tabla de umbrales justifica el valor elegido: al bajarlo se detectan más anomalías pero crecen los falsos positivos; al subirlo pasa lo contrario.</small>
            </Card>
          </div>
        </>)}

      <ReviewTimes data={times.data} />

      {data.runs.length > 1 && (
        <Card title="Ejecuciones anteriores" flush className="no-print">
          <div className="table-wrap"><table className="dense-table"><thead><tr><th>#</th><th>Fecha</th><th>Usuario</th><th>Aprobados</th><th>Precisión</th><th>Sensibilidad</th><th>FP</th><th>SHA-256</th></tr></thead>
            <tbody>{data.runs.map((r) => <tr key={r.id}><td className="num">{r.id}</td><td className="nowrap">{fmtDate(r.created_at, true)}</td><td>{r.user_name}</td><td className="num">{r.passed}/{r.cases}</td><td className="num">{pct(r.precision)}</td><td className="num">{pct(r.recall)}</td><td className="num">{pct(r.fpr, 2)}</td><td className="mono small">{r.hash.slice(0, 16)}…</td></tr>)}</tbody></table></div>
        </Card>)}
    </>
  );
}

function ReviewTimes({ data }) {
  if (!data) return null;
  const { manual: m, asistida: a } = data;
  const s = (x) => (x == null ? '—' : `${num(x, 1)} s`);
  return (
    <Card title="Tiempos de revisión: manual frente a asistida" className="times-card">
      <p style={{ marginTop: 0, fontSize: 13.5 }}>
        En el detalle de cada factura se elige el modo de revisión. <b>Manual</b> oculta el puntaje, los hallazgos y el modelo de IA: la persona revisa los datos por su cuenta. <b>Asistida</b> los muestra. Un cronómetro mide desde que se abre la factura hasta que se aprueba o rechaza, y solo se guarda si esa persona tomó la decisión.
      </p>
      <div className="table-wrap"><table className="dense-table"><thead><tr><th>Modo</th><th>Revisiones</th><th>Promedio</th><th>Mediana</th><th>Percentil 90</th></tr></thead>
        <tbody>
          <tr><td>Manual</td><td className="num">{m.n}</td><td className="num">{s(m.mean_s)}</td><td className="num">{s(m.median_s)}</td><td className="num">{s(m.p90_s)}</td></tr>
          <tr><td>Asistida</td><td className="num">{a.n}</td><td className="num">{s(a.mean_s)}</td><td className="num">{s(a.median_s)}</td><td className="num">{s(a.p90_s)}</td></tr>
          <tr><td>Motor automático (sin persona)</td><td className="num">—</td><td className="num">{data.engine ? `${num(data.engine.avg_ms)} ms` : '—'}</td><td colSpan={2} className="muted">por factura, según la última ejecución del banco de pruebas</td></tr>
        </tbody></table></div>
      <p style={{ fontSize: 13.5, marginBottom: 0 }}>
        Reducción del tiempo (medianas): <b>{data.reduction == null ? 'pendiente' : pct(data.reduction)}</b>.
        {(m.n < data.min_per_mode || a.n < data.min_per_mode) && <span className="muted"> Se recomiendan al menos {data.min_per_mode} revisiones por modo antes de sacar conclusiones (hay {m.n} manuales y {a.n} asistidas).</span>}
      </p>
      {data.recent.length > 0 && (
        <div className="table-wrap" style={{ marginTop: 12 }}><table className="dense-table"><thead><tr><th>Factura</th><th>Persona</th><th>Modo</th><th>Tiempo</th><th>Decisión</th><th>Riesgo</th></tr></thead>
          <tbody>{data.recent.map((r) => <tr key={r.id}><td><Link to={`/cxp/facturas/${r.invoice_id}`} className="mono">{r.invoice_number || 's/n'}</Link></td><td>{r.user_name}</td><td>{r.mode}</td><td className="num">{num(r.seconds, 1)} s</td><td>{r.decision}</td><td><RiskBadge level={r.risk_level} /></td></tr>)}</tbody></table></div>)}
    </Card>
  );
}
