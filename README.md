# PymeAtenta — backend

CRM multi-tenant para PyMEs de cualquier rubro (concesionarias, inmobiliarias,
consultorios, comercios, estudios) con bot de WhatsApp con IA y Agente IA.
Un solo backend y un solo frontend para todos los clientes, con una base de
datos por cliente. La arquitectura completa está en [MULTITENANT.md](MULTITENANT.md).

Repos: `autoatento-backend` (este) y `autoatento-frontend` (todavía con el nombre viejo: renombrarlos en GitHub es un paso manual, ver PENDIENTES.md).

> En **Windows PowerShell 5** usá `npm.cmd` en vez de `npm`: con `npm` a secas,
> PowerShell pierde los argumentos que van después de `--`.

## Requisitos

- Node 18 o superior (desarrollo con Node 22).
- La MySQL 8 de desarrollo (Railway, vacía, sin datos de clientes).
- `.env` armado a partir de `.env.example`. En desarrollo alcanza con:
  - `DEV_MYSQL_URL`;
  - `TENANT_DB_KEY`, `JWT_SECRET` y `SUPERADMIN_JWT_SECRET`;
  - `DEV_TENANT_PASSWORD`.

## Backend

| bash | PowerShell 5 | Qué hace |
|---|---|---|
| `npm install` | `npm.cmd install` | Dependencias |
| `npm run control:init` | `npm.cmd run control:init` | Crea la base de control `autoatento_control` |
| `npm run dev:seed` | `npm.cmd run dev:seed` | **Borra y recrea** los tenants de desarrollo `demo-norte` y `demo-sur` |
| `npm run dev` | `npm.cmd run dev` | Server en http://localhost:3001 |
| `npm run migrate` | `npm.cmd run migrate` | Migraciones pendientes de todos los tenants activos (`-- --dry-run` para ver) |

Tenants de `dev:seed`:

| Slug | Nombre | Qué tiene |
|---|---|---|
| `demo-norte` | Concesionaria Demo Norte | marca Fiat, todos los módulos |
| `demo-sur` | Concesionaria Demo Sur | marcas Peugeot y Citroën, zona Montevideo, sin Agente IA ni Metas |

Usuarios (en los dos tenants, con la contraseña `DEV_TENANT_PASSWORD`):
`owner@demo.test`, `gerente@demo.test`, `super@demo.test`, `vend1@demo.test`, `vend2@demo.test`.

Superadmin para el panel:

```bash
SUPERADMIN_PASSWORD='...' npm run superadmin:add -- --email vos@pymeatenta.com.ar
```
```powershell
$env:SUPERADMIN_PASSWORD='...'; npm.cmd run superadmin:add -- --email vos@pymeatenta.com.ar; Remove-Item Env:SUPERADMIN_PASSWORD
```

## Frontend

```bash
cd ../autoatento-frontend
npm install
npm run dev        # http://localhost:5173
```
```powershell
cd ..\autoatento-frontend
npm.cmd install
npm.cmd run dev
```

El `.env` del front lleva:

```
VITE_API_URL=http://localhost:3001/api
VITE_DEV_TENANT=demo-norte
```

| URL | Qué abre |
|---|---|
| http://localhost:5173 | CRM de `demo-norte` (también http://demo-norte.localhost:5173) |
| http://demo-sur.localhost:5173 | CRM de `demo-sur` (también http://localhost:5173/?tenant=demo-sur) |
| http://localhost:5173/superadmin | Panel de PymeAtenta |

Chequeo de tipos y build: `npm run build` (o `npm.cmd run build`).

## Dominios

