# Sando Call · Llamadas con IA (antes "Llamador IA")

Llamadas salientes con un agente de voz con IA para recuperar leads fríos. Va adentro de la plataforma,
igual que Atiendex: mismo login, mismo superadmin y mismo CRM. Es el módulo `llamador`, apagado por defecto.

---

## Fase 0: elección de la tecnología

Precios públicos consultados en diciembre de 2026, en US$ por minuto de conversación hacia **celulares de Argentina**.

En Argentina lo que más pesa es la **terminación en celulares**. Twilio cobra US$ 0,3528/min por voz programable
y US$ 0,3488/min por Elastic SIP Trunking. Plivo cobra alrededor de US$ 0,303/min. Ese costo es casi igual
con cualquier plataforma de voz. Lo que cambia entre plataformas es la capa de IA, más o menos entre
US$ 0,04 y 0,13 por minuto.

| | Retell AI | Vapi | ElevenLabs Agents | Armado propio (Twilio/SIP + OpenAI Realtime, o Pipecat/LiveKit) |
|---|---|---|---|---|
| Plataforma | 0,055 (infra) | 0,05 | incluida en el minuto del agente (≈0,08–0,10 según plan) | 0 (pero servidores y mantenimiento propios) |
| Voz (TTS) | ElevenLabs desde 0,04 (otras más baratas) | pasa el costo del proveedor (≈0,02–0,05) | incluida | Realtime: audio de salida ≈0,02–0,06 |
| Reconocimiento (STT) | incluido | pasa el costo (≈0,01) | incluido | incluido en Realtime |
| LLM | gpt-4.1-mini ≈0,01 | pasa el costo (≈0,01–0,02) | ≈0,01–0,02 | Realtime mini ≈0,02–0,05 |
| Telefonía a celular AR | BYO SIP (Twilio 0,3488) | BYO Twilio/Telnyx (≈0,30–0,35) | BYO Twilio/SIP (≈0,35) | Twilio 0,3528 / SIP 0,3488 |
| **Total aprox. por minuto** | **≈0,42–0,46** | ≈0,43–0,48 | ≈0,44–0,45 | ≈0,38–0,48 |
| Caller ID argentino | Sí, con SIP propio. Retell no vende números de AR: se importa un número AR de Twilio por SIP trunk | Sí, importando número de Twilio | Sí, importando número de Twilio/SIP | Sí |
| Latencia | ≈600–800 ms, muy buena | ≈700–900 ms, buena | ≈600–900 ms, buena | Realtime ≈500–800 ms; Pipecat depende del armado |
| Voz rioplatense | Voces de ElevenLabs con acento argentino (Agustín, Agustina y similares) y voces clonadas | Igual (usa ElevenLabs, Cartesia y otros) | Las mejores voces AR nativas | Voces de OpenAI: español neutro, sin acento rioplatense real |
| Detección de contestador | Sí, con opción de dejar un mensaje | Sí | Sí (básica) | Hay que armarla (Twilio AMD, +US$ 0,0075 por llamada) |
| Interrupciones (barge-in) | Sí, sensibilidad configurable | Sí | Sí | Realtime sí; Pipecat sí |
| Transferencia en vivo | Sí (`transfer_call`, cold/warm) | Sí | Sí | A mano (TwiML `<Dial>`) |
| Llamadas simultáneas | 20 gratis, después se pagan | 10 incluidas, después se pagan | según el plan | ilimitadas (las pone uno) |
| Grabación y transcripción | Sí, con borrado vía API | Sí | Sí | A mano |
| Análisis post-llamada estructurado | Sí (`post_call_analysis_data`) | Sí (structured outputs) | Sí (data collection) | A mano |
| Esfuerzo y riesgo | Bajo | Bajo | Bajo-medio (API más nueva) | Alto: más código, más puntos de falla y nada del español AR resuelto |

**Elección: Retell AI con telefonía por SIP trunk de Twilio y un número argentino.**

- Es la mejor combinación de costo, calidad de voz rioplatense y funciones listas: contestador, transferencia,
  análisis estructurado, borrado de grabaciones y webhooks firmados.
- Su capa de IA es de las más baratas (≈0,07–0,10/min).
- El armado propio solo ahorra unos centavos por minuto, y a cambio implica operar audio en tiempo real
  y quedarse sin voces argentinas de calidad. No conviene para el piloto.
- Vapi queda de segunda opción: el código ya está detrás de una interfaz, así que agregarlo es un archivo más.

Para bajar el costo después del piloto conviene pedir precio de terminación a celulares AR a Telnyx y a Plivo
(≈0,30). El ahorro va directo al número grande, que es la telefonía.

