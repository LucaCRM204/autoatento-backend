-- ============================================
-- SANDO CALL — Cobranzas (base de control)
-- ============================================
-- Conversaciones del bot, bloques de excedente, cobros, pagos (Mercado Pago y
-- transferencias), mora, facturas (ARCA) e IPC. Idempotente: lo corre
-- ensureControlSchema después de schema.sql. Se revierte con
-- control/cobranzas.down.sql (npm run cobranzas:down -- --confirmo).
-- Montos: DECIMAL(14,2) en pesos. Fechas de negocio (DATE) en hora de Argentina.

-- planes.conversaciones_mes: cupo de conversaciones del bot (NULL = el plan no trae bot)
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planes' AND COLUMN_NAME = 'conversaciones_mes');
SET @sql := IF(@c = 0, 'ALTER TABLE planes ADD COLUMN conversaciones_mes INT NULL AFTER ia_respuestas_mes', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
-- Valores por defecto del modelo por conversaciones (solo la primera vez: después se editan en el panel)
UPDATE planes SET conversaciones_mes = 300, ia_respuestas_mes = 300, usuarios_incluidos = 2, precio_mensual = 120000, precio_usuario_extra = 20000
 WHERE plan = 'bot' AND conversaciones_mes IS NULL;
UPDATE planes SET conversaciones_mes = 600, ia_respuestas_mes = 300, usuarios_incluidos = 5, precio_mensual = 220000, precio_usuario_extra = 20000
 WHERE plan = 'pack' AND conversaciones_mes IS NULL;

-- Una fila por contacto distinto que el bot atendió en el mes (mes calendario de Argentina).
-- contacto = sha256(tenant + últimos 10 dígitos del teléfono): no se guarda el número.
CREATE TABLE IF NOT EXISTS conversaciones_mes (
  tenant_id INT NOT NULL,
  mes CHAR(7) NOT NULL,
  contacto CHAR(64) NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, mes, contacto),
  CONSTRAINT fk_conv_mes_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Bloques de conversaciones: automáticos al pasar el cupo (se cobran en el próximo abono)
-- o comprados por adelantado (se pagan en el momento, cobro_id = ese cobro).
CREATE TABLE IF NOT EXISTS bloques_conversaciones (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  mes CHAR(7) NOT NULL,
  conversaciones INT NOT NULL,
  precio DECIMAL(14,2) NOT NULL,
  origen ENUM('auto','adelantado') NOT NULL DEFAULT 'auto',
  cobro_id INT NULL,                       -- cobro en el que se facturó
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bloques_tenant_mes (tenant_id, mes),
  CONSTRAINT fk_bloques_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Datos de facturación y estado de cobranza de cada cliente.
CREATE TABLE IF NOT EXISTS facturacion_clientes (
  tenant_id INT NOT NULL PRIMARY KEY,
  razon_social VARCHAR(150) NULL,
  doc_tipo ENUM('CUIT','DNI') NULL,
  doc_numero VARCHAR(13) NULL,
  condicion_iva ENUM('consumidor_final','monotributo','responsable_inscripto','exento') NULL,
  email_facturacion VARCHAR(190) NULL,
  domicilio VARCHAR(250) NULL,
  telefono_whatsapp VARCHAR(30) NULL,      -- avisos de cobranza por WhatsApp (opcional)
  fecha_alta DATE NULL,                    -- el día del mes del alta es el día de cobro
  dia_cobro TINYINT NULL,                  -- 1..28
  precio_mensual DECIMAL(14,2) NULL,       -- precio acordado: abono (NULL = el del plan)
  precio_usuario_extra DECIMAL(14,2) NULL, -- precio acordado: usuario extra (NULL = el del plan)
  precio_bloque DECIMAL(14,2) NULL,        -- precio acordado: bloque de conversaciones (NULL = ajustes.bloque_precio)
  precio_setup DECIMAL(14,2) NULL,         -- precio acordado del setup
  no_facturar TINYINT(1) NOT NULL DEFAULT 0,
  mora_pausada TINYINT(1) NOT NULL DEFAULT 0,
  mora_pausada_por VARCHAR(190) NULL,
  saldo_recargos DECIMAL(14,2) NOT NULL DEFAULT 0, -- recargos que quedaron sin pagar (van al próximo cobro)
  cobranza_estado ENUM('al_dia','vencido','sin_ia','solo_lectura','baja') NOT NULL DEFAULT 'al_dia',
  cobranza_estado_desde DATETIME NULL,
  dias_atraso INT NOT NULL DEFAULT 0,
  mp_preapproval_id VARCHAR(64) NULL,
  mp_preapproval_estado VARCHAR(20) NULL,  -- pending | authorized | paused | cancelled
  mp_preapproval_monto DECIMAL(14,2) NULL,
  mp_init_point VARCHAR(500) NULL,
  medio_caido TINYINT(1) NOT NULL DEFAULT 0, -- la suscripción se cayó (3 rechazos o cancelada)
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fact_preapproval (mp_preapproval_id),
  CONSTRAINT fk_fact_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Setup 50 % + 50 %: la segunda mitad queda pendiente hasta que se marca "Entregado" en el panel
-- (se revierte con el DROP TABLE de cobranzas.down.sql)
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facturacion_clientes' AND COLUMN_NAME = 'setup_entrega_monto');
SET @sql := IF(@c = 0, 'ALTER TABLE facturacion_clientes ADD COLUMN setup_entrega_monto DECIMAL(14,2) NULL AFTER precio_setup, ADD COLUMN setup_entregado_at DATETIME NULL AFTER setup_entrega_monto, ADD COLUMN setup_entregado_por VARCHAR(190) NULL AFTER setup_entregado_at', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Tipo de cuenta: solo 'cliente' es plata real. demo (de ventas), interno (Sando Call) y prueba
-- quedan fuera de cobranzas, mora, métricas y topes de monotributo (siempre con no_facturar = 1).
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facturacion_clientes' AND COLUMN_NAME = 'tipo_cuenta');
SET @sql := IF(@c = 0, 'ALTER TABLE facturacion_clientes ADD COLUMN tipo_cuenta ENUM(''cliente'',''demo'',''interno'',''prueba'') NOT NULL DEFAULT ''cliente'' AFTER tenant_id', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
UPDATE facturacion_clientes SET no_facturar = 1 WHERE tipo_cuenta <> 'cliente' AND no_facturar = 0;

-- Cobros: abono mensual, setup, bloques comprados, extras.
CREATE TABLE IF NOT EXISTS cobros (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  tipo ENUM('abono','setup','bloques','extra') NOT NULL,
  periodo CHAR(7) NULL,                    -- YYYY-MM del abono
  descripcion VARCHAR(200) NOT NULL,
  fecha DATE NOT NULL,
  vence DATE NOT NULL,                     -- fecha + 5 días corridos
  prorroga_dias INT NOT NULL DEFAULT 0,    -- "unos días más" desde el panel
  estado ENUM('pendiente','pagado','vencido','anulado') NOT NULL DEFAULT 'pendiente',
  subtotal DECIMAL(14,2) NOT NULL,
  recargo DECIMAL(14,2) NOT NULL DEFAULT 0,
  recargo_aplicado TINYINT(1) NOT NULL DEFAULT 0, -- 5 % una sola vez por cobro
  recargo_condonado TINYINT(1) NOT NULL DEFAULT 0,
  total DECIMAL(14,2) NOT NULL,
  monto_transferencia DECIMAL(14,2) NULL,  -- total con centavos únicos para identificar la transferencia
  items JSON NOT NULL,                     -- [{ concepto, cantidad, unitario, importe }]
  pagado_at DATETIME NULL,
  pagado_monto DECIMAL(14,2) NULL,
  medio_pago VARCHAR(30) NULL,             -- mp_suscripcion | mp_checkout | transferencia | transferencia_mp | manual
  confirmado_por VARCHAR(190) NULL,
  mp_preference_id VARCHAR(80) NULL,
  mp_init_point VARCHAR(500) NULL,
  anulado_por VARCHAR(190) NULL,
  anulado_motivo VARCHAR(300) NULL,
  creado_por VARCHAR(190) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_cobros_periodo (tenant_id, tipo, periodo),
  INDEX idx_cobros_estado (estado, vence),
  INDEX idx_cobros_tenant (tenant_id, fecha),
  INDEX idx_cobros_transferencia (monto_transferencia),
  CONSTRAINT fk_cobros_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Pagos recibidos (uno por operación del proveedor: no se aplica dos veces).
CREATE TABLE IF NOT EXISTS pagos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  cobro_id INT NULL,
  tenant_id INT NULL,
  proveedor VARCHAR(20) NOT NULL,          -- mercadopago | transferencia | manual
  ref VARCHAR(80) NOT NULL,                -- id del pago en MP, id del comprobante, etc.
  estado VARCHAR(20) NOT NULL,             -- approved | rejected | pending | ...
  monto DECIMAL(14,2) NOT NULL,
  detalle JSON NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pagos_ref (proveedor, ref, estado),
  INDEX idx_pagos_cobro (cobro_id),
  INDEX idx_pagos_fecha (created_at),
  CONSTRAINT fk_pagos_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Notificaciones de Mercado Pago ya recibidas (idempotencia).
CREATE TABLE IF NOT EXISTS mp_eventos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  clave VARCHAR(120) NOT NULL,
  tipo VARCHAR(60) NOT NULL,
  recurso VARCHAR(80) NOT NULL,
  resultado VARCHAR(300) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_mp_eventos (clave)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Comprobantes de transferencia que sube el cliente.
CREATE TABLE IF NOT EXISTS comprobantes_transferencia (
  id INT AUTO_INCREMENT PRIMARY KEY,
  cobro_id INT NOT NULL,
  tenant_id INT NOT NULL,
  nombre VARCHAR(200) NULL,
  mime VARCHAR(60) NOT NULL,
  bytes INT NOT NULL,
  datos MEDIUMBLOB NOT NULL,
  subido_por VARCHAR(190) NULL,
  estado ENUM('pendiente','confirmado','rechazado') NOT NULL DEFAULT 'pendiente',
  revisado_por VARCHAR(190) NULL,
  revisado_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_comp_cobro (cobro_id),
  CONSTRAINT fk_comp_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Facturas C y notas de crédito C (ARCA, wsfev1).
CREATE TABLE IF NOT EXISTS facturas (
  id INT AUTO_INCREMENT PRIMARY KEY,
  cobro_id INT NOT NULL,
  tenant_id INT NOT NULL,
  tipo ENUM('factura_c','nota_credito_c') NOT NULL,
  cbte_tipo SMALLINT NOT NULL,             -- 11 Factura C, 13 Nota de crédito C
  punto_venta INT NOT NULL,
  numero BIGINT NULL,
  fecha DATE NOT NULL,
  importe DECIMAL(14,2) NOT NULL,
  doc_tipo SMALLINT NOT NULL,              -- 80 CUIT, 96 DNI, 99 consumidor final
  doc_numero VARCHAR(13) NOT NULL,
  receptor JSON NULL,
  cae VARCHAR(20) NULL,
  cae_vto DATE NULL,
  estado ENUM('pendiente','emitida','error') NOT NULL DEFAULT 'pendiente',
  error VARCHAR(1000) NULL,
  homologacion TINYINT(1) NOT NULL DEFAULT 1,
  asociada_id INT NULL,                    -- la factura que anula una nota de crédito
  pdf MEDIUMBLOB NULL,
  enviada_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_factura_cobro_tipo (cobro_id, tipo),
  INDEX idx_facturas_tenant (tenant_id, fecha)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Historial de precios acordados: qué precio tenía cada cliente desde cada mes.
CREATE TABLE IF NOT EXISTS precios_cliente_historial (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  desde_periodo CHAR(7) NOT NULL,          -- YYYY-MM del primer abono con estos precios
  abono DECIMAL(14,2) NULL,                -- NULL = el del plan
  usuario_extra DECIMAL(14,2) NULL,
  bloque DECIMAL(14,2) NULL,
  setup DECIMAL(14,2) NULL,
  efectivos JSON NULL,                     -- precios que se cobran (con los del plan resueltos)
  motivo VARCHAR(300) NULL,
  por VARCHAR(190) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_precios_tenant (tenant_id, created_at),
  CONSTRAINT fk_precios_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Ajustes por IPC: se cargan con al menos 10 días de anticipación y se aplican a todos los abonos.
CREATE TABLE IF NOT EXISTS ajustes_ipc (
  id INT AUTO_INCREMENT PRIMARY KEY,
  porcentaje DECIMAL(6,2) NOT NULL,
  aplica_desde DATE NOT NULL,
  estado ENUM('programado','aplicado','cancelado') NOT NULL DEFAULT 'programado',
  avisado_at DATETIME NULL,
  aplicado_at DATETIME NULL,
  creado_por VARCHAR(190) NULL,
  detalle JSON NULL,                       -- precios antes / después
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Atiendex: conversaciones incluidas por plan (solo la primera vez; después se editan en el panel)
UPDATE planes SET conversaciones_mes = 300 WHERE plan = 'atx_solo' AND conversaciones_mes IS NULL;
UPDATE planes SET conversaciones_mes = 800 WHERE plan = 'atx_equipo' AND conversaciones_mes IS NULL;
UPDATE planes SET conversaciones_mes = 2000 WHERE plan = 'atx_centro' AND conversaciones_mes IS NULL;
