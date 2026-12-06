# PENDIENTES — auditoría de PymeAtenta (ex AutoAtento)

Auditoría de los dos repos (`autoatento-backend` y `autoatento-frontend`) antes de
convertir el CRM en PymeAtenta multi-rubro. Fecha: 2026-12-06.
Las referencias `archivo:línea` son del estado auditado (commits `c4749dd` back / `6ed16cf` front).

> Las secciones 1 a 5 son la foto **antes** de los cambios. La sección 6 dice qué se
> resolvió en cada fase y qué quedó.

---

## 1. Qué funciona

**Backend**
- Multi-tenant de punta a punta: una base por tenant, base de control `autoatento_control`,
  contexto por request (AsyncLocalStorage), pools por tenant, tareas en segundo plano por tenant,
  sockets por room de tenant. `db.js` tira error si no hay tenant (nunca usa un pool por defecto).
- Resolución de tenant por header `X-Tenant`, `/api/t/<slug>/...`, dominio propio y subdominio
  automático `<slug>.<BASE_DOMAIN>`.
- Migraciones por tenant (000–005) idempotentes con checksum y lock.
- Panel superadmin: alta de tenants (base nueva o existente), edición, suspensión/baja con corte
  de sockets, secretos cifrados (AES-256-GCM), impersonación auditada, uso mensual, auditoría.
- CRM: leads, distribución ponderada, aceptación de leads en tiempo real, notas, recordatorios,
  tareas asignadas, metas, cotizaciones/presupuestos, chat de WhatsApp vía bot externo, agente IA
  (OpenAI o Anthropic) con bandeja de aprobación y servidor MCP.
- Tests: `npm test` 61/61 (aislamiento entre tenants), `smoke` 54/54, `smoke:fase2` 50/50.

**Frontend**
- Un solo frontend para todos los tenants; branding por tenant (nombre, logo, favicon, color) desde
  `GET /api/public/tenant`. Panel `/superadmin` (alta, detalle, auditoría, impersonación).
- `tsc -b` y `vite build` OK.

## 2. Qué quedó a medio hacer (o roto)

**Build / lint / tests**
- `npm run lint` (front): 258 errores y 13 warnings, todos heredados del CRM de Fiat
  (231 `no-explicit-any`, 13 `exhaustive-deps`, 10 `no-unused-vars`, 7 `no-case-declarations`,
  6 `only-export-components`, 4 `no-empty`). El build no corre lint. **No es bloqueante**, pero
  arreglarlo implica tipar `CRM.tsx` (10.6k líneas).
- Backend sin linter. `package.json` tiene `"setup": "node setup-db.js"` y el archivo no existe.

**Seguridad dentro de un tenant (graves)**
- `routes/users.js`: cualquier usuario logueado (incluso un vendedor) puede listar, crear, editar
  (rol y contraseña incluidos) y borrar usuarios. Password por defecto `'123456'`.
- `routes/leads.js`: `PUT /:id`, `DELETE /:id` y `/:id/history` sin chequeo de dueño; un vendedor
  puede leer por id cualquier lead no pendiente.
- `routes/activity.js:13-40`: copia propia de `authenticateToken` que confía en el rol del JWT
  sin mirar la base (no detecta usuarios desactivados).
- `middleware/auth.js:54-57`: si falla la consulta a la base, confía en el JWT (fail-open).
- `routes/metas.js`: POST/PUT/DELETE sin chequeo de rol. `POST /api/alertas` crea alertas para
  cualquier usuario. Notas, recordatorios y cotizaciones por lead sin chequeo de dueño.
- Login sin límite de intentos (el del superadmin sí tiene).
- CORS `origin: true` + `credentials: true` + cookie `sameSite: none`: cualquier sitio puede
  llamar a la API con la cookie del usuario.

**Funcionalidad**
- No hay invitación de usuarios, recuperación de contraseña ni envío de emails.
- El plan del tenant (`esencial/pro/arm`) es solo informativo.
- No hay medición de consumo de IA por tenant (solo `agent_runs.input/output_tokens` dentro de
  cada base) ni tope de gasto: todo tenant sin key propia gasta la key global de la plataforma.
- No hay estado de WhatsApp visible para el tenant (solo el superadmin lo ve en "uso").
- `services/pdfGenerator.js` no existe: `POST /api/presupuestos/generar-pdf` da 501.
- `initiateLeadOffer` (socket-server) nunca se llama. Tres mecanismos de asignación distintos
  (porcentaje en `leads.js`, round-robin de `utils/assign`, round-robin de webhooks).
- Front:
  - "Generar este PDF" siempre falla (`CRM.tsx:896` le pasa un objeto a una función que espera un id).
  - "+ Agregar cuota" no hace nada (`CRM.tsx:8984`).
  - Crear un lead falla con un alert si no existe ningún `gerente` (`CRM.tsx:2260-2267`): bloquea a
    cualquier PyME con equipo chico.
  - Fuente `creado_por` (default del alta manual) no está en el mapa de fuentes.
  - Secciones "presupuestos" y "whatsapp" sin entrada en el menú; modal de envío de plantilla
    nunca se abre.
  - Calendario solo en memoria; al recargar se pierde la sesión de la pantalla (el token queda).
  - Servicios y componentes muertos: `services/{activity,alertas,auth,cotizaciones,notas,recordatorios}.ts`,
    `api/client.ts`, `ActivityReportPanel`, `LeadAcceptanceModal`, `LeadDistribution`,
    `RealtimeNotifications`.
  - `getAccessibleUserIds` imprime en consola nombres y teléfonos de leads en cada render
    (`CRM.tsx:717-730`).