Fuentes: retellai.com/pricing, docs.retellai.com, twilio.com/en-us/voice/pricing/ar,
twilio.com/en-us/sip-trunking/pricing/ar, vapi.ai/pricing, elevenlabs.io/pricing, plivo.com/pricing.
Los precios cambian: **el costo real por minuto queda medido en Superadmin → Llamador IA**, con el costo que
informa Retell más la telefonía configurada.

---

## Arquitectura

```
CRM (src/llamador)  ──>  /api/llamador/*            (solo dueño / admin / gerente, módulo llamador)
Superadmin          ──>  /api/superadmin/llamador*  (alta, números, voces, tope, modo prueba, costos)
Proveedor (Retell)  ──>  /api/public/llamador/webhook/retell   (firma x-retell-signature)
                    ──>  /api/public/llamador/funcion/retell   ("no me llamen más" en vivo)
Job "llamador" (cada 1 min, por cuenta con el módulo): motor.ciclo()
```

- `services/llamador/proveedores/index.js`: **interfaz del proveedor**. La lista de funciones está en la
  cabecera del archivo, y el resto del sistema habla solo con ella. Para cambiar de proveedor:
  1. Crear `proveedores/<nombre>.js` con las mismas funciones.
  2. Registrarlo en `PROVEEDORES`.
  3. Elegirlo por cuenta en Superadmin.
- `proveedores/retell.js`: arma un LLM y un agente de Retell **por campaña**. La definición se hashea en
  `proveedor_firma`, así que si cambia el guion, la voz o el contestador, el agente se actualiza solo
  antes de la próxima llamada.
- `motor.js`: cada minuto revisa, en este orden:
  1. Que el proveedor esté configurado.
  2. Que el Registro No Llame esté vigente.
  3. El tope de gasto.
  4. El horario legal y el de la campaña, y la franja.
  5. Las llamadas simultáneas.
  6. El "no llamar" y el Registro No Llame justo antes de discar.
  7. La toma atómica del contacto.

  Además:
  - **Reconcilia** las llamadas sin webhook preguntándole al proveedor (`get-call`), así que si se pierde un
    webhook igual se procesa.
  - Aplica la **retención** de grabaciones.
- `resultado.js`: clasifica la llamada y hace todo lo que sigue:
  - Suma el consumo y, al llegar al tope, corta todo.
  - Si pidió que no lo llamen más, lo da de baja.
  - Programa los reintentos en otra franja.
  - Crea o actualiza el lead, con nota y tarea para el vendedor.
  - Si el lead aceptó, sigue la charla por WhatsApp con el bot.
- `guion.js`: arma el guion con la info del negocio (el **entrenamiento del bot de WhatsApp**,
  `config.info_negocio`) y el objetivo. La **apertura legal** y las **reglas** (no inventar precios, voseo,
  no presionar, baja inmediata) son fijas y el cliente no las puede borrar.
- `simulador.js`: usa el mismo prompt con el LLM de la plataforma, sin discar. Tiene modo texto y modo voz
  (Web Speech API del navegador).

### Base de datos

- Migración `migrations/017_llamador.sql` (base de cada cuenta): `ll_ajustes`, `ll_campanias`, `ll_contactos`,
  `ll_llamadas`, `ll_no_llamar`, `ll_registro_nollame`. El rollback está en la cabecera del archivo.
- `control/schema.sql`: `llamador_consumo` (minutos y gasto por cuenta y mes). La crea el arranque y es idempotente.

---

## Cumplimiento (Ley 26.951 "No Llame" y Ley 25.326)

- **Registro Nacional No Llame**:
  - El cliente sube el archivo descargado de nollame.gob.ar e indica la fecha de descarga.
  - Si tiene **más de 30 días**, ninguna campaña arranca y las activas se pausan.
  - Se filtra al importar la base y otra vez justo antes de cada llamada.
- **"No me llamen más"**:
  - Lista interna por cuenta.
  - Si lo pide en la llamada (función `no_llamar_mas` o análisis), la baja es inmediata, aplica a todas
    las campañas y no se puede sacar.
- **Horario**:
  - Lunes a viernes de 9 a 20 y sábados de 9 a 13, hora de Argentina.
  - Nunca domingos ni feriados nacionales (`agenda/feriados`).
  - Cada campaña lo puede achicar, nunca ampliar.
  - La llamada tiene que entrar entera antes del cierre.
- **Intentos**: máximo 3 por número y campaña, cada uno en una franja distinta (mañana, tarde o noche) y con
  al menos 2 horas entre intentos.
- **Apertura obligatoria**: "Hola, ¿hablo con Juan? Te llamo de *Negocio*. Te aviso que soy un asistente
  virtual y que la llamada se graba. ¿Tenés un minuto?"
- **Solo leads propios**: al cargar la base, el cliente confirma con un check que son leads propios. Queda
  registrado quién lo confirmó y cuándo.
