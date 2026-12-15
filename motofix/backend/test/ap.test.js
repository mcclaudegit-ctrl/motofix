import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'motofix-cxp-'));
process.env.DB_PATH = path.join(dir, 't.db');
process.env.DATA_DIR = dir;
process.env.DEMO_MODE = 'true';
delete process.env.AI_API_KEY;

const { createApp, resetRateLimits } = await import('../src/lib/http.js');
const { buildRouter } = await import('../src/routes/index.js');
const { seed } = await import('../src/seed.js');
const { cleanRecord, parseAmount, parseDate, nameKey, numberKey, cleanName } = await import('../src/services/ap-clean.js');
const { DatabaseSync } = await import('node:sqlite');

let server; let base; const tokens = {};
before(async () => {
  await seed();
  server = createApp(buildRouter());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const k of ['admin', 'gerente', 'contador', 'auditor', 'recepcionista']) {
    tokens[k] = (await call('POST', '/api/auth/demo-login', null, { key: k })).body.token;
  }
});
after(() => server.close());

async function call(method, url, token, body) {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}
async function raw(url, token, buf, contentType = 'application/octet-stream') {
  const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': contentType, Authorization: `Bearer ${token}` }, body: buf });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}
const manual = (over = {}) => ({ vendor_name: 'Repuestos del Pacífico S.A.', tax_id: '3-101-884211', invoice_number: `T-${Math.random().toString(36).slice(2, 8)}`,
  issue_date: '2026-11-10', currency: 'CRC', total: 150000, category: 'Compras de inventario', ...over });

test('limpieza: montos, fechas, nombres y números', () => {
  assert.equal(parseAmount('₡1.250.000,00'), 1250000);
  assert.equal(parseAmount('$1,250.50'), 1250.5);
  assert.equal(parseDate('03/11/2026'), '2026-11-03');
  assert.equal(parseDate('2026-02-31'), null);
  assert.equal(cleanName('repuestos del PACIFICO s.a.'), 'repuestos del PACIFICO S.A.');
  assert.equal(nameKey('Repuestos del Pacífico S.A.'), nameKey('REPUESTOS DEL PACIFICO SA'));
  assert.equal(numberKey('FE-000123'), numberKey('FE-123'));
  const { rec, log, issues } = cleanRecord({ vendor_name: 'x', tax_id: '3-101-884211', invoice_number: 'A1', issue_date: '01/12/2026', total: '₡ 500.000,00', currency: 'colones' });
  assert.equal(rec.tax_id, '3101884211');
  assert.equal(rec.total, 500000);
  assert.equal(rec.subtotal + rec.tax, 500000, 'IVA calculado desde el total');
  assert.ok(log.some((l) => l.field === 'Fecha' && l.to === '2026-12-01'));
  assert.equal(issues.filter((i) => i.critical).length, 0);
  const bad = cleanRecord({ vendor_name: '', total: '' });
  assert.ok(bad.issues.some((i) => i.critical && i.field === 'Total'));
});

test('motor de riesgo: duplicado por número y factura por dos canales', async () => {
  const seeded = await call('GET', '/api/ap/invoices?q=FE-REP-2201', tokens.contador);
  assert.equal(seeded.body.invoices.length, 2);
  const dup = seeded.body.invoices.find((i) => i.source === 'xml');
  const detail = await call('GET', `/api/ap/invoices/${dup.id}`, tokens.contador);
  assert.ok(detail.body.findings.some((f) => f.rule === 'DUP_DOBLE_CANAL' || f.rule === 'DUP_NUMERO'));
  assert.equal(detail.body.risk_level, 'alto');
});

test('fraccionamiento y monto atípico quedan marcados en el dashboard', async () => {
  const d = await call('GET', '/api/ap/dashboard', tokens.gerente);
  assert.equal(d.status, 200);
  assert.ok(d.body.top_rules.some((r) => r.rule === 'PAT_FRACCIONAMIENTO'));
  assert.ok(d.body.top_rules.some((r) => r.rule === 'PAT_ATIPICO'));
  assert.ok(d.body.critical.length > 0);
  assert.ok(d.body.by_level.alto.count >= 1);
});

test('el contador no puede aprobar la factura que él registró (segregación)', async () => {
  const created = await call('POST', '/api/ap/invoices', tokens.contador, manual());
  assert.equal(created.status, 200);
  const id = created.body.invoice.id;
  const self = await call('POST', `/api/ap/invoices/${id}/approve`, tokens.contador, { note: '' });
  assert.equal(self.status, 403);
  assert.equal(self.body.error, 'SEGREGACION_FUNCIONES');
});

test('segundo nivel sobre ₡700.000: gerente aprueba y el mismo gerente no puede completar', async () => {
  const created = await call('POST', '/api/ap/invoices', tokens.contador, manual({ total: 900000 }));
  const id = created.body.invoice.id;
  assert.equal(created.body.invoice.required_approvals, 2);
  const first = await call('POST', `/api/ap/invoices/${id}/approve`, tokens.gerente, { note: 'Compra aprobada por orden' });
  assert.equal(first.status, 200);
  assert.equal(first.body.invoice.status, 'aprobada_parcial');
  const again = await call('POST', `/api/ap/invoices/${id}/approve`, tokens.gerente, { note: 'otra vez' });
  assert.equal(again.status, 403);
  assert.equal(again.body.error, 'SEGREGACION_FUNCIONES', 'el gerente aprobó el primer nivel: no puede firmar también el segundo');
  const second = await call('POST', `/api/ap/invoices/${id}/approve`, tokens.admin, { note: 'Segundo nivel: sobre el límite' });
  assert.equal(second.status, 200);
  assert.equal(second.body.invoice.status, 'aprobada');
});

test('factura con datos mínimos incompletos no se puede aprobar hasta corregirla', async () => {
  const created = await call('POST', '/api/ap/invoices', tokens.contador, manual({ invoice_number: '' }));
  assert.equal(created.status, 200);
  const id = created.body.invoice.id;
  assert.equal(created.body.invoice.needs_human_review, 1);
  const blocked = await call('POST', `/api/ap/invoices/${id}/approve`, tokens.gerente, { note: '' });
  assert.equal(blocked.status, 409);
  const fixed = await call('PATCH', `/api/ap/invoices/${id}`, tokens.contador, { invoice_number: 'FE-CORREGIDA-1', confirm: true });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.invoice.needs_human_review, 0);
  assert.ok(fixed.body.invoice.cleaning_log.some((l) => l.field.startsWith('Corrección manual')));
  const ok = await call('POST', `/api/ap/invoices/${id}/approve`, tokens.gerente, { note: '' });
  assert.equal(ok.status, 200);
});

