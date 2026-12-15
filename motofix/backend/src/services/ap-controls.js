// Catálogo de controles del Auditor Inteligente para cuentas por pagar.
// Una sola fuente para la pantalla «Catálogo de controles», el banco de pruebas y el documento:
// cada control tiene código, tipo, condición, parámetros (con los valores vigentes) y la alerta o
// el efecto que produce.
//   · 15 reglas de puntuación (C-01 a C-15): suman su peso al puntaje de riesgo.
//   ·  1 modelo de IA (C-16): Isolation Forest; también suma su peso cuando marca la factura.
//   ·  6 controles de proceso (C-17 a C-22): bloquean o registran acciones; no puntúan.
import { RULES, SETTINGS_DEFAULTS } from './ap.js';
import { crc } from '../lib/time.js';

const pct = (n) => `${Math.round(n * 100)} %`;

/** Definición de los controles; `params(S)` devuelve los parámetros con los valores vigentes. */
const DEFS = [
  { code: 'C-01', rule: 'CALIDAD_DATOS', category: 'Calidad de datos', condition: 'Falta un dato mínimo: proveedor, número de factura, fecha o un total mayor que cero.', params: () => 'Campos obligatorios: proveedor, número, fecha, total > 0', alert: 'Hallazgo + la factura queda «Requiere revisión humana» y no se puede aprobar hasta corregirla.' },
  { code: 'C-02', rule: 'DUP_NUMERO', category: 'Duplicidad', condition: 'Ya existe una factura del mismo proveedor con el mismo número (normalizado) recibida por el mismo canal.', params: () => 'Coincidencia exacta de número normalizado y proveedor (cédula o nombre)', alert: 'Hallazgo de duplicado; la factura previa se cita en el detalle.' },
  { code: 'C-03', rule: 'DUP_DOBLE_CANAL', category: 'Duplicidad', condition: 'El mismo número del mismo proveedor llegó por dos canales distintos (correo, XML, PDF, manual, importación).', params: () => 'Mismo número y proveedor, canal distinto', alert: 'Hallazgo de duplicado por doble canal.' },
  { code: 'C-04', rule: 'DUP_MONTO_FECHA', category: 'Duplicidad', condition: 'Otra factura del mismo proveedor, con otro número, tiene el mismo monto y la misma fecha.', params: () => 'Diferencia de monto < ₡0,50 y misma fecha de emisión', alert: 'Hallazgo de posible duplicado con número cambiado.' },
  { code: 'C-05', rule: 'DUP_MONTO_CERCANO', category: 'Duplicidad', condition: 'Otra factura del mismo proveedor, con otro número, tiene el mismo monto y fecha cercana (y no aplica C-04).', params: () => 'Diferencia de monto < ₡0,50 y ±7 días', alert: 'Hallazgo de posible duplicado.' },
  { code: 'C-06', rule: 'PAT_UMBRAL', category: 'Patrones irregulares', condition: 'El monto queda justo por debajo del límite de aprobación (posible ajuste para evitar el segundo nivel).', params: (S) => `Entre ${crc(S.limite_aprobacion * 0.95)} y ${crc(S.limite_aprobacion)} (95 %–100 % del límite)`, alert: 'Hallazgo de monto cercano al límite.' },
  { code: 'C-07', rule: 'PAT_FRACCIONAMIENTO', category: 'Patrones irregulares', condition: 'Varias facturas del mismo proveedor, cada una bajo el límite, suman más que el límite en pocos días.', params: (S) => `Ventana de ±3 días; suma > ${crc(S.limite_aprobacion)}`, alert: 'Hallazgo de posible fraccionamiento.' },
  { code: 'C-08', rule: 'PAT_ATIPICO', category: 'Patrones irregulares', condition: 'El monto es muy superior al historial del proveedor (estadística robusta en escala logarítmica).', params: () => 'z robusto > 2,5 (mediana/MAD, Iglewicz y Hoaglin) y monto ≥ 2,5 × mediana; mínimo 3 facturas previas', alert: 'Hallazgo con el z obtenido.' },
  { code: 'C-09', rule: 'PAT_FECHA_FUTURA', category: 'Patrones irregulares', condition: 'La fecha de emisión es posterior a la fecha actual.', params: () => 'Fecha de emisión > hoy (hora de Costa Rica)', alert: 'Hallazgo de fecha futura.' },
  { code: 'C-10', rule: 'PAT_FIN_SEMANA', category: 'Patrones irregulares', condition: 'La factura fue emitida en domingo.', params: () => 'Día de la semana de la fecha de emisión = domingo', alert: 'Hallazgo de emisión en domingo.' },
  { code: 'C-11', rule: 'PROV_NO_REGISTRADO', category: 'Maestro de proveedores', condition: 'La cédula no existe en el maestro de proveedores (o no viene).', params: () => 'Búsqueda exacta de la cédula normalizada en el maestro', alert: 'Hallazgo de proveedor no registrado.' },
  { code: 'C-12', rule: 'PROV_NOMBRE', category: 'Maestro de proveedores', condition: 'La cédula existe, pero el nombre facturado no se parece al del maestro.', params: () => 'Similitud de Jaccard entre palabras < 0,5', alert: 'Hallazgo de nombre que no coincide.' },
  { code: 'C-13', rule: 'PROV_CEDULA', category: 'Maestro de proveedores', condition: 'El proveedor está en el maestro, pero la cédula falta o tiene una longitud inválida (registro heredado o mal digitado).', params: () => 'Longitud de la cédula fuera de 9 a 12 dígitos', alert: 'Hallazgo de cédula inválida.' },
  { code: 'C-14', rule: 'PROV_CUENTA_CAMBIO', category: 'Maestro de proveedores', condition: 'La cuenta bancaria de la factura es distinta de la registrada en el maestro.', params: () => 'Comparación exacta de la cuenta IBAN normalizada', alert: 'Hallazgo de cuenta bancaria distinta (riesgo de desvío de pagos).' },
  { code: 'C-15', rule: 'PROV_EMPLEADO', category: 'Conflicto de interés', condition: 'La cédula o el nombre del proveedor coincide con un empleado del taller.', params: () => 'Coincidencia exacta de cédula o de nombre normalizado con el registro de empleados', alert: 'Hallazgo de conflicto de interés.' },
  { code: 'C-16', rule: 'ML_ANOMALIA', type: 'Modelo', category: 'Inteligencia artificial', condition: 'El modelo Isolation Forest, entrenado con el historial, considera la factura anómala por la combinación de monto, historial del proveedor, frecuencia y cercanía al límite.', params: (S) => `Puntaje ≥ ${(S.umbral_modelo / 100).toFixed(2)}; 100 árboles; submuestra 256; semilla fija; mínimo 30 facturas de entrenamiento`, alert: 'Hallazgo con el puntaje y las tres variables que más pesaron.' },
  { code: 'C-17', type: 'Proceso', category: 'Segregación de funciones', name: 'Restricción de autoaprobación', condition: 'Quien registró la factura intenta aprobarla.', params: () => 'Usuario que aprueba = usuario que registró', alert: 'Bloqueo (HTTP 403) y registro «SEGREGACION_BLOQUEADA» en la bitácora.' },
  { code: 'C-18', type: 'Proceso', category: 'Segregación de funciones', name: 'Segundo nivel por otra persona', condition: 'Quien hizo la primera aprobación intenta hacer también la segunda.', params: () => 'Usuario del nivel 2 = usuario del nivel 1', alert: 'Bloqueo (HTTP 403) y registro «SEGREGACION_BLOQUEADA» en la bitácora.' },
  { code: 'C-19', type: 'Proceso', category: 'Autorización', name: 'Doble aprobación sobre el límite', condition: 'El monto supera el límite de aprobación.', params: (S) => `Total en colones > ${crc(S.limite_aprobacion)} → 2 aprobaciones (la segunda con permiso de segundo nivel)`, alert: 'La factura queda «Aprobada 1/2» hasta la segunda aprobación.' },
  { code: 'C-20', type: 'Proceso', category: 'Autorización', name: 'Justificación de riesgo alto', condition: 'Se intenta aprobar una factura de riesgo alto sin justificación suficiente.', params: () => 'Nota de aprobación con al menos 10 caracteres', alert: 'Bloqueo (HTTP 422); la justificación queda en la bitácora.' },
  { code: 'C-21', type: 'Proceso', category: 'Integridad de la bitácora', name: 'Bitácora encadenada por hash', condition: 'Se altera o elimina un registro de la bitácora.', params: () => 'SHA-256 encadenado (cada registro incluye el hash del anterior) + disparadores que rechazan UPDATE y DELETE', alert: 'La verificación informa el primer registro alterado.' },
  { code: 'C-22', type: 'Proceso', category: 'Registro de modificaciones', name: 'Registro de correcciones', condition: 'Alguien corrige a mano un dato de la factura.', params: () => 'Cada campo cambiado se guarda con valor anterior y nuevo; el riesgo se recalcula', alert: 'Entrada «Corrección manual» en la bitácora de limpieza y evento «CXP_REVISION» en la bitácora.' },
];

const severity = (w, S) => (w >= S.umbral_alto ? 'alta' : w >= S.umbral_medio ? 'media' : 'baja');

/** Catálogo con los parámetros y pesos vigentes. */
export function controlCatalog(S = SETTINGS_DEFAULTS, W = null) {
  const weight = (r) => (W ? W[r] : RULES[r]?.weight);
  return DEFS.map((d) => {
    const w = d.rule ? weight(d.rule) : null;
    return {
      code: d.code, rule: d.rule || null, type: d.type || 'Regla', category: d.category,
      name: d.name || RULES[d.rule].label, condition: d.condition, parameters: d.params(S), alert: d.alert,
      weight: w, severity: w != null ? severity(w, S) : null,
    };
  });
}

export const codeOfRule = Object.fromEntries(DEFS.filter((d) => d.rule).map((d) => [d.rule, d.code]));
export const CONTROL_COUNTS = { reglas: 15, modelo: 1, proceso: 6, total: DEFS.length };