- **Registro de llamadas salientes** (número, fecha, hora, duración y resultado), exportable a Excel desde
  Cumplimiento.
- **Grabaciones**:
  - Las escuchan solo el dueño, admin o gerente de la cuenta y el superadmin. Queda en Auditoría.
  - Se pasan por el backend: el link del proveedor nunca se muestra.
  - Se borran solas a los 90 días (configurable entre 1 y 730).

---

## Puesta en marcha (lo que hace Sando Call)

1. **Retell AI**: crear la cuenta en retellai.com y cargar saldo. En *API Keys* copiar la clave y cargarla en
   Railway como `RETELL_API_KEY`. Nunca en archivos.
2. **Twilio**:
   1. Crear la cuenta y pasarla a cuenta paga.
   2. *Voice → Settings → Geo Permissions*: habilitar **Argentina** (celulares y fijos).
   3. *Phone Numbers → Regulatory Compliance*: armar el **bundle** de Argentina (DNI/CUIT y domicilio) y
      comprar un **número local argentino**, por ejemplo de CABA (+54 11). Cuesta alrededor de US$ 8/mes.
   4. *Elastic SIP Trunking*: crear un trunk.
      - *Termination*: poner una URI (`pymeatenta.pstn.twilio.com`) y una *credential list* con usuario y clave.
      - *Origination*: `sip:sip.retellai.com`.
      - Asignarle el número.
3. **En Retell**:
   1. *Phone Numbers → Import*: el número AR, con la termination URI y las credenciales del trunk.
   2. En *Voices*, elegir voces rioplatenses de ElevenLabs y anotar el `voice_id`.
4. **Superadmin → tenant → Llamador IA**:
   1. *Dar de alta*.
   2. Cargar el número saliente, las voces (`id | nombre`) y el **tope mensual en US$**. Sin tope no se llama.
   3. Cargar el **número de prueba**.
   4. Dejar **modo prueba** prendido.
5. **Migración**: `npm run migrate` en producción (AUTO_MIGRATE=0), o desde *Base y migraciones* del tenant.
6. **Primera llamada real**: desde la campaña → *Llamada de prueba*, solo al número de prueba. Se revisan:
   - La voz.
   - La latencia.
   - El contestador.
   - Que el resultado llegue al CRM.

   Los nombres de campos de la API de Retell (`custom_analysis_data`, `combined_cost`, `disconnection_reason`)
   se confirman con esa llamada. Si alguno cambió, se ajusta `normalizar()` en `proveedores/retell.js`.
7. Recién después de eso se apaga el **modo prueba** de la cuenta.

### Variables de entorno (Railway, servicio autoatento-backend)

| Variable | Obligatoria | Para qué |
|---|---|---|
| `RETELL_API_KEY` | **sí** | Clave de Retell. También firma los webhooks |
| `LLAMADOR_PUBLIC_URL` | no | URL pública del API, terminada en `/api`, si no es la de Railway (`PUBLIC_API_URL` o `RAILWAY_PUBLIC_DOMAIN`) |
| `LLAMADOR_TELEFONIA_USD_MIN` | no | Costo de telefonía por minuto, que se suma al de Retell. Por defecto 0,3488 |
| `LLAMADOR_PLATAFORMA_USD_MIN` | no | Estimado de plataforma si Retell no informa el costo. Por defecto 0,08 |
| `LLAMADOR_LLM_MODELO` | no | Modelo del agente en Retell. Por defecto `gpt-4.1-mini` |
| `LLAMADOR_VOZ_DEFAULT` | no | Voz si la cuenta no tiene voces cargadas. Por defecto `11labs-Adrian` |
| `LLAMADOR_IDIOMA` | no | Idioma del STT. Por defecto `es-419` |
| `LLAMADOR_JOBS` | no | `0` apaga el job de discado (de emergencia) |

### Costos y cortes

- Costo de cada llamada = el costo que informa Retell + los minutos redondeados hacia arriba × la telefonía.
  Queda en `ll_llamadas.costo_usd` y se suma a `llamador_consumo` del mes.
- Tope mensual por cuenta. Se deja margen para una llamada. Al llegar al tope:
  - Se pausan las campañas.
  - Se marca el corte.
  - Queda registrado en Auditoría.
  - Llega un aviso al panel.
- Los precios de venta se definen después del piloto.

---

## Rollback

1. Superadmin → tenant → Llamador IA → *Apagar*, o `LLAMADOR_JOBS=0` para frenar el discado en todas las cuentas.
2. Tablas: correr el `DROP` de la cabecera de `migrations/017_llamador.sql` y borrar la fila 017 de `schema_migrations`.
3. `llamador_consumo`: `DROP TABLE llamador_consumo;` en la base de control.
4. Revertir los commits del Llamador en el backend y el frontend.
