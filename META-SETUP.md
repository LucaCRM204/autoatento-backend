# Conectar Meta: de qué publicidad viene cada lead

Hay tres caminos. El primero funciona hoy, sin pedirle nada a Meta.

| Camino | Qué trae | Qué hace falta |
|---|---|---|
| **1. Anuncios que abren WhatsApp** (Click-to-WhatsApp) | Anuncio (id), título, texto, imagen o video, link de la publicación | Que el bot mande los datos del anuncio al CRM (ver abajo). Sin aprobación de Meta. |
| **2. Formularios de Meta por Zapier o Make** | Campos del formulario, campaña, conjunto, anuncio y `ad_id` | Un Zap/escenario por cliente. Sin aprobación de Meta. |
| **3. Formularios de Meta directo (webhook `leadgen`)** | Todo lo anterior y además la imagen, el título y el texto del anuncio | Una app de Meta propia de PymeAtenta, aprobada para usar con páginas de clientes. |

En la ficha del lead, la sección **"De dónde vino"** muestra lo que haya llegado. Si no llegó nada, dice "Sin datos de anuncio".

## Estado al 6/12/2026

| Qué | Estado |
|---|---|
| App de Meta **"PymeAtenta"** (ID `1490450133274605`) | Creada |
| Configuración básica | Completa: política de privacidad, condiciones del servicio y eliminación de datos en `pymeatenta.vercel.app` |
| Webhook del objeto **Page** | Verificado contra `/api/meta/leadgen`, con el campo **`leadgen`** suscripto |
| `META_VERIFY_TOKEN` en Railway | Cargada. `GET /api/meta/leadgen` con un token incorrecto responde 403 "Token de verificación incorrecto" |
| `META_APP_SECRET` en Railway | **Falta cargarla** (ver 3.2). Mientras falte, los avisos `POST /api/meta/leadgen` responden 503 y no se procesan |
| Permisos agregados a la app | `leads_retrieval`, `ads_read`, `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata` (acceso estándar; falta el avanzado, ver 3.3) |
| Portfolio comercial (Business Manager) | **Falta.** El perfil de Facebook que creó la app tiene una restricción para anuncios y no puede crearlo |
| Verificación del negocio y revisión de la app | **Falta** (depende del portfolio) |

**Lo que falta, en orden:**

1. **Otra persona** (con su propio perfil de Facebook, sin restricciones) crea el portfolio comercial **"PymeAtenta"** en <https://business.facebook.com>.
2. Esa persona queda como **administradora de la app**: en developers.facebook.com → app PymeAtenta → **Roles de la app → Roles → Agregar personas → Administrador**. La invitación la manda un administrador actual de la app y la otra persona la acepta.
3. Con ese rol, **vincula la app al portfolio**: Configuración de la app → Básica → **Portfolio comercial** (o desde el portfolio: Configuración del negocio → Cuentas → Apps → Agregar → "Conectar un identificador de app" con `1490450133274605`).
4. **Verificación del negocio** desde el portfolio (Centro de seguridad → Verificar negocio). Ver 3.3.
5. **Revisión de la app** con acceso avanzado para los cinco permisos. Ver 3.3.

**Mientras tanto**, los formularios de Meta entran por **Zapier o Make** (sección 2), sin aprobación de Meta. Los anuncios que abren WhatsApp ya traen el anuncio si el bot usa el conector (sección 1).

---

## 1. Anuncios que abren WhatsApp (hoy)

Cuando alguien toca un anuncio y escribe por WhatsApp, el **primer mensaje** trae los datos del anuncio:

- **Bot con Baileys** (el que se usa hoy): en `message.extendedTextMessage.contextInfo.externalAdReply` (o el `contextInfo` del tipo de mensaje que sea). Trae `title`, `body`, `mediaType` (1 imagen, 2 video), `thumbnailUrl`, `thumbnail` (bytes), `sourceUrl`, `sourceId`, `sourceType` y `ctwaClid`.
- **API oficial (Cloud API)**: en `messages[0].referral`. Trae `source_url`, `source_id`, `source_type`, `headline`, `body`, `media_type`, `image_url` o `video_url`, `thumbnail_url` y `ctwa_clid`.

El CRM acepta los dos formatos tal cual vienen, de dos maneras:

**a) Al crear el lead** (`POST /api/t/<slug>/webhooks/whatsapp-bot`), se agrega `externalAdReply` o `referral` al body:

```js
// En el bot (Baileys), al recibir el primer mensaje del cliente:
const ctx = msg.message?.extendedTextMessage?.contextInfo
  || msg.message?.imageMessage?.contextInfo
  || msg.message?.conversation?.contextInfo;
const externalAdReply = ctx?.externalAdReply || null;
// ...y cuando el bot carga el lead:
await axios.post(`${CRM}/api/t/${SLUG}/webhooks/whatsapp-bot`,
  { nombre, telefono, modelo, externalAdReply },
  { headers: { 'x-api-key': KEY } });
```

**b) Apenas llega el primer mensaje**, aunque el lead todavía no exista (`POST /api/t/<slug>/webhooks/whatsapp-anuncio`, misma `x-api-key`):

