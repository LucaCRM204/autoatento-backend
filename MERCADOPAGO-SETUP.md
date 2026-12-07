# Mercado Pago: cómo prender el cobro automático

El código ya está en producción y probado contra un mock. Queda apagado hasta que cargues las
credenciales. Se usan tres productos:

| Qué | Para qué |
|---|---|
| **Suscripciones (preapproval)** | Débito automático del abono. El cliente adhiere la tarjeta una vez desde Mi cuenta → Facturación. |
| **Checkout Pro** | Setup, deudas, bloques y diferencias. Acepta tarjeta de crédito en cuotas o débito, dinero en cuenta, Rapipago y Pago Fácil. |
| **Webhooks** | Cada pago aprobado marca el cobro como pagado. Todas las notificaciones se validan con la firma y no se procesan dos veces. |

## 1. Crear la aplicación (5 min)

1. Entrá con **tu cuenta de Mercado Pago** (la que recibe la plata) a
   https://www.mercadopago.com.ar/developers/panel/app y tocá **Crear aplicación**.
2. Completá así:
   - nombre: `PymeAtenta Cobranzas`;
   - ¿Qué tipo de solución vas a integrar?: **Pagos online**;
   - ¿Estás usando una plataforma de e-commerce?: **No**;
   - producto: **Checkout Pro**;
   - aceptá los términos y tocá **Crear aplicación**.
3. Dentro de la app vas a ver **Credenciales de prueba** y **Credenciales de producción**.

## 2. Probar en el sandbox (recomendado, 15 min)

1. En la app: **Cuentas de prueba** → **Crear cuenta de prueba**.
   - Creá una de **Vendedor** (país Argentina) y una de **Comprador**.
   - Anotá usuario y contraseña de cada una: se usan para entrar al checkout de prueba.
2. Entrá con la cuenta de prueba **vendedor** a developers → tu app → **Credenciales de prueba**.
   Ahí copiás el **Access token** (`APP_USR-...` de la cuenta de prueba) y la **Public key**.
3. Webhook (paso 3) con la URL de producción del backend. Mercado Pago le pega igual en modo prueba.
4. Cargá las variables (paso 4) con las credenciales de prueba y `MP_SANDBOX=1`.
5. Probá un pago entero (ver "Cómo pruebo un cobro de punta a punta" al final) con una tarjeta de prueba:
   - Mastercard `5031 7557 3453 0604`, CVV `123`, vencimiento `11/30`;
   - nombre del titular **APRO** para que lo apruebe, **OTHE** para que lo rechace;
   - DNI `12345678`.
   - (Son las tarjetas públicas del sandbox de Mercado Pago, figuran en su documentación.)

## 3. Webhook

1. En la app: **Webhooks** → **Configurar notificaciones**.
2. URL, la misma para modo prueba y modo productivo:
   ```
   https://autoatento-backend-production.up.railway.app/api/pagos/mp/webhook
   ```
3. Eventos: marcá **Pagos** (`payment`) y los de **suscripciones**. Son
   `subscription_preapproval` y `subscription_authorized_payment`; según la versión del panel aparecen
   como "Planes y suscripciones" y "Pagos recurrentes". Tocá **Guardar**.
4. Copiá la **Clave secreta** que muestra Mercado Pago. Esa es `MP_WEBHOOK_SECRET`.
5. **Simular notificación**: con la firma bien, el backend responde 200 o 500; 500 es normal, porque el
   pago de ejemplo no existe. Con la firma mal responde 401.

## 4. Variables en Railway (servicio autoatento-backend)

Cargá los secretos por **stdin**, así no quedan en el historial ni en ningún archivo. En PowerShell:

```powershell
Read-Host "Access token" | railway variable set MP_ACCESS_TOKEN --stdin --service autoatento-backend
```
```powershell
Read-Host "Public key" | railway variable set MP_PUBLIC_KEY --stdin --service autoatento-backend
```
```powershell
Read-Host "Clave secreta del webhook" | railway variable set MP_WEBHOOK_SECRET --stdin --service autoatento-backend
```
```powershell
railway variables --service autoatento-backend --set "MP_SANDBOX=1" --set "MP_HABILITADO=1"
```

