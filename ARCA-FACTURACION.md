# Factura electrónica C con ARCA (web service wsfev1)

Sos monotributista, así que cada pago acreditado genera una **Factura C** con CAE y su PDF con el QR de
ARCA, que se le manda al cliente por email. Cada anulación de un cobro facturado genera una
**Nota de crédito C** asociada a la factura. Los clientes marcados "no facturar" no se facturan.

El código ya está en producción, probado contra un mock de ARCA, y queda **apagado** hasta que cargues
el certificado. Primero se prueba en **homologación** (el ambiente de prueba de ARCA) y después se pasa
a **producción** con una bandera aparte.

Lo que necesitás: clave fiscal **nivel 3**, una compu con **OpenSSL** (viene con Git for Windows:
`C:\Program Files\Git\usr\bin\openssl.exe`), y unos 30 minutos.

---

## 1. Generar la clave privada y el pedido de certificado (CSR)

En una carpeta **fuera de los repos** (por ejemplo `C:\Users\lucac\arca`), desde Git Bash:

```bash
mkdir -p ~/arca && cd ~/arca
openssl genrsa -out pymeatenta.key 2048
openssl req -new -key pymeatenta.key -out pymeatenta.csr \
  -subj "/C=AR/O=TU NOMBRE Y APELLIDO/CN=pymeatenta/serialNumber=CUIT 20XXXXXXXXX"
```

Reemplazá `TU NOMBRE Y APELLIDO` y el CUIT (11 números, sin guiones).

- **`pymeatenta.key` es secreta:** no la subas a ningún lado, no la mandes por email y no la pongas en un repo.
- **El `.csr`** es lo que se sube a ARCA.

---

## 2. Homologación (prueba)

### 2.1 Habilitar el servicio de certificados de prueba

1. Entrá a https://auth.afip.gob.ar con tu CUIT y clave fiscal.
2. Buscá **Administrador de Relaciones de Clave Fiscal** → **Adherir servicio** → ARCA → Servicios
   interactivos → **WSASS - Autogestión Certificados Homologación** → Confirmar.
3. Cerrá sesión y volvé a entrar para que aparezca.

### 2.2 Crear el certificado de homologación

1. Entrá a **WSASS - Autogestión Certificados Homologación**.
2. **Nuevo certificado**: nombre simbólico `pymeatenta`. En "Solicitud de certificado en formato PKCS#10"
   pegá **todo** el contenido de `pymeatenta.csr`, incluidas las líneas `-----BEGIN` y `-----END`.
   Tocá **Crear DN y obtener certificado**.
3. Copiá el certificado que aparece en un archivo nuevo **`pymeatenta-homo.crt`**, en la misma carpeta.

### 2.3 Autorizar el certificado para facturación electrónica

1. En WSASS: **Crear autorización a servicio**.
2. Completá:
   - nombre simbólico del DN: `pymeatenta`;
   - CUIT representado: el tuyo;
   - servicio: **wsfe - Facturación Electrónica**.
3. Confirmá.

En homologación no hace falta dar de alta el punto de venta: usá, por ejemplo, el **3**.

---

## 3. Producción

### 3.1 Certificado de producción

1. Con clave fiscal: **Administrador de Relaciones de Clave Fiscal** → **Adherir servicio** → ARCA →
   **Administración de Certificados Digitales** → Confirmar. Salí y volvé a entrar.
2. **Administración de Certificados Digitales** → elegí tu CUIT → **Agregar alias**: alias
   `pymeatenta`, subí el archivo `pymeatenta.csr` → **Agregar alias**.
3. Entrá al alias → **Descargar** el certificado y guardalo como **`pymeatenta-prod.crt`**.
   - **Es distinto del de homologación;** la clave `.key` es la misma.

### 3.2 Autorizar el certificado para wsfe

1. **Administrador de Relaciones de Clave Fiscal** → **Nueva Relación**.
2. Completá:
   - **Buscar** servicio: ARCA → WebServices → **Facturación Electrónica**;
   - **Representante:** Buscar → **Computador Fiscal** → elegí el alias `pymeatenta`;
   - Confirmar.
3. Revisá que en la lista de relaciones figure *Facturación Electrónica – pymeatenta*.

### 3.3 Punto de venta de tipo Web Service