```json
{ "telefono": "5491155550000", "externalAdReply": { "...": "lo que vino en contextInfo" } }
```

Si el lead ya existe, se le guarda el anuncio. Si todavía no existe, queda pendiente por teléfono y se aplica cuando el bot lo crea (también por `derivar`). Solo vale el **primer** anuncio: si después escribe desde otro, el origen no cambia.

**Imágenes.** Las URLs de Meta vencen. El CRM descarga la imagen del anuncio (o la miniatura, si es video) en el momento y guarda una copia propia. Si no hay URL, usa la miniatura en bytes que manda Baileys.

### Conector del bot (`pymeatenta-bot-conector`)

Todo lo de esta sección, más el cupo de IA, ya está resuelto en un módulo aparte, sin dependencias y probado:
`C:\Users\lucac\Downloads\autoatento\pymeatenta-bot-conector` (ver su README). El bot solo tiene que pasarle cada
mensaje de Baileys (`atencion.procesar(msg)`) y, cuando tiene los datos, `atencion.cargarLead({...})`. El conector:

- lee `contextInfo.externalAdReply` de cualquier tipo de mensaje (texto, foto, video, temporales, "ver una vez"),
  convierte la miniatura (bytes) a base64 y lo manda a `whatsapp-anuncio` en el **primer** mensaje del cliente;
- lo adjunta al body de `whatsapp-bot` cuando el bot carga el lead;
- antes de cada respuesta con IA consulta `GET /webhooks/uso-ia`. Con cupo responde y reporta el consumo
  (`POST /webhooks/uso-ia`). **Sin cupo** no responde con IA: le manda al cliente el `mensaje_derivacion` y llama a
  `POST /webhooks/derivar`. Desde ahí esa charla la atiende una persona;
- si el CRM **no responde** (caído, lento más de 8 s o key mala) el bot no se cae: no responde con IA y deriva. La
  derivación queda en cola y se reintenta con `crm.reintentarPendientes()`.

Pruebas: 12 contra un CRM falso (`npm test`) y una de punta a punta contra el CRM real en local
(`test/punta-a-punta.js`), que termina en la ficha con "De dónde vino" y la imagen, en escritorio y a 390 px.

> **Pendiente:** ningún tenant de producción tiene todavía un bot conectado (`wa_bot_url` vacío) ni una key
> `whatsapp-bot` en `lead_api_keys`. Para conectar uno: cargá la key en **Panel → tenant → Secretos**, y en el bot
> `CRM_URL=https://autoatento-backend-production.up.railway.app/api/t/<slug>` y `CRM_KEY=<esa key>`.

---

## 2. Formularios de Meta por Zapier o Make (hoy)

En el Zap: disparador **Facebook Lead Ads → New Lead**; acción **Webhooks → POST** a `https://<backend>/api/t/<slug>/webhooks/zapier-formularios`, con el header `x-api-key` (la key del tenant).

En el body, además de `full_name`, `phone_number` y `email`, mapear:

| Campo del body | De Zapier |
|---|---|
| `campaign_name` (o `campania`) | Campaign Name |
| `adset_name` (o `conjunto`) | Adset Name |
| `ad_name` (o `anuncio`) | Ad Name |
| `ad_id` | Ad ID |
| `form_id` / `form_name` | Form ID / Form Name |
| `fuente` | `facebook` o `instagram` |

Con cualquiera de esos campos, el lead queda como "Formulario de Meta" con campaña, conjunto y anuncio, y cuenta en el reporte **Publicidad** del tablero. El formulario web público (`POST /api/public/leads/<slug>`) también acepta estos campos y además `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, `fbclid`, `gclid` y `landing_url` (de ahí se sacan los UTM si no vienen sueltos).

---

## 3. Formularios de Meta directo (webhook `leadgen`)

Ya está programado y probado con una Graph API simulada. Queda apagado hasta que se conecte cada cliente. **Esto lo tenés que hacer vos:**

### 3.1 Crear la app de Meta (una sola, para todos los clientes)

1. Entrá a <https://developers.facebook.com/apps> con la cuenta de Facebook de PymeAtenta y tocá **Crear app**.
2. Caso de uso: **Otro** → tipo **Empresa** (Business). Asociala al **Business Manager de PymeAtenta** (si no tenés uno, creálo en business.facebook.com).
3. En **Configuración de la app → Básica**:
   - Copiá el **Identificador de la app** y la **Clave secreta de la app** (App secret).
   - Completá **URL de la política de privacidad** (por ejemplo `https://pymeatenta.vercel.app/privacidad`; tiene que existir), **Condiciones del servicio**, **ícono** y **categoría** (Negocios y páginas).
4. Agregá el producto **Webhooks**:
   - Objeto: **Page** → **Suscribirse a este objeto**.
   - **URL de devolución de llamada:** `https://autoatento-backend-production.up.railway.app/api/meta/leadgen`
   - **Token de verificación:** un texto largo que inventes (el mismo que vas a poner en `META_VERIFY_TOKEN`).
   - Suscribí el campo **`leadgen`**.
