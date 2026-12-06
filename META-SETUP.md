# Conectar Meta: de qué publicidad viene cada lead

Hay tres caminos. El primero funciona hoy, sin pedirle nada a Meta.

| Camino | Qué trae | Qué hace falta |
|---|---|---|
| **1. Anuncios que abren WhatsApp** (Click-to-WhatsApp) | Anuncio (id), título, texto, imagen o video, link de la publicación | Que el bot mande los datos del anuncio al CRM (ver abajo). Sin aprobación de Meta. |
| **2. Formularios de Meta por Zapier o Make** | Campos del formulario, campaña, conjunto, anuncio y `ad_id` | Un Zap/escenario por cliente. Sin aprobación de Meta. |
| **3. Formularios de Meta directo (webhook `leadgen`)** | Todo lo anterior y además la imagen, el título y el texto del anuncio | Una app de Meta propia de PymeAtenta, aprobada para usar con páginas de clientes. |

En la ficha del lead, la sección **"De dónde vino"** muestra lo que haya llegado. Si no llegó nada, dice "Sin datos de anuncio".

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

> **Pendiente del bot:** el bot de WhatsApp es un servicio aparte que no está en este workspace. Hay que agregarle el envío de `externalAdReply` (ver el código de arriba). Mientras no se haga, los leads de anuncios a WhatsApp entran igual, pero sin el anuncio.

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