test('bandeja simulada: cumple, parcial y no cumple con su respuesta correspondiente', async () => {
  const cumple = await call('POST', '/api/ap/inbox/simulate', tokens.contador, { scenario: 'cumple' });
  assert.equal(cumple.status, 200);
  assert.match(cumple.body.outcome, /Procesada automáticamente/);
  assert.equal(cumple.body.invoice.source, 'xml');
  const parcial = await call('POST', '/api/ap/inbox/simulate', tokens.contador, { scenario: 'parcial' });
  assert.equal(parcial.body.invoice.needs_human_review, 1);
  assert.match(parcial.body.outcome, /revisión humana/);
  const no = await call('POST', '/api/ap/inbox/simulate', tokens.contador, { scenario: 'no_cumple' });
  assert.match(no.body.outcome, /Incompleta|reenviar|Solicitamos/);
  const bad = await call('POST', '/api/ap/inbox/simulate', tokens.contador, { scenario: 'otro' });
  assert.equal(bad.status, 422);
  const aud = await call('POST', '/api/ap/inbox/simulate', tokens.auditor, { scenario: 'cumple' });
  assert.equal(aud.status, 403, 'el auditor no recibe facturas');
});

test('PDF sin proveedor de IA configurado se rechaza con mensaje claro', async () => {
  const r = await raw('/api/ap/invoices/pdf', tokens.contador, Buffer.from('%PDF-1.4 test'));
  assert.equal(r.status, 422);
  assert.equal(r.body.error, 'EXTRACCION_NO_DISPONIBLE');
  const notPdf = await raw('/api/ap/invoices/pdf', tokens.contador, Buffer.from('hola'));
  assert.equal(notPdf.body.error, 'FORMATO_INVALIDO');
});

