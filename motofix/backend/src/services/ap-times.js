// Medición de tiempos de revisión: manual (sin las ayudas del Auditor Inteligente) frente a
// asistida (con hallazgos, puntaje de riesgo y modelo de IA a la vista).
//
// El cronómetro corre en la pantalla de detalle de la factura desde que se abre (o desde que se
// cambia de modo) hasta que la persona aprueba o rechaza. El servidor solo guarda tiempos de
// decisiones que realmente tomó ese usuario sobre esa factura.
import { all, get, run } from '../db.js';
import { HttpError } from '../lib/http.js';
import { logEvent } from '../audit.js';

const MIN_MS = 1000; const MAX_MS = 60 * 60e3;

export function recordReviewTime(invoiceId, { mode, ms, decision }, actor, { ip, device } = {}) {
  if (!['manual', 'asistida'].includes(mode)) throw new HttpError(422, 'VALIDACION', 'modo: manual o asistida');
  if (!['aprobada', 'rechazada'].includes(decision)) throw new HttpError(422, 'VALIDACION', 'decisión: aprobada o rechazada');
  const n = Math.round(Number(ms));
  if (!Number.isFinite(n) || n < MIN_MS || n > MAX_MS) throw new HttpError(422, 'VALIDACION', 'El tiempo debe estar entre 1 segundo y 60 minutos');
  const inv = get('SELECT id,status,approved_1_by,approved_2_by,risk_level,invoice_number FROM ap_invoices WHERE id=?', invoiceId);
  if (!inv) throw new HttpError(404, 'NO_ENCONTRADO', 'Factura no encontrada');
  const didIt = decision === 'aprobada'
    ? [inv.approved_1_by, inv.approved_2_by].includes(actor.id)
    : inv.status === 'rechazada' && get("SELECT id FROM audit_log WHERE action='CXP_RECHAZO' AND entity='factura_cxp' AND entity_id=? AND user_id=?", String(invoiceId), actor.id);
  if (!didIt) throw new HttpError(409, 'SIN_DECISION', 'Solo se registra el tiempo de una decisión que tomaste sobre esta factura');
  if (get('SELECT id FROM ap_review_times WHERE invoice_id=? AND user_id=? AND decision=?', invoiceId, actor.id, decision)) return { duplicate: true };
  run('INSERT INTO ap_review_times (invoice_id,user_id,mode,ms,decision,risk_level,created_at) VALUES (?,?,?,?,?,?,?)',
    invoiceId, actor.id, mode, n, decision, inv.risk_level, new Date().toISOString());
  logEvent({ user: actor, action: 'CXP_TIEMPO_REVISION', entity: 'factura_cxp', entityId: invoiceId, ip, device,
    detail: `${inv.invoice_number || 's/n'}: revisión ${mode} de ${(n / 1000).toFixed(1)} s · ${decision}` });
  return { ok: true };
}

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const quantile = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

function stats(rows) {
  const ms = rows.map((r) => r.ms);
  return { n: ms.length, mean_s: ms.length ? ms.reduce((s, x) => s + x, 0) / ms.length / 1000 : null, median_s: median(ms) != null ? median(ms) / 1000 : null, p90_s: quantile(ms, 0.9) != null ? quantile(ms, 0.9) / 1000 : null };
}

export function reviewTimeStats() {
  const rows = all(`SELECT t.*, u.name user_name, i.invoice_number FROM ap_review_times t LEFT JOIN users u ON u.id=t.user_id LEFT JOIN ap_invoices i ON i.id=t.invoice_id ORDER BY t.id DESC`);
  const manual = stats(rows.filter((r) => r.mode === 'manual'));
  const asistida = stats(rows.filter((r) => r.mode === 'asistida'));
  const byRisk = ['bajo', 'medio', 'alto'].map((lvl) => ({ level: lvl, manual: stats(rows.filter((r) => r.mode === 'manual' && r.risk_level === lvl)), asistida: stats(rows.filter((r) => r.mode === 'asistida' && r.risk_level === lvl)) }));
  const reduction = manual.median_s && asistida.median_s ? (manual.median_s - asistida.median_s) / manual.median_s : null;
  // Tiempo del motor automático: promedio por factura de la última ejecución del banco de pruebas.
  const last = get('SELECT id, summary FROM ap_test_runs ORDER BY id DESC LIMIT 1');
  const engine = last ? { run: last.id, avg_ms: JSON.parse(last.summary).risk.avg_ms } : null;
  return {
    manual, asistida, byRisk, reduction, engine, min_per_mode: 10,
    recent: rows.slice(0, 25).map((r) => ({ id: r.id, invoice_id: r.invoice_id, invoice_number: r.invoice_number, user_name: r.user_name, mode: r.mode, seconds: r.ms / 1000, decision: r.decision, risk_level: r.risk_level, created_at: r.created_at })),
  };
}
