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
- ~~`services/pdfGenerator.js` no existe: `POST /api/presupuestos/generar-pdf` da 501.~~ Resuelto: se sacó la
  ruta; el PDF del presupuesto lo arma el CRM en el navegador.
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
7. ~~Uploads de multer en una carpeta compartida (`uploads/temp`) y sin limpieza en el 501.~~ Resuelto: se sacó la ruta.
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

Commits locales en `main` de los dos repos, **sin push** (hacer push dispara el
deploy; ver "Pasos manuales").

### Fase 0 — auditoría
Este archivo (back `ba255a1`, front `8134b0a`).

### Fase 1 — PymeAtenta (back `0fa32e7`, front `c160cca`)
- Textos, docs, paquete y MCP renombrados a PymeAtenta. Lo de la sección 5 quedó como estaba.
- Identidad visual clara: Geist, acento `#ff4f00`, logo nuevo.
- Branding por tenant (nombre, logo, color) y "con tecnología de PymeAtenta" en el login y en los emails.

### Fase 2 — multi-rubro (back `fa8add5`, front `4e22fcf`)
- Plantillas: concesionaria, inmobiliaria, consultorio, comercio/distribuidora y estudio/servicios.
  Cada una trae vocabulario, roles, etapas, campos, etiquetas caliente/tibio/frío, fuentes,
  plantillas de WhatsApp y los prompts del bot y del agente. El dueño edita todo desde *Configuración*.
- `leads.campos` (JSON) y `leads.etiqueta` (migración 006). Agente IA, scanner y webhooks usan las
  etapas y campos del rubro. `GET /webhooks/bot-config` le pasa la config al bot.
- Resuelto de la sección 3: estados, fuentes, campos, plantillas y prompts de concesionaria ya no
  están fijos en el código. El alta de lead no exige un gerente. Cotizar depende del módulo `presupuestos`.

### Fase 3 — operación (este commit)
- **Panel superadmin:** alta con rubro y plan; *Invitar al dueño por email* en el alta;
  *Invitar usuario* en cada tenant. *Suspender* (por ejemplo, por falta de pago) y reactivar
  ya existían. Consumo de IA por tenant y tope editable.
- **Roles y cuentas:** dueño/admin/gerente/supervisor/vendedor con permisos reales en
  `/api/users` (antes cualquier vendedor podía crear o editar usuarios). Las invitaciones y la
  recuperación de contraseña van por email (Resend). Hay límite de intentos de login. Un usuario
  desactivado no entra, no usa los links ni conecta el socket. Si la base falla, auth responde
  503 (antes dejaba pasar).
- **WhatsApp por tenant:** el estado es visible en el CRM. El bot global de respaldo queda
  limitado a los tenants viejos o a `WA_BOT_FALLBACK_TENANTS` (riesgo 4.1).
- **Consumo de OpenAI por tenant:** tokens y costo estimado por mes, con tope (`ia_tope_usd` o
  `IA_TOPE_USD_DEFAULT`). El bot reporta su consumo por webhook (riesgo 4.2).
- **URLs por variable de entorno:** `APP_URL` (front y links de los emails) y `CORS_ORIGINS`.
  `autoatento.vercel.app` sigue permitido. El front acepta `/t/<slug>` en un host compartido.
- **Datos demo por rubro:** `npm run demo:rubros -- --tenant <slug>`.
- **Script de Fiat:** `npm run migrar:fiat` hace la inspección (solo lectura), el registro
  (suspendido, sin migrar) y la migración con verificación de filas. Probado contra una copia del
  esquema de Fiat en `crm_test_*`. **Nunca se corrió contra la base real.**
- Se sacaron los `console.log` con datos de leads de `getAccessibleUserIds` (CRM.tsx).
- Tests: `npm test` 119/119 (aislamiento, multi-rubro, permisos por rol, invitaciones con y sin email, IA,
  WhatsApp, CORS, formulario web público, alta con invitación, datos demo y migración de Fiat). Front: `tsc` + `vite build` OK.

### Lo que quedó
- **"Dar de baja usuario" con redistribución automática de leads:** pedido, sin código. Hoy
  existe desactivar o borrar el usuario, pero sus leads no se reparten solos.
- **Deploy (hecho el 6/12/2026, ver `INFORME-DEPLOY.md` en la carpeta de arriba de los repos):**
  backend y front en producción; front nuevo en https://pymeatenta-app.vercel.app; `APP_URL` y
  `CORS_ORIGINS` cargadas. Producción no tenía ningún tenant, así que no hubo migraciones para aplicar.
