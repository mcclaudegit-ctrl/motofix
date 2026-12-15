// Componente de IA del Auditor Inteligente para cuentas por pagar: un modelo Isolation Forest
// (aprendizaje no supervisado) entrenado con el historial de facturas. Complementa a las reglas:
// las reglas detectan lo que ya se sabe buscar; el modelo marca combinaciones poco comunes que
// ninguna regla describe por sí sola.
//
//   Entrada  → 5 variables numéricas por factura (FEATURES), calculadas con la factura y el
//              historial del mismo proveedor.
//   Proceso  → 100 árboles de aislamiento, submuestra de 256, semilla fija (reproducible).
//   Salida   → puntaje 0–1, decisión (≥ umbral = anómala) y las variables que más pesaron.
import { all } from '../db.js';
import { robustZ } from '../anomaly.js';
import { IsolationForest } from '../ml/isolation-forest.js';

export const MODEL_INFO = {
  algorithm: 'Isolation Forest (Liu, Ting y Zhou, 2008)',
  type: 'Aprendizaje automático no supervisado',
  trees: 100, sampleSize: 256, seed: 20261214, minTraining: 30,
  explanation: 'Aporte por variable estilo DIFFI (Carletti, Terzi y Susto, 2023), simplificado',
};

const DAY = 86400e3;
const dayDiff = (a, b) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY;
const clip = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const fmt = (n, d = 1) => Number(n).toLocaleString('es-CR', { maximumFractionDigits: d });

/** Variables de entrada del modelo: clave, nombre y cómo se calculan. */
export const FEATURES = [
  { key: 'monto_log', label: 'Monto (escala logarítmica)', how: 'ln(1 + total en colones)' },
  { key: 'desvio_proveedor', label: 'Desviación frente al historial del proveedor', how: 'z robusto (mediana y MAD) del ln del monto contra las facturas previas del mismo proveedor; 0 si tiene menos de 3' },
  { key: 'dias_vecina', label: 'Días hasta la factura más cercana del proveedor', how: 'mínima distancia en días entre la fecha de emisión y otra factura del mismo proveedor (tope 365)' },
  { key: 'frecuencia_30d', label: 'Facturas del proveedor en ±30 días', how: 'cantidad de facturas del mismo proveedor emitidas 30 días antes o después' },
  { key: 'proximidad_limite', label: 'Proporción del límite de aprobación', how: 'total ÷ límite de aprobación (tope 3)' },
];

/**
 * Vector de variables de una factura. Solo usa el monto, la fecha y el historial del proveedor.
 * A propósito NO repite lo que ya revisan las reglas (maestro de proveedores, domingo, cuenta
 * bancaria): así una misma evidencia no suma dos veces al riesgo. Tampoco usa la hora ni la fecha
 * de registro, para que el resultado no dependa de cuándo se digitó la factura.
 * Si el proveedor no tiene historial, las variables de historial quedan en null y luego se imputan
 * con la mediana del entrenamiento (valor neutro).
 * @param inv     factura (total_crc, issue_date, vendor_id)
 * @param others  facturas previas o vecinas del mismo proveedor (sin la factura evaluada)
 * @param limit   límite de aprobación vigente
 */
export function featuresFor(inv, others, limit) {
  const total = Math.max(0, Number(inv.total_crc) || 0);
  const hist = others.filter((o) => o.total_crc > 0).map((o) => Math.log(o.total_crc));
  const z = hist.length >= 3 && total > 0 ? clip(robustZ(hist, Math.log(total)), -10, 10) : null;
  const date = inv.issue_date || null;
  const dated = date ? others.filter((o) => o.issue_date) : [];
  const nearest = dated.length ? Math.min(365, ...dated.map((o) => Math.abs(dayDiff(o.issue_date, date)))) : null;
  const freq = dated.length ? dated.filter((o) => Math.abs(dayDiff(o.issue_date, date)) <= 30).length : null;
  return [Math.log1p(total), z, nearest, freq, clip(limit > 0 ? total / limit : 0, 0, 3)];
}

const impute = (x, medians) => x.map((v, f) => (v == null ? medians[f] : v));
function columnMedians(X) {
  return FEATURES.map((_, f) => { const col = X.map((x) => x[f]).filter((v) => v != null); return col.length ? median(col) : 0; });
}

const vendorKey = (r) => r.vendor_tax_id || `n:${r.vendor_name_key}`;

/** Agrupa por proveedor y calcula el vector de cada factura contra las demás del mismo proveedor. */
export function featureMatrix(rows, limit) {
  const by = new Map();
  for (const r of rows) (by.get(vendorKey(r)) || by.set(vendorKey(r), []).get(vendorKey(r))).push(r);
  return rows.map((r) => featuresFor(r, by.get(vendorKey(r)).filter((o) => o !== r), limit));
}