1. Con clave fiscal: **Administración de puntos de venta y domicilios**. Si no lo tenés, adherilo
   desde el Administrador de Relaciones como en el punto 3.1.
2. **A/B/M de Puntos de venta** → **Agregar**:
   - **Número:** uno libre, por ejemplo **3**. Anotalo: es `ARCA_PUNTO_VENTA`.
   - **Nombre de fantasía:** PymeAtenta.
   - **Sistema:** **Factura Electrónica – Monotributo – Web Services**.
   - **Domicilio:** tu domicilio fiscal.
3. Aceptar.

**Ojo:** el punto de venta de "Comprobantes en línea" (el de la web de ARCA) **no sirve**. Tiene que
ser uno de **Web Services**.

---

## 4. Variables en Railway (servicio autoatento-backend)

El certificado y la clave se cargan en **base64** (una sola línea) y por **stdin**. Así no quedan en
ningún archivo, repo ni historial. En PowerShell, desde la carpeta donde están los archivos:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("pymeatenta-homo.crt")) | railway variable set ARCA_CERT --stdin --service autoatento-backend
```
```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("pymeatenta.key")) | railway variable set ARCA_KEY --stdin --service autoatento-backend
```
```powershell
railway variables --service autoatento-backend --set "ARCA_CUIT=20XXXXXXXXX" --set "ARCA_PUNTO_VENTA=3" --set "ARCA_RAZON_SOCIAL=TU NOMBRE Y APELLIDO" --set "ARCA_DOMICILIO=Tu domicilio fiscal" --set "ARCA_INICIO_ACTIVIDADES=01/01/2025" --set "ARCA_HABILITADO=1"
```

| Variable | Valor |
|---|---|
| `ARCA_CERT` | Certificado `.crt` en base64. Primero el de homologación, después el de producción. |
| `ARCA_KEY` | Clave privada `.key` en base64 (la misma para los dos ambientes) |
| `ARCA_CUIT` | Tu CUIT, 11 números |
| `ARCA_PUNTO_VENTA` | El número del punto de venta Web Service |
| `ARCA_RAZON_SOCIAL`, `ARCA_DOMICILIO`, `ARCA_INICIO_ACTIVIDADES` | Datos del emisor que salen en el PDF |
| `ARCA_HABILITADO` | `1` emite facturas |
| `ARCA_PRODUCCION` | **Sin cargar = homologación.** `1` = producción (solo con el certificado de producción). |

En Panel → Cobranzas → Banderas: **Factura C (ARCA): Prendida** y **ARCA en producción: Apagada**.

---

## 5. Probar en homologación

1. Panel → un tenant de prueba → **Facturación**:
   - cargá sus datos (CUIT o DNI, condición frente al IVA y email);
   - **Cobrar setup** por un importe chico.
2. En **Cobros** → **Confirmar transferencia**. El pago se acredita y en segundos aparece el botón
   **Factura 00003-0000000X (prueba)**. Bajá el PDF: dice "HOMOLOGACIÓN", tiene CAE y QR.
3. **Anular** ese cobro: se emite la **Nota de crédito C** asociada.
4. Si una factura sale con error, se ve en el cobro con el motivo que dio ARCA. El botón
   **Emitir factura** la reintenta.

**Datos del cliente para ARCA:**

- **CUIT** se informa como DocTipo 80; **DNI** como 96.
- **Sin documento**, sale a **Consumidor final** (DocTipo 99).
- **La condición frente al IVA del receptor** (obligatoria desde 2025) sale de "Condición frente al IVA"
  de los datos de facturación.

## 6. Pasar a producción

1. Reemplazá el certificado por el de producción:
   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("pymeatenta-prod.crt")) | railway variable set ARCA_CERT --stdin --service autoatento-backend
   ```
2. Prendé producción:
   ```powershell
   railway variables --service autoatento-backend --set "ARCA_PRODUCCION=1"
   ```
3. La primera factura real te conviene hacerla con un cobro tuyo chico, para revisar el PDF.

**Si algo falla:**

- `ARCA_HABILITADO=0` deja de emitir, y los pagos se siguen registrando igual.
- Las facturas que no salieron se pueden emitir después desde el cobro, con **Emitir factura**.