- **`TENANT_DB_KEY` corregida el 6/12/2026** (64 hex; copia fuera de los repos para el gestor de
  contraseñas). Tenant `demo` creado en producción (concesionaria, 7 leads de ejemplo) y prueba de punta
  a punta 25/25 OK; el tenant de prueba `prueba-inmo-20261206` quedó **suspendido**.
- **Railway:** `railway.json` migrado a `.railway/railway.ts` (IaC, solo este servicio, sin variables).
- **Tenants en producción (6/12):** `demo` (concesionaria), `pymeatenta` (servicios, clientes propios de
  PymeAtenta), `demo-inmo` (inmobiliaria) y `demo-salud` (consultorio), los demos con datos de ejemplo;
  `prueba-inmo-20261206` suspendido. La landing manda sus leads a `POST /api/public/leads/pymeatenta`
  (MULTITENANT.md, 16 quater); `CORS_ORIGINS` incluye `https://pymeatenta.vercel.app`.
- Pendiente de la landing: pedir teléfono o email (hoy no los manda) y agregar el campo oculto `website`.
- **Test de suspensión intermitente:** falló una vez en una corrida y pasó en las siguientes.
  Probablemente es de timing (`SUSPENSION_WATCH_MS`). Vigilarlo.
- **Facturación:** el plan sigue siendo informativo y la suspensión por falta de pago es manual.
- Sin tocar de la sección 2: lint del front (258 errores heredados), PDF de presupuestos (501),
  "+ Agregar cuota", `initiateLeadOffer` sin uso, componentes muertos y calendario en memoria.
- Sin tocar de la sección 4: puntos 3 (`ultimaSync`), 6 (`notification` a todo el room),
  7 (uploads compartidos), 8 (`localStorage` sin namespace; `/superadmin` en cualquier dominio)
  y 9 (`wa_bot_url` en el endpoint público).
- Fiat: el Día D sigue pendiente, como se pidió (MULTITENANT.md 14.4).

### Pasos manuales
1. **Antes del deploy (producción):**
   - Backup de la base del tenant `demo` (y de cualquier otro tenant activo).
   - Aplicar las migraciones: `npm run migrate -- --tenant demo --dry-run` y después sin `--dry-run`.
     La 006 agrega `leads.campos` y `leads.etiqueta` + índice. La 007 crea `password_resets`.
     Las dos solo agregan.
   - La tabla `uso_ia` de la base de control la crea el backend solo al arrancar
     (`CREATE TABLE IF NOT EXISTS`).
2. **Variables nuevas en Railway (backend):**
   - `APP_URL=https://pymeatenta-app.vercel.app` (o la URL que asigne Vercel).
   - `RESEND_API_KEY` y `MAIL_FROM`, con el dominio verificado en Resend.
   - Opcionales: `IA_TOPE_USD_DEFAULT` (ej. 20) e `IA_PRECIOS`.
   - `CORS_ORIGINS`: dejarla vacía al principio (acepta todo, como hoy). Cargarla cuando estén
     todos los dominios. `autoatento.vercel.app` ya está permitido igual.
   - Si `WA_BOT_URL` está cargada en Railway: `WA_BOT_FALLBACK_TENANTS=demo` (o los tenants que la usen).
   - No hay que cambiar ninguna variable existente.
3. **Push y deploy:** `git push` de los dos repos (Railway y Vercel deployan desde `main`).
   Verificar que `autoatento.vercel.app` siga andando con el tenant demo.
4. **Vercel, front nuevo:** proyecto nuevo `pymeatenta-app`, importando el repo
   `autoatento-frontend`, con `VITE_API_URL` igual al del proyecto actual. Si el nombre está
   tomado, usar el que asigne Vercel y actualizar `APP_URL`. No tocar `pymeatenta.vercel.app` (landing).
5. **Renombres (cuando quieras, a mano):**
   - Repos de GitHub `autoatento-backend` y `autoatento-frontend` → `pymeatenta-*`. GitHub
     redirige, pero hay que actualizar el remoto local (`git remote set-url`) y reconectar
     Railway y Vercel si lo piden.
   - Proyecto de Vercel `autoatento` y servicio de Railway `autoatento-backend`.
   - Si cambia la URL del backend, actualizar `VITE_API_URL` en Vercel y las URLs de los
     webhooks (bot, Sheets, Zapier).
   - `autoatento_control`, los schemas `crm_<slug>` y las claves `aa_*` se quedan como están
     (sección 5).