/** Entrena un modelo con un conjunto de facturas (en memoria; no toca la base). */
export function trainModel(rows, limit, opts = {}) {
  const raw = featureMatrix(rows, limit);
  // Medianas de entrenamiento: imputan los valores faltantes y explican en palabras por qué un valor es raro.
  const medians = columnMedians(raw);
  const X = raw.map((x) => impute(x, medians));
  const forest = new IsolationForest({ trees: MODEL_INFO.trees, sampleSize: MODEL_INFO.sampleSize, seed: MODEL_INFO.seed, ...opts }).fit(X);
  const scores = X.map((x) => forest.score(x));
  return { forest, medians, limit, n: rows.length, trainedAt: new Date().toISOString(), scores };
}

// Modelo vigente en memoria. Se reentrena cada 10 minutos (o al pedirlo) con todas las facturas no
// rechazadas: una sola consulta, así que no encarece el registro de facturas.
const TTL = 10 * 60e3;
let cache = null;

export function getModel(limit, { force = false } = {}) {
  if (!force && cache && cache.limit === limit && Date.now() - cache.at < TTL) return cache.model;
  const rows = all(`SELECT id,vendor_tax_id,vendor_name_key,issue_date,total_crc FROM ap_invoices WHERE status != 'rechazada'`);
  const model = rows.length >= MODEL_INFO.minTraining ? trainModel(rows, limit) : null;
  // Sin datos suficientes no se guarda en caché: apenas haya 30 facturas, la siguiente evaluación entrena.
  cache = model ? { model, limit, at: Date.now() } : null;
  return model;
}
export const invalidateModel = () => { cache = null; };

/** Describe en palabras el valor de una variable frente a lo habitual. */
function describe(f, v, med) {
  switch (FEATURES[f].key) {
    case 'monto_log': return `monto de ₡${fmt(Math.expm1(v), 0)} (lo habitual ronda ₡${fmt(Math.expm1(med), 0)})`;
    case 'desvio_proveedor': return `${fmt(v)} desviaciones robustas frente al historial de su proveedor`;
    case 'dias_vecina': return `a ${fmt(v, 0)} día(s) de otra factura del proveedor (lo habitual: ${fmt(med, 0)})`;
    case 'frecuencia_30d': return `${fmt(v, 0)} factura(s) del proveedor en ±30 días (lo habitual: ${fmt(med, 0)})`;
    case 'proximidad_limite': return `${fmt(v * 100, 0)} % del límite de aprobación`;
    default: return String(v);
  }
}

/** Evalúa una factura con el modelo: puntaje, decisión y las tres variables que más pesaron. */
export function scoreWithModel(model, inv, others, threshold) {
  if (!model) return null;
  const raw = featuresFor(inv, others, model.limit);
  const x = impute(raw, model.medians);
  const { score, contributions } = model.forest.explain(x);
  const factors = contributions.map((c, f) => ({ key: FEATURES[f].key, label: FEATURES[f].label, share: c, value: x[f], text: raw[f] == null ? `${FEATURES[f].label.toLowerCase()}: sin historial (se usa el valor típico)` : describe(f, x[f], model.medians[f]) }))
    .sort((a, b) => b.share - a.share).slice(0, 3);
  return { score: Math.round(score * 1000) / 1000, threshold, anomalous: score >= threshold, factors, features: Object.fromEntries(FEATURES.map((ft, f) => [ft.key, Math.round(x[f] * 1000) / 1000])) };
}

/** Resumen del modelo vigente para la pantalla «Modelo de IA». */
export function modelSummary(limit, threshold) {
  const m = getModel(limit);
  const base = { ...MODEL_INFO, features: FEATURES, threshold };
  if (!m) return { ...base, trained: false, reason: `Se necesitan al menos ${MODEL_INFO.minTraining} facturas para entrenar` };
  const buckets = Array.from({ length: 10 }, (_, i) => ({ from: i / 10, to: (i + 1) / 10, count: 0 }));
  for (const s of m.scores) buckets[Math.min(9, Math.floor(s * 10))].count++;
  return {
    ...base, trained: true, trainedAt: m.trainedAt, trainingSize: m.n, psi: m.forest.psi,
    flagged: m.scores.filter((s) => s >= threshold).length,
    distribution: buckets,
    medians: Object.fromEntries(FEATURES.map((f, i) => [f.key, Math.round(m.medians[i] * 1000) / 1000])),
  };
}