test('importación de base SQLite externa en solo lectura, con mapeo validado', async () => {
  const f = path.join(dir, 'externa.db');
  const db = new DatabaseSync(f);
  db.exec(`CREATE TABLE cuentas (proveedor TEXT, factura TEXT, fecha TEXT, monto REAL, cedula TEXT);
           INSERT INTO cuentas VALUES ('Lubricantes Altura','EXT-1','2026-11-05',75000,'3101771903'),
                                      ('Papelería Central','EXT-2','05/11/2026','₡ 33.000,00','3101332201'),
                                      ('Proveedor Nuevo','EXT-3','2026-11-06',10000,'');`);
  db.close();
  const up = await raw('/api/ap/import/inspect?name=externa.db', tokens.recepcionista, fs.readFileSync(f));
  assert.equal(up.status, 403, 'la recepcionista no puede importar bases externas');
  const admin = await raw('/api/ap/import/inspect?name=externa.db', tokens.admin, fs.readFileSync(f));
  assert.equal(admin.status, 200);
  assert.equal(admin.body.kind, 'sqlite');
  const t = admin.body.tables.find((x) => x.name === 'cuentas');
  assert.equal(t.rows, 3);
  const mapping = { vendor_name: 'proveedor', invoice_number: 'factura', issue_date: 'fecha', total: 'monto', tax_id: 'cedula' };
  const bad = await call('POST', '/api/ap/import/run', tokens.admin, { token: admin.body.token, table: 'cuentas', mapping: { ...mapping, total: 'monto; DROP TABLE users' } });
  assert.equal(bad.status, 422);
  const missing = await call('POST', '/api/ap/import/run', tokens.admin, { token: admin.body.token, table: 'cuentas', mapping: { vendor_name: 'proveedor' } });
  assert.equal(missing.status, 422);
  const run = await call('POST', '/api/ap/import/run', tokens.admin, { token: admin.body.token, table: 'cuentas', mapping });
  assert.equal(run.status, 200);
  assert.equal(run.body.created, 3);
  assert.equal(run.body.rows_read, 3);
  const reuse = await call('POST', '/api/ap/import/run', tokens.admin, { token: admin.body.token, table: 'cuentas', mapping });
  assert.equal(reuse.status, 410, 'el token de importación es de un solo uso');
  const garbage = await raw('/api/ap/import/inspect?name=x.db', tokens.admin, Buffer.from('SQLite format 3\0basura'));
  assert.equal(garbage.body.error, 'SQLITE_INVALIDO');
  const dbNow = new DatabaseSync(f); dbNow.exec("CREATE TABLE t2 (x TEXT)"); dbNow.close();
  assert.ok(fs.existsSync(f));
});

test('importación CSV con la misma limpieza y motor de riesgo', async () => {
  const csv = 'Proveedor;Factura;Fecha;Total;Moneda\nRepuestos del Pacífico S.A.;CSV-7;2026-11-07;"₡ 120.000,00";colones\n';
  const up = await raw('/api/ap/import/inspect?name=carga.csv', tokens.admin, Buffer.from(csv, 'utf8'), 'text/csv');
  assert.equal(up.body.kind, 'csv');
  const run = await call('POST', '/api/ap/import/run', tokens.admin, { token: up.body.token, mapping: { vendor_name: 'Proveedor', invoice_number: 'Factura', issue_date: 'Fecha', total: 'Total', currency: 'Moneda' } });
  assert.equal(run.body.created, 1, JSON.stringify(run.body.errors));
});

