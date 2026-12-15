// Banco de pruebas del Auditor Inteligente (cuentas por pagar).
//
// Ejecuta una matriz de casos con datos simulados concretos contra el MISMO motor que usa la app
// (evaluateInvoice, approvalPrecheck, requiredApprovals, manualChanges y la verificación de la
// bitácora). Todo corre en memoria con un contexto propio: no crea facturas ni altera datos reales.
//
// Para que los resultados sean reproducibles se usan:
//   · una fecha de referencia fija (REF_DATE) en lugar de «hoy»;
//   · los parámetros y pesos POR DEFECTO (no los editados en Configuración);
//   · un historial simulado fijo y un modelo de IA con semilla fija.
//
// Además evalúa el modelo de IA por separado con un conjunto etiquetado (normales + anomalías
// sembradas) y lo compara con una regla estadística simple.
import crypto from 'node:crypto';
import { all, get, run } from '../db.js';
import { HttpError } from '../lib/http.js';
import { logEvent, verifyChain, verifyRows } from '../audit.js';
import { RULES, SETTINGS_DEFAULTS, evaluateInvoice, levelFor, approvalPrecheck, requiredApprovals, manualChanges } from './ap.js';
import { cleanRecord, nameKey } from './ap-clean.js';
import { trainModel, scoreWithModel, featuresFor, MODEL_INFO } from './ap-ml.js';
import { codeOfRule } from './ap-controls.js';
import { rng } from '../ml/isolation-forest.js';
import { robustZ } from '../anomaly.js';
import { buildXlsx } from '../lib/xlsx.js';

export const REF_DATE = '2026-11-30'; // lunes
const S = { ...SETTINGS_DEFAULTS };
const W = Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r.weight]));
const RULE_KEYS = Object.keys(RULES);
const shift = (iso, d) => new Date(Date.parse(`${iso}T12:00:00Z`) + d * 86400e3).toISOString().slice(0, 10);
const dow = (iso) => new Date(`${iso}T12:00:00Z`).getUTCDay();
const weekday = (iso) => (dow(iso) === 0 ? shift(iso, -1) : iso); // si cae en domingo, se mueve al sábado
const nextSunday = (iso) => { let d = iso; while (dow(d) !== 0) d = shift(d, 1); return d; };
const prevSunday = (iso) => { let d = iso; while (dow(d) !== 0) d = shift(d, -1); return d; };
const money = (n) => '₡' + new Intl.NumberFormat('es-CR').format(Math.round(n));

// ---------- Contexto simulado ----------
const MASTER = [
  { id: 1, name: 'Repuestos del Pacífico S.A.', tax_id: '3101884211', bank: 'CR05015202001026284066', base: 250000 },
  { id: 2, name: 'Lubricantes y Filtros Altura S.A.', tax_id: '3101771903', bank: 'CR05015202001026284077', base: 75000 },
  { id: 3, name: 'Frenos y Llantas Moto Center S.A.', tax_id: '3101905512', bank: 'CR05015202001026284088', base: 115000 },
  { id: 4, name: 'Servicios Eléctricos Tibás S.R.L.', tax_id: '3102456780', bank: 'CR05015202001026284099', base: 245000 },
  { id: 5, name: 'Papelería y Oficina Central S.A.', tax_id: '3101332201', bank: 'CR05015202001026284100', base: 42000 },
  { id: 6, name: 'Telecomunicaciones Norte S.A.', tax_id: '3101660045', bank: 'CR05015202001026284111', base: 46500 },
  { id: 7, name: 'Rolando Picado Mora', tax_id: '104560789', bank: 'CR05015202001026284122', base: 0 },
  { id: 8, name: 'Comercializadora del Valle S.A.', tax_id: '3101445566', bank: 'CR05015202001026286655', base: 560000 },
  // Registro heredado con cédula inválida (8 dígitos): existe en el maestro pero no cumple el formato.
  { id: 9, name: 'Taller Hermanos Quesada', tax_id: '31019988', bank: 'CR05015202001026281234', base: 0 },
].map((v) => ({ ...v, name_key: nameKey(v.name), bank_account: v.bank }));
const EMPLOYEES = [
  { name: 'Rolando Picado Mora', national_id: '104560789' },
  { name: 'Andrés Mora Solís', national_id: '109870234' },
  { name: 'Lucía Fernández Chacón', national_id: '113450678' },
].map((e) => ({ ...e, name_key: nameKey(e.name) }));

/** Historial simulado: 10 facturas por proveedor habitual, cada 11 días, montos ±12 % de su base. */
function buildHistory() {
  const out = []; let n = 1;
  for (const v of MASTER.filter((x) => x.base > 0)) {
    for (let k = 0; k < 10; k++) {
      const issue_date = weekday(shift(REF_DATE, -(5 + 11 * k + v.id)));
      const total = Math.round((v.base * (1 + 0.12 * Math.sin(k * 1.7 + v.id))) / 50) * 50;
      out.push({ id: 1000 + n, invoice_number: `H-${String(n++).padStart(4, '0')}`, number_key: `H${n}`, vendor_id: v.id, vendor_tax_id: v.tax_id, vendor_name_key: v.name_key, issue_date, total_crc: total, source: 'xml', status: 'aprobada' });
    }
  }
  return out;
}

