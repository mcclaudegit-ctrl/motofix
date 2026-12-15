# MotoFix · Estado y pendientes

## Hecho
- En línea en Vercel (https://motofix-vercel.vercel.app) con base en Turso. Cada commit en `main` se publica solo.
- Aviso de actualización: quien tenga la app abierta ve «Hay una nueva versión de MotoFix» y la página se recarga a los 20 s (o al pulsar «Actualizar ahora»; se puede posponer 5 minutos).
- Vista en teléfono revisada en todas las pantallas (375 px): barra superior en una fila, notificaciones a todo el ancho y formularios apilados.
- Reportes Excel en formato .xlsx real (sin advertencia de formato).
- Tarea programada diaria activa sin necesidad de CRON_SECRET.
- Lectura de PDF con Gemini usando el alias `gemini-flash-latest` y mensajes de error claros.
- 47 pruebas (`cd backend && npm test`).
- **Auditoría continua (14-12-2026), según el feedback final:**
  - Modelo de IA real: Isolation Forest propio (`backend/src/ml/isolation-forest.js`, `services/ap-ml.js`), 5 variables, 100 árboles, semilla fija, umbral configurable (`umbral_modelo`, 60 %). Genera el hallazgo `ML_ANOMALIA` (peso 20) con las variables que más pesaron. Pantalla «Modelo de IA».
  - Catálogo de controles (`services/ap-controls.js`): 15 reglas + 1 modelo + 6 controles de proceso = 22, con parámetros vigentes. Pantalla «Catálogo de controles».
  - Banco de pruebas (`services/ap-testbench.js`): 46 casos (13 normales, 21 irregulares, 12 de proceso) con datos simulados, esperado/obtenido, procedimiento y evidencia; métricas (precisión, sensibilidad, falsos positivos, exactitud del nivel); evaluación del modelo con 321 facturas etiquetadas frente a una regla z simple; exportación a Excel; cada ejecución guarda un SHA-256 y queda en la bitácora.
  - Tiempos de revisión: modo «Manual» (sin ayudas) o «Asistida» en el detalle de cada factura, con cronómetro; comparación en el banco de pruebas.
  - Corrección: los intentos de autoaprobación ahora sí quedan en la bitácora (antes se perdían con el rollback de la transacción).
  - Menú: inventario, cotizaciones, órdenes, clientes, compras y contabilidad agrupados como «Módulos de apoyo (taller)».

## Pendiente
1. **Gemini con clave real:** configurar `AI_PROVIDER=gemini` y `AI_API_KEY` en Vercel y probar con un PDF real. Sin clave, la lectura funciona en modo simulado.
2. **Importación:** solo SQLite y CSV (hasta 20 MB; los grandes se suben por partes). PostgreSQL y MySQL requieren exportación previa.

## Cómo correr en local
- Backend: `cd backend && npm start` (Node 22.13+), abre http://localhost:4000.
- Pruebas: `cd backend && npm test`.
- Frontend: `cd frontend && npm install && node build.mjs` (Vercel lo compila solo al publicar).