test('reportes: PDF válido, Excel y CSV con BOM', async () => {
  const pdf = await call('POST', '/api/ap/reports', tokens.auditor, { kind: 'riesgo', format: 'pdf' });
  assert.equal(pdf.status, 200);
  const dl = await fetch(`${base}/api/ap/reports/${pdf.body.report.id}/download`, { headers: { Authorization: `Bearer ${tokens.auditor}` } });
  const buf = Buffer.from(await dl.arrayBuffer());
  assert.equal(buf.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.ok(buf.toString('latin1').includes('%%EOF'));
  for (const format of ['xlsx', 'xls']) { // «xls» (pantallas antiguas) también produce un .xlsx moderno
    const x = await call('POST', '/api/ap/reports', tokens.gerente, { kind: 'hallazgos', format });
    assert.equal(x.status, 200);
    assert.equal(x.body.report.format, 'xlsx');
    const dx = await fetch(`${base}/api/ap/reports/${x.body.report.id}/download`, { headers: { Authorization: `Bearer ${tokens.gerente}` } });
    assert.match(dx.headers.get('content-type'), /spreadsheetml\.sheet/);
    assert.match(dx.headers.get('content-disposition') || '', /\.xlsx/);
    const xb = Buffer.from(await dx.arrayBuffer());
    assert.equal(xb.subarray(0, 4).toString('latin1'), 'PK\u0003\u0004');
  }
  const csv = await call('POST', '/api/ap/reports', tokens.gerente, { kind: 'pendientes', format: 'csv' });
  const dc = await fetch(`${base}/api/ap/reports/${csv.body.report.id}/download`, { headers: { Authorization: `Bearer ${tokens.gerente}` } });
  const cb = Buffer.from(await dc.arrayBuffer());
  assert.equal(cb[0], 0xef); assert.equal(cb[1], 0xbb); assert.equal(cb[2], 0xbf);
  const forbidden = await call('POST', '/api/ap/reports', tokens.recepcionista, { kind: 'riesgo', format: 'pdf' });
  assert.equal(forbidden.status, 403);
});

test('configuración: límite y pesos editables solo por quien tiene ap.settings', async () => {
  const denied = await call('PUT', '/api/ap/risk-weights', tokens.contador, { weights: { PAT_UMBRAL: 90 } });
  assert.equal(denied.status, 403);
  const bad = await call('PUT', '/api/ap/risk-weights', tokens.gerente, { weights: { PAT_UMBRAL: 500 } });
  assert.equal(bad.status, 422);
  const ok = await call('PUT', '/api/ap/risk-weights', tokens.gerente, { weights: { PAT_UMBRAL: 20 } });
  assert.equal(ok.body.weights.find((w) => w.rule === 'PAT_UMBRAL').weight, 20);
  const lim = await call('PUT', '/api/ap/settings', tokens.gerente, { limite_aprobacion: 700000, tipo_cambio_usd: 515 });
  assert.equal(lim.body.settings.tipo_cambio_usd, 515);
});

test('el auditor revisa todo pero no aprueba ni modifica', async () => {
  assert.equal((await call('GET', '/api/ap/dashboard', tokens.auditor)).status, 200);
  const list = await call('GET', '/api/ap/invoices', tokens.auditor);
  const id = list.body.invoices[0].id;
  assert.equal((await call('POST', `/api/ap/invoices/${id}/approve`, tokens.auditor, { note: '' })).status, 403);
  assert.equal((await call('PATCH', `/api/ap/invoices/${id}`, tokens.auditor, { total: 1 })).status, 403);
  assert.equal((await call('GET', '/api/ap/invoices', tokens.recepcionista)).status, 403);
});

test('importación por partes: archivo grande en trozos de 3 MB, en cualquier orden', async () => {
  const header = 'proveedor,factura,fecha,monto,cedula\n';
  const line = 'Repuestos del Pacífico S.A.,FE-00000001,2026-11-10,125000,3-101-123456\n';
  const csv = Buffer.from(header + line.repeat(Math.ceil(7 * 1024 * 1024 / line.length)), 'utf8');
  const CH = 3 * 1024 * 1024; const total = Math.ceil(csv.length / CH);
  assert.equal(total, 3);
  const id = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
  const url = (p, t = total, u = id) => `/api/ap/import/chunk?upload=${u}&part=${p}&total=${t}&name=grande.csv`;
  const p2 = await raw(url(2), tokens.admin, csv.subarray(2 * CH), 'application/octet-stream');
  assert.deepEqual([p2.status, p2.body.done, p2.body.received], [200, false, 1]);
  const p0 = await raw(url(0), tokens.admin, csv.subarray(0, CH), 'application/octet-stream');
  assert.equal(p0.body.received, 2);
  // otro usuario no puede inyectar partes en una carga ajena
  const intruso = await raw(url(1), tokens.contador, csv.subarray(CH, 2 * CH), 'application/octet-stream');
  assert.equal(intruso.status, 409);
  const p1 = await raw(url(1), tokens.admin, csv.subarray(CH, 2 * CH), 'application/octet-stream');
  assert.equal(p1.status, 200);
  assert.equal(p1.body.done, true);
  assert.equal(p1.body.kind, 'csv');
  assert.ok(p1.body.token);
  assert.equal(p1.body.tables[0].rows, Math.ceil(7 * 1024 * 1024 / line.length));
  // validaciones
  assert.equal((await raw(url(0, 9), tokens.admin, Buffer.from('x'))).status, 413); // más de 20 MB en total
  assert.equal((await raw(url(0, 1, 'no-valido'), tokens.admin, Buffer.from('x'))).status, 422);
  assert.equal((await raw(url(0, 1, 'f'.repeat(32)), tokens.admin, Buffer.alloc(3 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await raw(url(0, 1, 'e'.repeat(32)), tokens.recepcionista, Buffer.from('x'))).status, 403);
});

test('facturas demo: cada plantilla obtiene el riesgo esperado al registrarla (dos rondas)', async () => {
  const first = await call('GET', '/api/ap/demo-templates', tokens.contador);
  assert.equal(first.status, 200);
  for (const lvl of ['bajo', 'medio', 'alto']) assert.equal(first.body.templates[lvl].length, 10, `10 plantillas de riesgo ${lvl}`);
  assert.equal((await call('GET', '/api/ap/demo-templates', tokens.auditor)).status, 403, 'el auditor no registra facturas');
  const misses = [];
  for (let round = 0; round < Number(process.env.DEMO_ROUNDS || 2); round++) {
    for (const lvl of ['bajo', 'medio', 'alto']) {
      for (let i = 0; i < 10; i++) {
        const t = (await call('GET', `/api/ap/demo-templates/${lvl}-${i + 1}`, tokens.contador)).body;
        const r = await call('POST', '/api/ap/invoices', tokens.contador, t.data);
        assert.equal(r.status, 200, JSON.stringify(r.body));
        const got = r.body.invoice.risk_level;
        if (got !== lvl || got !== t.prediction.level) misses.push(`${round}:${t.id} «${t.title}» esperado ${lvl}, previsto ${t.prediction.level}, obtenido ${got} (${r.body.invoice.risk_score}) ${t.prediction.findings.join(' | ')}`);
      }
    }
  }
  assert.deepEqual(misses, []);
});

test('catálogo: 15 reglas, 1 modelo de IA y 6 controles de proceso con parámetros vigentes', async () => {
  const r = await call('GET', '/api/ap/controls', tokens.auditor);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.counts, { reglas: 15, modelo: 1, proceso: 6, total: 22 });
  assert.equal(r.body.controls.filter((c) => c.type === 'Regla').length, 15);
  const ml = r.body.controls.find((c) => c.code === 'C-16');
  assert.equal(ml.type, 'Modelo');
  assert.match(ml.parameters, /0\.60/);
});

test('modelo de IA: Isolation Forest entrenado, con variables y distribución de puntajes', async () => {
  const r = await call('GET', '/api/ap/model', tokens.auditor);
  assert.equal(r.status, 200);
  const m = r.body.model;
  assert.equal(m.trained, true);
  assert.ok(m.trainingSize >= 30);
  assert.equal(m.features.length, 5);
  assert.equal(m.distribution.reduce((s, b) => s + b.count, 0), m.trainingSize);
  assert.equal((await call('POST', '/api/ap/model/retrain', tokens.auditor)).status, 403, 'el auditor no reentrena');
  assert.equal((await call('POST', '/api/ap/model/retrain', tokens.gerente)).status, 200);
});

test('modelo de IA: mismo dato, mismo puntaje (semilla fija) y detecta montos extremos', async () => {
  const { IsolationForest, rng } = await import('../src/ml/isolation-forest.js');
  const r = rng(1); const g = () => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
  const X = Array.from({ length: 300 }, () => [g(), g()]); // nube normal estándar
  const a = new IsolationForest({ seed: 7 }).fit(X); const b = new IsolationForest({ seed: 7 }).fit(X);
  assert.equal(a.score([4, 4]), b.score([4, 4]));
  assert.ok(a.score([4, 4]) > 0.6, 'un punto lejano es anómalo');
  assert.ok(a.score([0, 0]) < 0.5, 'un punto del centro es normal');
});

test('banco de pruebas: matriz con normales e irregulares, métricas y exportación a Excel', async () => {
  const r = await call('POST', '/api/ap/testbench/run', tokens.auditor);
  assert.equal(r.status, 200);
  const run = r.body.run;
  assert.equal(run.intact, true);
  assert.ok(run.summary.cases >= 40);
  assert.ok(run.summary.risk.normals >= 10, 'incluye escenarios normales');
  assert.equal(run.summary.controls_covered, 22, 'cubre los 22 controles');
  assert.ok(run.summary.risk.recall >= 0.9 && run.summary.risk.precision >= 0.85);
  assert.equal(run.summary.process.passed, run.summary.process.cases, 'todos los controles de proceso se cumplen');
  for (const id of ['K-01', 'K-10', 'P-02', 'P-16']) assert.ok(run.results.find((c) => c.id === id).pass, `${id} aprobado`);
  assert.ok(run.summary.ml.isolationForest.f1 > run.summary.ml.zRule.f1, 'el modelo supera a la regla z simple');
  const x = await fetch(`${base}/api/ap/testbench/${run.id}/xlsx`, { headers: { Authorization: `Bearer ${tokens.auditor}` } });
  assert.equal(x.status, 200);
  assert.equal(Buffer.from(await x.arrayBuffer()).subarray(0, 2).toString(), 'PK');
});

test('autoaprobación bloqueada queda registrada en la bitácora (no se pierde con el rollback)', async () => {
  const created = await call('POST', '/api/ap/invoices', tokens.contador, manual({ invoice_number: `SEG-${Date.now()}` }));
  const id = created.body.invoice.id;
  const blocked = await call('POST', `/api/ap/invoices/${id}/approve`, tokens.contador, { note: '' });
  assert.equal(blocked.status, 403);
  const db = new DatabaseSync(process.env.DB_PATH);
  const row = db.prepare("SELECT * FROM audit_log WHERE action='SEGREGACION_BLOQUEADA' AND entity_id=?").get(String(id));
  db.close();
  assert.ok(row, 'el intento quedó en la bitácora');
});

test('tiempos de revisión: solo se guardan decisiones propias y se comparan manual vs asistida', async () => {
  const created = await call('POST', '/api/ap/invoices', tokens.contador, manual({ invoice_number: `TM-${Date.now()}` }));
  const id = created.body.invoice.id;
  assert.equal((await call('POST', `/api/ap/invoices/${id}/review-time`, tokens.gerente, { mode: 'manual', ms: 45000, decision: 'aprobada' })).status, 409, 'sin haber decidido');
  const ok = await call('POST', `/api/ap/invoices/${id}/approve`, tokens.gerente, { note: 'Revisada contra la orden de compra' });
  assert.equal(ok.status, 200);
  assert.equal((await call('POST', `/api/ap/invoices/${id}/review-time`, tokens.gerente, { mode: 'manual', ms: 45000, decision: 'aprobada' })).status, 200);
  assert.equal((await call('POST', `/api/ap/invoices/${id}/review-time`, tokens.gerente, { mode: 'manual', ms: 10, decision: 'aprobada' })).status, 422);
  const s = await call('GET', '/api/ap/review-times', tokens.auditor);
  assert.equal(s.status, 200);
  assert.equal(s.body.manual.n, 1);
  assert.equal(s.body.manual.median_s, 45);
});

test('bitácora: escrituras simultáneas no bifurcan la cadena y una bifurcación vieja no se confunde con alteración', async () => {
  const { verifyRows } = await import('../src/audit.js');
  const db = new DatabaseSync(process.env.DB_PATH);
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 6').all().map((r) => ({ ...r })).reverse();
  db.close();
  assert.equal(verifyRows(rows).ok, true);
  // El índice único impide que dos registros nuevos apunten al mismo anterior.
  const db2 = new DatabaseSync(process.env.DB_PATH);
  const last = db2.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').get();
  assert.throws(() => db2.prepare(`INSERT INTO audit_log (ts,user_name,role,action,prev_hash,hash) VALUES ('x','x','x','x',?, 'h')`).run(last.prev_hash), /UNIQUE/);
  db2.close();
  // Contenido alterado sí se detecta.
  const tampered = rows.map((r, i) => (i === 3 ? { ...r, detail: 'cambiado' } : r));
  assert.equal(verifyRows(tampered).brokenAt, rows[3].id);
});
