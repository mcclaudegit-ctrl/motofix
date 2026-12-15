import crypto from 'node:crypto';
import { get, all, run } from './db.js';

const GENESIS = '0'.repeat(64);

const fieldsOf = (r) => [r.prev_hash, r.ts, r.user_id ?? '', r.user_name, r.role, r.action, r.entity ?? '', r.entity_id ?? '', r.detail ?? '', r.ip ?? '', r.device ?? ''].join('|');
const hashOf = (r) => crypto.createHash('sha256').update(fieldsOf(r)).digest('hex');

/**
 * Registra un evento en la bitácora. Cada fila incluye el hash de la anterior (cadena),
 * y la BD rechaza UPDATE/DELETE mediante triggers: la bitácora es append-only y verificable.
 * Como node:sqlite es síncrono, leer el último hash e insertar es atómico dentro del event loop.
 */
export function logEvent(evt) {
  // En Vercel varias instancias pueden escribir a la vez: dos eventos simultáneos leerían el mismo
  // «último hash» y la cadena se bifurcaría. El índice único sobre prev_hash (ver db.js) rechaza al
  // segundo, que vuelve a leer el último hash y reintenta.
  for (let attempt = 0; ; attempt++) {
    try { return insertEvent(evt); } catch (e) {
      if (attempt < 6 && /UNIQUE|constraint/i.test(String(e?.message))) continue;
      throw e;
    }
  }
}

function insertEvent({ user = null, action, entity = null, entityId = null, detail = null, ip = null, device = null, ts = null, userName = null, role = null }) {
  const last = get('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
  const row = {
    prev_hash: last?.hash || GENESIS,
    ts: ts || new Date().toISOString(),
    user_id: user?.id ?? null,
    user_name: user?.name || userName || 'Anónimo',
    role: user?.role || role || '—',
    action, entity, entity_id: entityId == null ? null : String(entityId),
    detail: detail ? String(detail).slice(0, 500) : null, ip, device,
  };
  row.hash = hashOf(row);
  const r = run(
    `INSERT INTO audit_log (ts,user_id,user_name,role,action,entity,entity_id,detail,ip,device,prev_hash,hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    row.ts, row.user_id, row.user_name, row.role, row.action, row.entity, row.entity_id, row.detail, row.ip, row.device, row.prev_hash, row.hash,
  );
  return Number(r.lastInsertRowid);
}

/** Recalcula toda la cadena y reporta el primer registro alterado, si lo hay. */
export function verifyChain() {
  return verifyRows(all('SELECT * FROM audit_log ORDER BY id ASC'));
}

/**
 * Verifica una secuencia de registros (en orden). Si no empieza en el primero, toma su prev_hash como punto de partida.
 * - Contenido alterado (el hash recalculado no coincide) → ALTERADA.
 * - Registro eliminado (el siguiente apunta a un hash que ya no existe) → ALTERADA.
 * - Bifurcación por escritura simultánea (el registro apunta, con contenido intacto, a uno de los
 *   registros inmediatamente anteriores) → íntegra, pero se informa en `forks`. Ocurría antes de
 *   que la escritura se protegiera con un índice único.
 */
const FORK_WINDOW = 8;
export function verifyRows(rows, start = rows[0]?.id === 1 || !rows.length ? GENESIS : rows[0].prev_hash) {
  let prev = start;
  const recent = [start];
  const forks = [];
  for (const r of rows) {
    if (hashOf(r) !== r.hash) return { ok: false, count: rows.length, brokenAt: r.id, reason: 'contenido alterado', forks };
    if (r.prev_hash !== prev) {
      if (!recent.includes(r.prev_hash)) return { ok: false, count: rows.length, brokenAt: r.id, reason: 'falta el registro anterior (eliminado o reemplazado)', forks };
      forks.push(r.id);
    }
    prev = r.hash;
    recent.push(r.hash); if (recent.length > FORK_WINDOW) recent.shift();
  }
  return { ok: true, count: rows.length, lastHash: prev, forks };
}

export const ctxLog = (ctx, action, entity, entityId, detail) =>
  logEvent({ user: ctx.user, action, entity, entityId, detail, ip: ctx.ip, device: ctx.device });