- Pendiente de una sesión anterior: **"Dar de baja usuario" con redistribución automática de leads**
  (pedido completo, quedó en relevamiento, sin código).

## 3. Exclusivo de concesionarias y hardcodeado

**Backend**
- Prompt del agente: `agent/runner.js:45` "Sos el agente operativo del CRM de X, una concesionaria
  de Y", "tono natural de la concesionaria", `list_planes` (grilla de modelos/cuotas),
  `create_recordatorio` "hora local de la concesionaria".
- Estados fijos en `agent/tools.js:27-31`, `agent/scanner.js:103,146`, `routes/metas.js:69`,
  `routes/distribution.js:118` (`'vendido'`), `routes/leads.js:46`.
- Campos de auto en el esquema y las rutas: `modelo` (obligatorio en `POST /api/leads`),
  `marca`, `formaPago` (default "Contado"), `infoUsado`, `entrega`; webhooks con
  `modelo/formaPago = 'Consultar'` y `fuente = 'community'`; fuentes `Emanuel` / `fast_lead`
  (`routes/webhooks.js:261-264`).
- Presupuestos/cotizaciones de vehículos (`vehiculo`, `valor_usado`, `planes`, `anticipo`).
- Horario de aceptación 9:30–19:30 lun–vie fijo (`socket-server.js:42-63`); formato de teléfono
  `549…` (`routes/whatsapp.js:29-41`).
- Seeds y fixtures de tests: "Concesionaria Demo Norte/Sur", marcas fiat/peugeot/citroen.

**Frontend**
- Etapas del embudo fijas (`CRM.tsx:107-121`: nuevo, contactado, interesado, negociacion, vendido,
  perdido, numero_invalido, no_contesta_1/2/3, rellamado, rechazado_supervisor) y comparadas
  literalmente en ~20 lugares; tareas automáticas por etapa (`CRM.tsx:1465-1593`).
- Columna "Vehículo", campo "Modelo" obligatorio, "Forma de pago" Contado/Financiado,
  "Info usado", "Entrega".
- Cotizador y modal de plan de ahorro ("TU PRÓXIMO 0KM", "Valor Móvil", "Adjudicación").
- Plantillas de WhatsApp con autos ("unidades disponibles 🚗", "¡Disfrutá tu 0km!", "Test Drive").
- `components/WhatsAppAdminFiat.tsx` con `MODELOS_FIAT` y videos por modelo.
- Fuentes `community`, `Emanuel`, `fast_lead`.
- Roles con jerarquía de concesionaria (dueño → director → gerente → supervisor → vendedor) y
  textos de permisos fijos.
- `es-AR` y `$` fijos (~28 veces), prefijo `549` fijo en `MisTareas.tsx`.
- Panel: placeholders "Auto del Sol Fiat", "fiat-autodelsol", "fiat, jeep"; todo tenant nuevo
  con Argentina / 54 / ARS.

## 4. Riesgos de que un tenant vea datos de otro

Lo estructural está bien resuelto (ver sección 1). Riesgos concretos:

1. **Fallback global del bot de WhatsApp** (`tenancy/settings.js:36-41`): si `WA_BOT_URL` /
   `WA_BOT_KEY` están en el entorno, todo tenant sin bot propio manda por el bot compartido, y los
   `userId` se repiten entre tenants → conversaciones mezcladas. **Riesgo real.**
2. **Key global de IA** (`agent/llm.js:34`): no filtra datos, pero el gasto de todos los tenants
   cae en la misma key sin medición.
3. `ultimaSync` de la distribución (`services/distribucion.service.js:357-390`) indexado solo por
   id de equipo: el sync de un tenant puede posponer 60 s el de otro (no filtra datos, pero cruza
   estado entre tenants).
4. `authenticateToken` no valida `tid` por sí mismo: hoy lo cubre `resolveTenant`, pero una ruta
   montada fuera de `/api` aceptaría tokens de otro tenant.
5. Socket handshake no verifica en la base que el usuario exista y esté activo.
6. Eventos `notification` se emiten a todo el room del tenant y el front filtra por
   `targetUserId` (fuga dentro del tenant, no entre tenants).
7. Uploads de multer en una carpeta compartida (`uploads/temp`) y sin limpieza en el 501.
8. Front: `token` en `localStorage` sin namespace de tenant (en un mismo origen con varios tenants
   la sesión se pisa; el backend rechaza el token ajeno). `/superadmin` se sirve en cualquier
   dominio de cliente. El chat de WhatsApp llama al bot sin JWT ni tenant.
9. `GET /api/public/tenant` expone `wa_bot_url` sin login.

## 5. Nombres con la marca vieja que NO se tocan (o solo con migración)

- Base de control `autoatento_control` (default de `CONTROL_DB_NAME`) y schemas `crm_<slug>`.
- Lock de migraciones `aa_migrate:<db>`.
- Variables de entorno existentes en Railway/Vercel (ninguna tiene prefijo AUTOATENTO, pero
  `BASE_DOMAIN=autoatento.com.ar` y `VITE_API_URL` apuntan a hosts actuales).
- URLs de producción: `autoatento-backend-production.up.railway.app`, `autoatento.vercel.app`.
- Slugs de tenants (`demo`, `fiat-autodelsol`) y la cookie `session_<slug>`.
- Comentarios dentro de `migrations/000–005`: están cubiertos por checksum; editarlos hace que
  todos los tenants reporten esas migraciones como "modificadas".
- Claves de `localStorage`/`sessionStorage` `aa_*` (cambiarlas cierra todas las sesiones).

## 6. Qué se hizo y qué quedó

_(se completa al cerrar cada fase)_