| Variable | Valor |
|---|---|
| `MP_ACCESS_TOKEN` | Access token (de prueba o de producción) |
| `MP_PUBLIC_KEY` | Public key. Hoy no se usa porque el checkout es por redirección; queda para los formularios embebidos (Bricks). |
| `MP_WEBHOOK_SECRET` | Clave secreta del webhook |
| `MP_HABILITADO` | `1` prende Mercado Pago |
| `MP_SANDBOX` | Solo un recordatorio en Panel → Cobranzas → Banderas de que estás con credenciales de prueba. El link de pago es siempre el `init_point` (www.mercadopago.com.ar): con las cuentas de prueba, el link de sandbox da el error COW00. Lo que hace que el pago sea de prueba son las credenciales. |
| `MP_CONCILIAR_TRANSFERENCIAS` | `1`: cada 30 minutos busca en tu cuenta de MP las transferencias que entraron con el monto único de un cobro y lo marca solo. Opcional. |
| `PUBLIC_API_URL` | Opcional. Base de la URL a la que MP manda los avisos (`notification_url` de cada link). Sin cargarla se usa el dominio público de Railway: `https://autoatento-backend-production.up.railway.app/api`. |
| `MP_VERIFICAR_MS` | Opcional. Cada cuánto se verifican los pagos en MP (respaldo del webhook). Por defecto 600000 (10 minutos); `0` lo apaga. |

Railway redeploya solo al cambiar variables. En Panel → Cobranzas → Banderas tiene que figurar
**Mercado Pago: Prendida**.

## 5. Pasar a producción

1. En la app de producción: **Credenciales de producción** → completá los datos que pide Mercado Pago
   (rubro, sitio: `https://pymeatenta.vercel.app`) para activarlas.
2. Reemplazá `MP_ACCESS_TOKEN` y `MP_PUBLIC_KEY` por las de producción (los mismos comandos del paso 4).
3. Si en la app de producción el webhook tiene otra **clave secreta**, actualizá `MP_WEBHOOK_SECRET`.
4. `MP_SANDBOX=0`:
   ```powershell
   railway variables --service autoatento-backend --set "MP_SANDBOX=0"
   ```
5. Al redeployar, el backend se fija solo (sin mostrar valores) si las credenciales son de prueba o de
   producción, y lo muestra en **Panel → Estado del sistema → Mercado Pago**:
   - Si no coinciden con `MP_SANDBOX` (ej. token de prueba con `MP_SANDBOX=0`), queda un error en
     **Panel → Errores** ("Mercado Pago: las credenciales son de … pero MP_SANDBOX=…").
   - Si cambiaron respecto de las que crearon los links existentes, los **links de pago abiertos se
     regeneran** con las credenciales nuevas, y las **suscripciones de débito automático** se recrean
     pendientes; a cada cliente real le llega el aviso "Volvé a adherir el débito automático".
     Queda en la auditoría (`mp_cambio_de_credenciales`) y te llega un aviso.
6. Con el primer pago real, fijate en Estado del sistema que el **último webhook** figure con resultado
   200. Si no llegó, la verificación automática (cada 10 minutos) lo marca igual.

## Cómo funciona

- **Débito automático:** el cliente toca **Adherir débito automático** en Mi cuenta → Facturación,
  carga la tarjeta en Mercado Pago y vuelve. Desde ahí cada abono se debita solo.
- **Monto del débito:** cuando el monto del mes cambia, el backend actualiza la suscripción por API.
  Pasa con bloques, usuarios extra, IPC o un precio acordado nuevo. Si Mercado Pago debita un monto
  menor, la diferencia sale como un cobro aparte con su link de pago.
- **Rechazos:** Mercado Pago reintenta los débitos rechazados. A las 3 cuotas rechazadas da de baja la
  suscripción. Ahí el cliente queda marcado y le llega un link para cargar otra tarjeta, y a vos un aviso.
- **Checkout Pro:** se usa en "Pagar con Mercado Pago" de cada cobro, en "Cobrar setup" del panel
  (50 % + 50 % o 100 % con el descuento vigente) y en la compra de bloques por adelantado.
- **Respaldo del webhook:** cada 10 minutos (con MP prendido, aunque las cobranzas automáticas estén
  apagadas) se busca en MP cada cobro abierto por su `external_reference` (`cobro:<id>`) y se marca
  pagado si hay un pago aprobado. Lo mismo hace el botón **Verificar pago** de cada cobro en el panel,
  y el CRM del cliente cuando vuelve del checkout. Los débitos automáticos de los últimos 7 días
  también se revisan.
- **Avisos rechazados:** todo aviso que no se procesa (firma inválida, sin firma, MP apagado o error
  al procesar) queda en **Panel → Errores** con el tipo y el id del recurso.
- **Idempotencia:** cada notificación se procesa una sola vez, y cada pago se aplica una sola vez
  aunque llegue repetido.