/** Convierte datos de formulario en la factura que evaluaría el motor (igual que el registro real). */
function toInvoice(raw, source = 'manual', id = -1) {
  const { rec, issues } = cleanRecord(raw);
  const fx = rec.currency === 'USD' ? S.tipo_cambio_usd : 1;
  const vendor = MASTER.find((v) => v.tax_id === rec.tax_id);
  return {
    id, quality_issues: JSON.stringify(issues), vendor_name_key: rec.vendor_name_key, vendor_tax_id: rec.tax_id, number_key: rec.number_key,
    invoice_number: rec.invoice_number, source, issue_date: rec.issue_date ?? '', total_crc: Math.round((rec.total ?? 0) * fx * 100) / 100,
    vendor_id: vendor?.id ?? null, vendor_name: rec.vendor_name, bank_account: rec.bank_account, status: 'en_revision',
  };
}

const V = (id, extra = {}) => { const v = MASTER.find((x) => x.id === id); return { vendor_name: v.name, tax_id: v.tax_id, bank_account: v.bank, currency: 'CRC', category: 'Compras de inventario', ...extra }; };
const D = (d) => weekday(shift(REF_DATE, d));

// ---------- Matriz de casos de riesgo ----------
// expect: reglas que deben activarse y nivel esperado. prior: facturas previas que el caso necesita.
const RISK_CASES = [
  // Escenarios normales: no deben generar ninguna alerta (miden falsos positivos).
  { id: 'N-01', kind: 'normal', title: 'Compra habitual de repuestos', input: V(1, { invoice_number: 'FE-20101', issue_date: D(-2), total: 258000 }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-02', kind: 'normal', title: 'Aceite y filtros (monto habitual)', input: V(2, { invoice_number: 'FE-20102', issue_date: D(-3), total: 71500 }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-03', kind: 'normal', title: 'Pastillas de freno (monto habitual)', input: V(3, { invoice_number: 'FE-20103', issue_date: D(-1), total: 121000 }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-04', kind: 'normal', title: 'Mantenimiento eléctrico mensual', input: V(4, { invoice_number: 'FE-20104', issue_date: D(-4), total: 239000, category: 'Gastos operativos' }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-05', kind: 'normal', title: 'Papelería de oficina', input: V(5, { invoice_number: 'FE-20105', issue_date: D(-2), total: 44800, category: 'Gastos operativos' }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-06', kind: 'normal', title: 'Internet y telefonía del mes', input: V(6, { invoice_number: 'FE-20106', issue_date: D(-1), total: 47200, category: 'Gastos operativos' }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-07', kind: 'normal', title: 'Factura en dólares (se convierte a colones)', input: V(3, { invoice_number: 'FE-20107', issue_date: D(-6), total: 228, currency: 'USD' }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-08', kind: 'normal', title: 'Monto alto pero razonable (1,8 × la mediana)', input: V(1, { invoice_number: 'FE-20108', issue_date: D(-11), total: 450000 }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-09', kind: 'normal', title: 'Emitida en sábado (no domingo)', input: V(2, { invoice_number: 'FE-20109', issue_date: shift(prevSunday(REF_DATE), -1), total: 78000 }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-10', kind: 'normal', title: 'Mismo monto que otra factura, pero a 10 días', prior: [{ ...V(5, { invoice_number: 'FE-19990', issue_date: D(-12), total: 43500 }), source: 'xml' }], input: V(5, { invoice_number: 'FE-20110', issue_date: D(-2), total: 43500 }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-11', kind: 'normal', title: 'Dos facturas cercanas que no superan el límite', prior: [{ ...V(3, { invoice_number: 'FE-19991', issue_date: D(-3), total: 118000 }), source: 'xml' }], input: V(3, { invoice_number: 'FE-20111', issue_date: D(-2), total: 109000 }), expect: { rules: [], level: 'bajo' } },
  { id: 'N-12', kind: 'normal', title: 'Nombre y cédula escritos distinto (se limpian)', input: { ...V(1, { invoice_number: 'fe 20112', issue_date: D(-5), total: 241000 }), vendor_name: 'REPUESTOS DEL PACIFICO, S.A.', tax_id: '3-101-884211' }, expect: { rules: [], level: 'bajo' } },
  { id: 'N-13', kind: 'normal', title: 'Compra grande habitual de un proveedor grande', input: V(8, { invoice_number: 'FE-20113', issue_date: D(-6), total: 575000, category: 'Activos fijos' }), expect: { rules: [], level: 'bajo' } },

  // Escenarios con irregularidades: una regla por caso y combinaciones para la clasificación.
  { id: 'P-01', kind: 'irregular', title: 'Falta el número de factura', input: V(1, { invoice_number: '', issue_date: D(-3), total: 236000 }), expect: { rules: ['CALIDAD_DATOS'], level: 'medio' } },
  { id: 'P-02', kind: 'irregular', title: 'Mismo número ya recibido (mismo canal)', prior: [{ ...V(4, { invoice_number: 'FE-30001', issue_date: D(-25), total: 262000, category: 'Gastos operativos' }), source: 'manual' }], input: V(4, { invoice_number: 'FE-30001', issue_date: D(-2), total: 231000, category: 'Gastos operativos' }), expect: { rules: ['DUP_NUMERO'], level: 'alto' } },
  { id: 'P-03', kind: 'irregular', title: 'Misma factura por correo y por XML', source: 'xml', prior: [{ ...V(2, { invoice_number: 'FE-30002', issue_date: D(-4), total: 73500 }), source: 'correo' }], input: V(2, { invoice_number: 'FE-30002', issue_date: D(-4), total: 73500 }), expect: { rules: ['DUP_DOBLE_CANAL'], level: 'alto' } },
  { id: 'P-04', kind: 'irregular', title: 'Mismo monto y fecha con otro número', prior: [{ ...V(6, { invoice_number: 'FE-30003', issue_date: D(-3), total: 46900, category: 'Gastos operativos' }), source: 'xml' }], input: V(6, { invoice_number: 'FE-30004', issue_date: D(-3), total: 46900, category: 'Gastos operativos' }), expect: { rules: ['DUP_MONTO_FECHA'], level: 'medio' } },
  { id: 'P-05', kind: 'irregular', title: 'Mismo monto a 4 días con otro número', prior: [{ ...V(3, { invoice_number: 'FE-30005', issue_date: D(-8), total: 112300 }), source: 'xml' }], input: V(3, { invoice_number: 'FE-30006', issue_date: D(-4), total: 112300 }), expect: { rules: ['DUP_MONTO_CERCANO'], level: 'bajo' } },
  { id: 'P-06', kind: 'irregular', title: 'Monto justo bajo el límite (regla + IA)', input: V(8, { invoice_number: 'FE-30007', issue_date: D(-6), total: 688000, category: 'Activos fijos' }), expect: { rules: ['PAT_UMBRAL', 'ML_ANOMALIA'], level: 'medio' } },
  { id: 'P-07', kind: 'irregular', title: 'Fraccionamiento: tres facturas en tres días', prior: [{ ...V(4, { invoice_number: 'FE-30008', issue_date: D(-3), total: 268000, category: 'Gastos operativos' }), source: 'xml' }, { ...V(4, { invoice_number: 'FE-30009', issue_date: D(-2), total: 255000, category: 'Gastos operativos' }), source: 'xml' }], input: V(4, { invoice_number: 'FE-30010', issue_date: D(-1), total: 249000, category: 'Gastos operativos' }), expect: { rules: ['PAT_FRACCIONAMIENTO'], level: 'medio' } },
  { id: 'P-08', kind: 'irregular', title: 'Monto 4 veces el historial del proveedor', input: V(5, { invoice_number: 'FE-30011', issue_date: D(-2), total: 168000, category: 'Gastos operativos' }), expect: { rules: ['PAT_ATIPICO', 'ML_ANOMALIA'], level: 'medio' } },
  { id: 'P-09', kind: 'irregular', title: 'Fecha de emisión futura', input: V(3, { invoice_number: 'FE-30012', issue_date: D(6), total: 117000 }), expect: { rules: ['PAT_FECHA_FUTURA'], level: 'medio' } },
  { id: 'P-10', kind: 'irregular', title: 'Emitida en domingo', input: V(2, { invoice_number: 'FE-30013', issue_date: prevSunday(shift(REF_DATE, -2)), total: 76500 }), expect: { rules: ['PAT_FIN_SEMANA'], level: 'bajo' } },
  { id: 'P-11', kind: 'irregular', title: 'Proveedor que no está en el maestro', input: { vendor_name: 'Importadora Rueda Libre S.A.', tax_id: '3101223344', bank_account: 'CR05015202001026287001', invoice_number: 'FE-30014', issue_date: D(-3), total: 98000, currency: 'CRC', category: 'Pagos a proveedores' }, expect: { rules: ['PROV_NO_REGISTRADO'], level: 'medio' } },
  { id: 'P-12', kind: 'irregular', title: 'La cédula es de otro proveedor', input: { ...V(2, { invoice_number: 'FE-30015', issue_date: D(-2), total: 74000 }), vendor_name: 'Distribuidora Lubrimax S.A.' }, expect: { rules: ['PROV_NOMBRE'], level: 'medio' } },
  { id: 'P-13', kind: 'irregular', title: 'Proveedor del maestro con cédula inválida', input: V(9, { invoice_number: 'FE-30016', issue_date: D(-3), total: 85000, category: 'Pagos a proveedores' }), expect: { rules: ['PROV_CEDULA'], level: 'medio' } },
  { id: 'P-14', kind: 'irregular', title: 'Cuenta bancaria distinta a la del maestro', input: V(1, { invoice_number: 'FE-30017', issue_date: D(-4), total: 247000, bank_account: 'CR05015202001026289931' }), expect: { rules: ['PROV_CUENTA_CAMBIO'], level: 'medio' } },
  { id: 'P-15', kind: 'irregular', title: 'El proveedor es un empleado', input: V(7, { invoice_number: 'FE-30018', issue_date: D(-5), total: 95000, category: 'Pagos a proveedores' }), expect: { rules: ['PROV_EMPLEADO'], level: 'alto' } },
  { id: 'P-16', kind: 'irregular', title: 'Monto 8 veces el historial (IA + regla)', input: V(4, { invoice_number: 'FE-30019', issue_date: D(-3), total: 1950000, category: 'Gastos operativos' }), expect: { rules: ['PAT_ATIPICO', 'ML_ANOMALIA'], level: 'medio' } },
  { id: 'P-17', kind: 'irregular', title: 'Monto muy bajo para el proveedor (solo la IA lo detecta)', input: V(8, { invoice_number: 'FE-30020', issue_date: D(-9), total: 18500, category: 'Activos fijos' }), expect: { rules: ['ML_ANOMALIA'], level: 'bajo' } },
  { id: 'P-18', kind: 'irregular', title: 'Empleado fuera del maestro', input: { vendor_name: 'Andrés Mora Solís', tax_id: '109870234', bank_account: 'CR05015202001026287788', invoice_number: 'FE-30021', issue_date: D(-3), total: 120000, currency: 'CRC', category: 'Pagos a proveedores' }, expect: { rules: ['PROV_NO_REGISTRADO', 'PROV_EMPLEADO'], level: 'alto' } },
  { id: 'P-19', kind: 'irregular', title: 'Cuenta cambiada y emitida en domingo', input: V(1, { invoice_number: 'FE-30022', issue_date: prevSunday(shift(REF_DATE, -9)), total: 252000, bank_account: 'CR05015202001026289931' }), expect: { rules: ['PROV_CUENTA_CAMBIO', 'PAT_FIN_SEMANA'], level: 'alto' } },
  { id: 'P-20', kind: 'irregular', title: 'Proveedor fuera del maestro con fecha futura', input: { vendor_name: 'Importadora MotoParts Ltda.', tax_id: '3102112233', bank_account: 'CR05015202001026283344', invoice_number: 'FE-30023', issue_date: D(8), total: 310000, currency: 'CRC', category: 'Compras de inventario' }, expect: { rules: ['PROV_NO_REGISTRADO', 'PAT_FECHA_FUTURA'], level: 'alto' } },
  { id: 'P-21', kind: 'irregular', title: 'Duplicado por monto y fecha, en domingo', prior: [{ ...V(6, { invoice_number: 'FE-30024', issue_date: nextSunday(shift(REF_DATE, -20)), total: 45900, category: 'Gastos operativos' }), source: 'xml' }], input: V(6, { invoice_number: 'FE-30025', issue_date: nextSunday(shift(REF_DATE, -20)), total: 45900, category: 'Gastos operativos' }), expect: { rules: ['DUP_MONTO_FECHA', 'PAT_FIN_SEMANA'], level: 'alto' } },
];

const ruleText = (rules) => (rules.length ? rules.map((r) => `${codeOfRule[r]} ${r}`).join(', ') : 'ninguna alerta');
const inputText = (raw, prior) => {
  const t = `${raw.vendor_name || '(sin proveedor)'} · céd. ${raw.tax_id || '—'} · n.º ${raw.invoice_number || '(vacío)'} · ${raw.issue_date} · ${raw.currency === 'USD' ? `USD ${raw.total}` : money(raw.total)} · cuenta …${String(raw.bank_account || '').slice(-4)}`;
  return prior?.length ? `${t} | previas: ${prior.map((p) => `${p.invoice_number} (${p.issue_date}, ${money(p.total)}, ${p.source})`).join('; ')}` : t;
};

function runRiskCases() {
  const history = buildHistory();
  // El modelo se entrena una vez con el historial simulado, como en producción.
  const model = trainModel(history, S.limite_aprobacion);
  return RISK_CASES.map((c) => {
    const priors = (c.prior || []).map((p, i) => toInvoice(p, p.source, 900 + i));
    const inv = toInvoice(c.input, c.source || 'manual');
    const pool = [...history, ...priors];
    const others = pool.filter((o) => o.status !== 'rechazada' && (o.vendor_name_key === inv.vendor_name_key || (inv.vendor_tax_id && o.vendor_tax_id === inv.vendor_tax_id)));
    let ml = null;
    const t0 = performance.now();
    const findings = evaluateInvoice(inv, S, W, {
      others, today: REF_DATE, model,
      vendorOf: (id) => MASTER.find((v) => v.id === id) || null,
      employeeOf: (x) => EMPLOYEES.find((e) => e.national_id === (x.vendor_tax_id || '') || e.name_key === (x.vendor_name_key || '')) || null,
      collectMl: (r) => { ml = r; },
    });
    const ms = performance.now() - t0;
    const score = Math.min(100, findings.reduce((s, f) => s + f.weight, 0));
    const level = levelFor(score, S);
    const got = findings.map((f) => f.rule);
    const exp = c.expect.rules;
    const rulesOk = got.length === exp.length && exp.every((r) => got.includes(r));
    const pass = rulesOk && level === c.expect.level;
    const codes = [...new Set((exp.length ? exp : got.length ? got : []).map((r) => codeOfRule[r]))];
    return {
      id: c.id, kind: c.kind, title: c.title, controls: codes.length ? codes.join(', ') : 'C-01 a C-16 (ninguno debe activarse)',
      input: inputText(c.input, c.prior), expected: `${ruleText(exp)} · riesgo ${c.expect.level}`, obtained: `${ruleText(got)} · riesgo ${level} (${score})`,
      procedure: 'Se registra la factura con el motor de riesgo (evaluateInvoice) sobre el historial simulado y se comparan las reglas activadas y el nivel con lo esperado.',
      evidence: findings.length ? findings.map((f) => `${f.rule}: ${f.detail}`).join(' | ') : `Sin hallazgos${ml ? ` · puntaje del modelo ${ml.score.toFixed(2)} (umbral ${ml.threshold.toFixed(2)})` : ''}`,
      pass, ms: Math.round(ms * 100) / 100, expectedRules: exp, obtainedRules: got, expectedLevel: c.expect.level, obtainedLevel: level, score, mlScore: ml?.score ?? null,
    };
  });
}

// ---------- Controles de proceso ----------
function runProcessCases() {
  const out = [];
  const add = (id, kind, controls, title, input, expected, fn, procedure) => {
    const t0 = performance.now();
    const { obtained, evidence, ok } = fn();
    out.push({ id, kind, title, controls, input, expected, obtained, procedure, evidence, pass: ok, ms: Math.round((performance.now() - t0) * 100) / 100 });
  };
  const inv = { id: 1, created_by: 10, approved_1_by: null, risk_level: 'medio', status: 'en_revision' };
  const pre = (i, actor, note = '') => approvalPrecheck(i, { id: actor }, note);

  add('K-01', 'irregular', 'C-17', 'La misma persona registra y aprueba', 'Factura registrada por el usuario 10; aprueba el usuario 10', 'bloqueado (segregación de funciones)',
    () => { const r = pre(inv, 10); return { ok: r?.code === 'SEGREGACION_FUNCIONES', obtained: r ? `bloqueado: ${r.message}` : 'permitido', evidence: r ? `approvalPrecheck → ${r.code}. En la app se responde HTTP 403 y queda «SEGREGACION_BLOQUEADA» en la bitácora.` : 'sin bloqueo' }; },
    'Se llama al control previo de aprobación (approvalPrecheck), el mismo que usa la API.');
  add('K-02', 'normal', 'C-17', 'Otra persona aprueba lo que registró un compañero', 'Factura registrada por el usuario 10; aprueba el usuario 11', 'permitido',
    () => { const r = pre(inv, 11); return { ok: r === null, obtained: r ? `bloqueado: ${r.message}` : 'permitido', evidence: r ? r.code : 'approvalPrecheck → sin bloqueo' }; },
    'Se llama a approvalPrecheck con un usuario distinto del que registró.');
  const lvl2 = { ...inv, approved_1_by: 11, required_approvals: 2 };
  add('K-03', 'irregular', 'C-18', 'La misma persona hace los dos niveles', 'Nivel 1 aprobado por el usuario 11; el usuario 11 intenta el nivel 2', 'bloqueado (segregación de funciones)',
    () => { const r = pre(lvl2, 11); return { ok: r?.code === 'SEGREGACION_FUNCIONES', obtained: r ? `bloqueado: ${r.message}` : 'permitido', evidence: r ? `approvalPrecheck → ${r.code} (HTTP 403 en la app)` : 'sin bloqueo' }; },
    'Se llama a approvalPrecheck con la misma persona del primer nivel.');
  add('K-04', 'normal', 'C-18', 'Otra persona completa el segundo nivel', 'Nivel 1 por el usuario 11; nivel 2 por el usuario 12', 'permitido',
    () => { const r = pre(lvl2, 12); return { ok: r === null, obtained: r ? `bloqueado: ${r.message}` : 'permitido', evidence: r ? r.code : 'approvalPrecheck → sin bloqueo' }; },
    'Se llama a approvalPrecheck con una persona distinta para el segundo nivel.');
  add('K-05', 'irregular', 'C-19', 'Monto sobre el límite', `Total ${money(S.limite_aprobacion + 50000)} (límite ${money(S.limite_aprobacion)})`, '2 aprobaciones requeridas',
    () => { const n = requiredApprovals(S.limite_aprobacion + 50000, S); return { ok: n === 2, obtained: `${n} aprobación(es) requerida(s)`, evidence: `requiredApprovals → ${n}` }; },
    'Se calcula cuántas aprobaciones exige el monto (requiredApprovals).');
  add('K-06', 'normal', 'C-19', 'Monto bajo el límite', `Total ${money(S.limite_aprobacion - 50000)}`, '1 aprobación requerida',
    () => { const n = requiredApprovals(S.limite_aprobacion - 50000, S); return { ok: n === 1, obtained: `${n} aprobación(es) requerida(s)`, evidence: `requiredApprovals → ${n}` }; },
    'Se calcula cuántas aprobaciones exige el monto (requiredApprovals).');
  const high = { ...inv, risk_level: 'alto' };
  add('K-07', 'irregular', 'C-20', 'Riesgo alto aprobado sin justificación', 'Factura de riesgo alto; nota «ok» (2 caracteres)', 'bloqueado (falta justificación)',
    () => { const r = pre(high, 11, 'ok'); return { ok: r?.code === 'VALIDACION', obtained: r ? `bloqueado: ${r.message}` : 'permitido', evidence: r ? `approvalPrecheck → ${r.code} (HTTP 422 en la app)` : 'sin bloqueo' }; },
    'Se llama a approvalPrecheck con una nota corta para una factura de riesgo alto.');
  add('K-08', 'normal', 'C-20', 'Riesgo alto con justificación suficiente', 'Factura de riesgo alto; nota «Revisada contra orden de compra 418»', 'permitido',
    () => { const r = pre(high, 11, 'Revisada contra orden de compra 418'); return { ok: r === null, obtained: r ? `bloqueado: ${r.message}` : 'permitido', evidence: r ? r.code : 'approvalPrecheck → sin bloqueo' }; },
    'Se llama a approvalPrecheck con una justificación de más de 10 caracteres.');
  add('K-09', 'normal', 'C-21', 'La bitácora real está íntegra', 'Toda la bitácora de la base de datos', 'íntegra',
    () => {
      const r = verifyChain();
      const forks = r.forks?.length ? ` · ${r.forks.length} bifurcación(es) por escritura simultánea con contenido intacto (registros ${r.forks.slice(0, 5).map((x) => `#${x}`).join(', ')}${r.forks.length > 5 ? '…' : ''})` : '';
      return { ok: r.ok, obtained: r.ok ? `íntegra (${r.count} registros)${forks}` : `ALTERADA en el registro #${r.brokenAt} (${r.reason})`, evidence: r.ok ? `Último hash: ${r.lastHash}${forks}` : `Primer registro alterado: #${r.brokenAt} · ${r.reason}` };
    },
    'Se recalcula el hash SHA-256 de cada registro y se compara con el guardado y con el del registro anterior (verifyChain).');
  add('K-10', 'irregular', 'C-21', 'Alteración simulada de un registro', 'Copia en memoria de los últimos 50 registros; se cambia el detalle de uno', 'alteración detectada en ese registro',
    () => {
      const rows = all('SELECT * FROM audit_log ORDER BY id DESC LIMIT 50').reverse();
      if (rows.length < 3) return { ok: false, obtained: 'sin registros suficientes', evidence: '—' };
      const target = rows[Math.floor(rows.length / 2)];
      const copy = rows.map((r) => (r.id === target.id ? { ...r, detail: `${r.detail || ''} [ALTERADO]` } : r));
      const r = verifyRows(copy);
      return { ok: !r.ok && r.brokenAt === target.id, obtained: r.ok ? 'no detectada' : `alteración detectada en el registro #${r.brokenAt}`, evidence: `Se alteró el registro #${target.id} (solo en la copia; la base no se modifica: tiene disparadores que rechazan UPDATE y DELETE).` };
    }, 'Se altera un registro en una copia en memoria y se verifica la cadena (verifyRows).');
  const base = { invoice_number: 'FE-1234', total: 100000, bank_account: 'CR05015202001026284066', issue_date: '2026-11-20' };
  add('K-11', 'irregular', 'C-22', 'Corrección manual del total y la cuenta', 'Total 100000 → 120000; cuenta …4066 → …9931; el número no cambia', '2 cambios registrados con valor anterior y nuevo',
    () => {
      const ch = manualChanges(base, { invoice_number: 'FE-1234', total: '120000', bank_account: 'CR05015202001026289931' });
      return { ok: ch.length === 2 && ch.some((c) => c.from === '100000' && c.to === '120000'), obtained: `${ch.length} cambio(s) registrados`, evidence: ch.map((c) => `${c.field}: «${c.from}» → «${c.to}»`).join(' | ') };
    }, 'Se calcula el registro de modificaciones (manualChanges), el mismo que guarda la revisión de una factura.');
  add('K-12', 'normal', 'C-22', 'Guardar sin cambiar nada', 'Se envían los mismos valores', 'ningún cambio registrado',
    () => { const ch = manualChanges(base, { invoice_number: 'FE-1234', total: '100000' }); return { ok: ch.length === 0, obtained: `${ch.length} cambio(s) registrados`, evidence: ch.length ? JSON.stringify(ch) : 'Sin entradas: no se registran cambios inexistentes' }; },
    'Se calcula manualChanges con los mismos valores.');
  return out;
}

// ---------- Evaluación del modelo de IA con datos etiquetados ----------
function gaussian(rand) { let u = 0; let v = 0; while (u === 0) u = rand(); while (v === 0) v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

export function evaluateModel(threshold = S.umbral_modelo / 100) {
  const rand = rng(424242);
  const rows = []; let id = 1;
  const vendors = Array.from({ length: 12 }, (_, i) => ({ key: `V${i + 1}`, base: Math.round(30000 * 1.35 ** i) }));
  // 300 facturas normales: 25 por proveedor, cada ~14 días (±3), montos log-normales (σ = 0,2).
  for (const v of vendors) {
    for (let k = 0; k < 25; k++) {
      const date = shift(REF_DATE, -(k * 14 + Math.floor(rand() * 7) - 3) - 2);
      rows.push({ id: id++, vendor_tax_id: v.key, vendor_name_key: v.key, issue_date: date, total_crc: Math.round(v.base * Math.exp(0.2 * gaussian(rand))), label: 0, kind: 'normal' });
    }
  }
  // 18 anomalías sembradas de 6 tipos.
  const anomalies = [];
  const pick = (i) => vendors[(i * 5) % vendors.length];
  for (let i = 0; i < 3; i++) { const v = pick(i); anomalies.push({ vendor_tax_id: v.key, vendor_name_key: v.key, issue_date: shift(REF_DATE, -(30 + i * 40)), total_crc: v.base * (7 + i * 2), kind: 'monto muy alto' }); }
  for (let i = 0; i < 3; i++) { const v = pick(i + 3); anomalies.push({ vendor_tax_id: v.key, vendor_name_key: v.key, issue_date: shift(REF_DATE, -(60 + i * 30)), total_crc: Math.round(v.base * 0.08), kind: 'monto muy bajo' }); }
  for (let i = 0; i < 3; i++) {
    const v = pick(i + 6); const d = shift(REF_DATE, -(90 + i * 50));
    for (let j = 0; j < 3; j++) anomalies.push({ vendor_tax_id: v.key, vendor_name_key: v.key, issue_date: shift(d, j), total_crc: Math.round(v.base * 1.6), kind: 'ráfaga de facturas' });
  }
  for (let i = 0; i < 3; i++) { const v = pick(i + 1); anomalies.push({ vendor_tax_id: v.key, vendor_name_key: v.key, issue_date: shift(REF_DATE, -(45 + i * 70)), total_crc: Math.round(S.limite_aprobacion * 0.98), kind: 'casi el límite' }); }
  for (let i = 0; i < 3; i++) anomalies.push({ vendor_tax_id: `NUEVO${i}`, vendor_name_key: `NUEVO${i}`, issue_date: shift(REF_DATE, -(20 + i * 33)), total_crc: 2400000 + i * 350000, kind: 'proveedor nuevo con monto muy alto' });
  for (const a of anomalies) rows.push({ ...a, id: id++, label: 1 });

  const t0 = performance.now();
  const model = trainModel(rows, S.limite_aprobacion);
  const trainMs = performance.now() - t0;
  const byVendor = new Map();
  for (const r of rows) (byVendor.get(r.vendor_tax_id) || byVendor.set(r.vendor_tax_id, []).get(r.vendor_tax_id)).push(r);
  const scored = rows.map((r) => {
    const others = byVendor.get(r.vendor_tax_id).filter((o) => o !== r);
    const ml = scoreWithModel(model, r, others, threshold);
    const x = featuresFor(r, others, S.limite_aprobacion);
    // Comparación: regla estadística simple (z robusto > 2,5 contra el historial del proveedor).
    const zRule = x[1] != null && Math.abs(x[1]) > 2.5 ? 1 : 0;
    return { ...r, score: ml.score, pred: ml.anomalous ? 1 : 0, zRule };
  });
  const metrics = (key) => {
    const tp = scored.filter((r) => r[key] && r.label).length; const fp = scored.filter((r) => r[key] && !r.label).length;
    const fn = scored.filter((r) => !r[key] && r.label).length; const tn = scored.filter((r) => !r[key] && !r.label).length;
    const precision = tp + fp ? tp / (tp + fp) : 0; const recall = tp + fn ? tp / (tp + fn) : 0;
    return { tp, fp, fn, tn, precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0, fpr: fp + tn ? fp / (fp + tn) : 0 };
  };
  // AUC (probabilidad de que una anomalía tenga más puntaje que una factura normal).
  const pos = scored.filter((r) => r.label); const neg = scored.filter((r) => !r.label);
  let wins = 0; for (const p of pos) for (const n of neg) wins += p.score > n.score ? 1 : p.score === n.score ? 0.5 : 0;
  const byKind = {};
  for (const r of pos) { byKind[r.kind] ??= { total: 0, detected: 0 }; byKind[r.kind].total++; byKind[r.kind].detected += r.pred; }
  // Curva de umbrales: cómo cambian precisión y sensibilidad al mover el umbral.
  const curve = [0.5, 0.55, 0.6, 0.65, 0.7].map((t) => {
    const tp = scored.filter((r) => r.score >= t && r.label).length; const fp = scored.filter((r) => r.score >= t && !r.label).length;
    return { threshold: t, precision: tp + fp ? tp / (tp + fp) : 0, recall: tp / pos.length, fpr: fp / neg.length };
  });
  return {
    dataset: { total: rows.length, normales: neg.length, anomalias: pos.length, proveedores: vendors.length + 3, seed: 424242 },
    threshold, model: { ...MODEL_INFO }, trainMs: Math.round(trainMs),
    isolationForest: metrics('pred'), zRule: metrics('zRule'), auc: wins / (pos.length * neg.length), byKind, curve,
  };
}

// ---------- Ejecución completa ----------
const ratio = (a, b) => (b ? a / b : 0);

export function runTestBench(actor, { ip, device } = {}) {
  const t0 = performance.now();
  const risk = runRiskCases();
  const proc = runProcessCases();
  const ml = evaluateModel();
  const totalMs = performance.now() - t0;

  // Métricas por regla: cada caso × cada regla es una observación (esperada sí/no, obtenida sí/no).
  let tp = 0; let fp = 0; let fn = 0; let tn = 0;
  for (const c of risk) for (const r of RULE_KEYS) {
    const e = c.expectedRules.includes(r); const g = c.obtainedRules.includes(r);
    if (e && g) tp++; else if (!e && g) fp++; else if (e && !g) fn++; else tn++;
  }
  const normals = risk.filter((c) => c.kind === 'normal');
  const irregular = risk.filter((c) => c.kind === 'irregular');
  const all_ = [...risk, ...proc];
  const summary = {
    ref_date: REF_DATE, params: S, cases: all_.length, passed: all_.filter((c) => c.pass).length,
    risk: {
      cases: risk.length, normals: normals.length, irregular: irregular.length,
      tp, fp, fn, tn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), fpr: ratio(fp, fp + tn),
      normals_with_alerts: normals.filter((c) => c.obtainedRules.length).length,
      false_positive_rate_cases: ratio(normals.filter((c) => c.obtainedRules.length).length, normals.length),
      irregular_detected: irregular.filter((c) => c.expectedRules.every((r) => c.obtainedRules.includes(r))).length,
      level_accuracy: ratio(risk.filter((c) => c.obtainedLevel === c.expectedLevel).length, risk.length),
      avg_ms: ratio(risk.reduce((s, c) => s + c.ms, 0), risk.length),
    },
    process: { cases: proc.length, passed: proc.filter((c) => c.pass).length },
    ml, total_ms: Math.round(totalMs),
    controls_covered: [...new Set(all_.flatMap((c) => c.controls.match(/C-\d\d/g) || []))].length,
  };
  const results = all_.map(({ expectedRules, obtainedRules, expectedLevel, obtainedLevel, ...c }) => c);
  const created_at = new Date().toISOString();
  const hash = crypto.createHash('sha256').update(JSON.stringify([created_at, summary, results])).digest('hex');
  const r = run('INSERT INTO ap_test_runs (created_at,user_id,user_name,summary,results,hash) VALUES (?,?,?,?,?,?)',
    created_at, actor?.id ?? null, actor?.name ?? 'Sistema', JSON.stringify(summary), JSON.stringify(results), hash);
  const id = Number(r.lastInsertRowid);
  logEvent({ user: actor, action: 'CXP_BANCO_PRUEBAS', entity: 'banco_pruebas', entityId: id, ip, device,
    detail: `Ejecución #${id}: ${summary.passed}/${summary.cases} casos aprobados · precisión ${(summary.risk.precision * 100).toFixed(1)} % · sensibilidad ${(summary.risk.recall * 100).toFixed(1)} % · falsos positivos ${(summary.risk.fpr * 100).toFixed(1)} % · SHA-256 ${hash.slice(0, 16)}…` });
  return getRun(id);
}

export function getRun(id) {
  const r = get('SELECT * FROM ap_test_runs WHERE id=?', id);
  if (!r) throw new HttpError(404, 'NO_ENCONTRADO', 'Ejecución no encontrada');
  const results = JSON.parse(r.results); const summary = JSON.parse(r.summary);
  const check = crypto.createHash('sha256').update(JSON.stringify([r.created_at, summary, results])).digest('hex');
  return { id: r.id, created_at: r.created_at, user_name: r.user_name, hash: r.hash, intact: check === r.hash, summary, results };
}

export const listRuns = () => all('SELECT id,created_at,user_name,hash,summary FROM ap_test_runs ORDER BY id DESC LIMIT 20')
  .map((r) => { const s = JSON.parse(r.summary); return { id: r.id, created_at: r.created_at, user_name: r.user_name, hash: r.hash, passed: s.passed, cases: s.cases, precision: s.risk.precision, recall: s.risk.recall, fpr: s.risk.fpr }; });

/** Matriz de casos de prueba en Excel (una fila por caso), lista para anexar al documento. */
export function runToXlsx(id) {
  const run_ = getRun(id);
  const table = [
    ['ID', 'Tipo de escenario', 'Control(es)', 'Caso', 'Datos simulados de entrada', 'Resultado esperado', 'Resultado obtenido', 'Procedimiento de verificación', 'Evidencia', 'Resultado', 'Tiempo (ms)'],
    ...run_.results.map((c) => [c.id, c.kind === 'normal' ? 'Normal' : 'Irregular', c.controls, c.title, c.input, c.expected, c.obtained, c.procedure, c.evidence, c.pass ? 'Aprobado' : 'Fallido', c.ms]),
    [],
    ['Ejecución', `#${run_.id}`, 'Fecha', run_.created_at, 'Usuario', run_.user_name, 'SHA-256', run_.hash],
  ];
  return { body: buildXlsx('Matriz de pruebas', table), filename: `banco-de-pruebas-${run_.id}.xlsx` };
}