- **Subdominio automático:** con `BASE_DOMAIN=pymeatenta.com.ar`, cada tenant abre en `https://<slug>.pymeatenta.com.ar` sin cargar nada (hace falta el wildcard `*.pymeatenta.com.ar` en Vercel: [MULTITENANT.md, sección 7](MULTITENANT.md)). Por eso el slug de un tenant nuevo tiene que servir como subdominio.
- **Dominio propio del cliente** (ej. `crm5alluma.com.ar`): se carga en *Dominios propios* del panel, como antes.
- **Host compartido:** `APP_URL/t/<slug>` (ej. `https://pymeatenta-app.vercel.app/t/demo`). Con `APP_URL` se arman los links de invitación y de recuperación de contraseña; `CORS_ORIGINS` restringe los orígenes ([MULTITENANT.md, sección 16 ter](MULTITENANT.md)).
- **En desarrollo:** `<slug>.localhost` anda para cualquier tenant.

## Producción y migración de clientes

- **Deploy** (GitHub, Railway y Vercel), **Día D de Fiat** con rollback, y checklist para migrar otros clones: [MULTITENANT.md, sección 14](MULTITENANT.md).
- **Migrar Fiat (crm5) como tenant:** `npm run migrar:fiat` (solo lectura por defecto; guardas de producción y backup): [MULTITENANT.md, 14.4](MULTITENANT.md).
- **Formulario web público (leads sin login):** `POST /api/public/leads/<slug>` ([MULTITENANT.md, 16 quater](MULTITENANT.md)).
- **Datos de ejemplo por rubro:** `npm run demo:rubros -- --tenant <slug>` ([MULTITENANT.md, 16 bis](MULTITENANT.md)).
- **Comparar el esquema de otro clon** (solo lectura): `npm.cmd run comparar-esquema -- --clon '<mysql://...>' --referencia <slug> --salida informe.md`.
- **Capacidad** (conexiones a MySQL según la cantidad de tenants, `TENANT_POOL_LIMIT`): [MULTITENANT.md, sección 15](MULTITENANT.md).
- **Archivos de Railway:** `.railway/railway.ts` (Dockerfile, `npm start`, healthcheck `/api/health`, 1 réplica; reinicio ON_FAILURE ×10, que es el default) y `Dockerfile` (Node 22). Reemplaza a `railway.json` (Config as Code, deprecado) desde el 6/12/2026.
  - Ver cambios: `railway config plan`. Aplicarlos: `railway config apply`. Solo maneja este servicio; las variables no (`variables: unmanaged`).
  - En Windows, si dice *requires Railway CLI 5.42.1 or newer* con una CLI más nueva, el SDK no encuentra el ejecutable: en PowerShell, `$env:_ = "$env:APPDATA
pm
ode_modules@railwaycliinailway.exe"` y repetir.

## Tests

| bash | PowerShell 5 | Qué prueba | Duración |
|---|---|---|---|
| `npm test` | `npm.cmd test` | **Tests de aislamiento** (node:test + supertest, 119 tests: aislamiento, multi-rubro, roles, invitaciones con y sin email, IA, CORS, formulario web público, demo por rubro y migración de Fiat) | ~5 min |
| `npm run smoke` | `npm.cmd run smoke` | Smoke de la Fase 1 (54 checks). Correrlo después de `dev:seed` | ~1 min |
| `npm run smoke:fase2` | `npm.cmd run smoke:fase2` | Smoke de la Fase 2 (50 checks). Al final deja todo como `dev:seed` | ~2 min |

`npm test`:
- **Tenants propios:** crea sus propios tenants en la base de desarrollo (`crm_test_<id>_a` y `crm_test_<id>_b`) y los borra al terminar. No toca `demo-norte` ni `demo-sur`.
- **Server real:** levanta el server en un puerto libre (con sockets y tareas en segundo plano), así que no hace falta tener nada corriendo.

**Qué cubre:**
- token cruzado → 401;
- A no ve leads, notas, alertas, tareas, mensajes de WhatsApp, recordatorios, acciones del agente ni usuarios de B;
- webhooks con la key de otro tenant → 401;
- sockets aislados;
- tareas en segundo plano por tenant;
- subdominios automáticos (`<slug>.BASE_DOMAIN`), dominio propio y slugs que no sirven como subdominio;
- tenant suspendido → 402 y corte de sockets;
- módulo apagado → 403;
- panel superadmin: sin token no entra, el token de un owner no sirve ahí y el del panel no sirve en un CRM.