5. Agregá el producto **Inicio de sesión con Facebook para empresas** (lo pide la revisión para los permisos de páginas).

### 3.2 Variables en Railway (servicio del backend)

Son **nuevas**: no cambian ninguna variable que ya exista.

| Variable | Valor |
|---|---|
| `META_APP_SECRET` | La clave secreta de la app (paso 3.1.3) |
| `META_VERIFY_TOKEN` | El token de verificación que inventaste (paso 3.1.4) |

Cargalas **antes** del paso 3.1.4: Meta llama a la URL para verificarla y, sin las variables, el backend responde 503.

`META_VERIFY_TOKEN` ya está cargada. Para la secreta, desde la carpeta del backend (con `railway link` al proyecto),
en tu terminal, para que no quede en ningún archivo:

```bash
railway variables --service autoatento-backend --set "META_APP_SECRET=<la clave secreta de la app>"
```

Railway redespliega solo. Para comprobar sin mostrarla: `railway variables --json` y fijate que exista la clave
`META_APP_SECRET` (32 caracteres). Un `POST /api/meta/leadgen` sin firma tiene que responder **401** (antes, 503).

### 3.3 Permisos y revisión de la app

Para usarla con páginas **de clientes** (que no son tuyas) la app tiene que pasar la **Revisión de la app** con **Acceso avanzado** a:

| Permiso | Para qué |
|---|---|
| `leads_retrieval` | Leer los datos del formulario completado |
| `pages_show_list` | Listar las páginas que el cliente te deja administrar |
| `pages_manage_metadata` | Suscribir la página del cliente al webhook `leadgen` |
| `pages_read_engagement` | Leer los datos de la página (nombre, publicaciones) |
| `ads_read` | Leer campaña, conjunto, anuncio y la creatividad (imagen, título, texto) |

Pasos:

1. **Verificación del negocio**: Business Manager → Centro de seguridad → **Verificar negocio**. Pide CUIT, constancia y un dominio o teléfono verificable. Tarda de 1 a 5 días hábiles.
2. En la app: **Revisión de la app → Permisos y funciones** → pedí **Acceso avanzado** para cada permiso de la tabla.
3. Para cada permiso, Meta pide:
   - una **descripción** de para qué lo usás (podés usar la columna "Para qué" de arriba);
   - un **video de pantalla** que muestre el flujo: conectar la página en el panel (**Panel → Tenant → Meta**), completar un formulario de prueba con la [Herramienta de prueba de anuncios para clientes potenciales](https://developers.facebook.com/tools/lead-ads-testing) y el lead apareciendo en el CRM con "De dónde vino".
4. Mientras la revisión no esté aprobada, la app funciona **solo con páginas donde vos (o un usuario con rol en la app) sos administrador**. Sirve para grabar el video y probar con la página de PymeAtenta.

### 3.4 Conectar un cliente

1. El cliente te da acceso a su página: en **Business Manager del cliente → Configuración → Socios**, agrega a PymeAtenta como socio con acceso a la **página** y a la **cuenta publicitaria**.
2. Sacá un **token de la página que no venza**:
   - En tu Business Manager → **Usuarios del sistema** → creá uno (rol administrador), asignale la página y la cuenta publicitaria del cliente y la app.
   - **Generar token** con los cinco permisos de arriba. Ese token es de usuario del sistema (no vence). Con él, `GET /{page_id}?fields=access_token` devuelve el token de la página.
3. En el panel de PymeAtenta: **Tenants → el cliente → pestaña Meta**:
   - **Page ID**: el número de la página (Configuración de la página → Información, o en la URL).
   - **Token de la página**: el del paso 2. Se guarda cifrado con la misma clave de los tenants (`TENANT_DB_KEY`) y nunca vuelve a mostrarse.
   - **Probar conexión**: tiene que decir el nombre de la página.
   - **Guardar y activar**: suscribe la página al webhook y prende la bandera del tenant.
4. Probá con la [Herramienta de prueba de anuncios para clientes potenciales](https://developers.facebook.com/tools/lead-ads-testing): elegí la página y el formulario y tocá **Crear lead**. A los segundos aparece en el CRM del cliente.

### Cómo funciona por dentro

- Meta manda `{ leadgen_id, page_id, form_id, ad_id }` a `POST /api/meta/leadgen`. El backend verifica la firma `X-Hub-Signature-256` con `META_APP_SECRET`: sin firma o con firma inválida responde 401.
- Busca el tenant que tiene esa página conectada y activa. Si no hay ninguno, el aviso se ignora sin romper nada.
- Pide a la Graph API los campos del formulario más `ad_id`, `ad_name`, `adset_name`, `campaign_name` y `form_id`, y la creatividad del anuncio (miniatura, título y texto).
- Crea el lead con el reparto de siempre y avisa al vendedor. Guarda la imagen del anuncio.
- Si Meta reintenta el mismo `leadgen_id`, no se crea un segundo lead.
- Si el token no tiene `ads_read`, el lead entra igual pero sin la creatividad.

**Apagar a un cliente:** pestaña Meta → **Apagar formularios**. Los avisos de esa página se ignoran desde ese momento.
