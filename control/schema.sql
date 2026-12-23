-- ============================================
-- SANDO CALL — Base de control (autoatento_control)
-- ============================================
-- Una sola por instalación. Guarda los tenants (clientes), los usuarios del
-- panel superadmin, el uso mensual para facturar y el log de auditoría.
-- Idempotente: se puede correr en cada arranque. Compatible MySQL 8 y MariaDB.
-- Las columnas JSON en MariaDB son LONGTEXT con CHECK: el código parsea
-- los dos casos (objeto o string).

CREATE TABLE IF NOT EXISTS tenants (
  id INT AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(60) NOT NULL,
  nombre VARCHAR(150) NOT NULL,
  estado ENUM('activo','suspendido','baja') NOT NULL DEFAULT 'activo',
  plan ENUM('esencial','pro','arm','bot','crm','pack') NOT NULL DEFAULT 'esencial',
  db_url_cifrada TEXT NOT NULL,          -- AES-256-GCM con TENANT_DB_KEY
  dominios JSON NULL,                    -- ["crm5alluma.com.ar"]
  modulos JSON NULL,                     -- {"agente_ia": true, ...}
  branding JSON NULL,                    -- {"nombre": "...", "logo_url": "...", "color_primario": "#..."}
  config JSON NULL,                      -- {"wa_bot_url": "...", "wa_bot_key": "v1:...", "timezone": "...", ...}
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_tenants_slug (slug),
  INDEX idx_tenants_estado (estado)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS superadmins (
  id INT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(120) NOT NULL,
  password VARCHAR(255) NOT NULL,        -- bcrypt
  nombre VARCHAR(100) NULL,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  last_login_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_superadmins_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS uso_mensual (
  tenant_id INT NOT NULL,
  mes CHAR(7) NOT NULL,                  -- 'YYYY-MM'
  usuarios_activos INT NOT NULL DEFAULT 0,
  leads_ingresados INT NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, mes),
  CONSTRAINT fk_uso_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Acciones de superadmins (alta/edición/suspensión de tenants, "entrar como owner").
CREATE TABLE IF NOT EXISTS audit_log (
  id INT AUTO_INCREMENT PRIMARY KEY,
  actor_tipo ENUM('superadmin','sistema') NOT NULL DEFAULT 'superadmin',
  actor_id INT NULL,
  actor_email VARCHAR(120) NULL,
  tenant_id INT NULL,
  accion VARCHAR(60) NOT NULL,
  detalle JSON NULL,
  ip VARCHAR(64) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_audit_tenant (tenant_id, created_at),
  INDEX idx_audit_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- audit_log.actor_tipo: suma 'usuario' (cambios de configuración hechos por el
-- dueño/admin de un tenant desde su CRM). Idempotente.
SET @tipo := (SELECT COLUMN_TYPE FROM information_schema.COLUMNS
               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'audit_log' AND COLUMN_NAME = 'actor_tipo');
SET @sql := IF(@tipo NOT LIKE '%usuario%',
  "ALTER TABLE audit_log MODIFY COLUMN actor_tipo ENUM('superadmin','sistema','usuario') NOT NULL DEFAULT 'superadmin'",
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Consumo de IA por tenant y mes (agente IA del CRM y bot de WhatsApp).
-- La key de OpenAI es una sola (de Sando Call): esto mide cuánto gasta cada
-- cliente y permite cortarlo con un tope (tenants.config.ia_tope_usd).
-- costo_usd es una estimación con los precios de services/usoIa.js.
CREATE TABLE IF NOT EXISTS uso_ia (
  tenant_id INT NOT NULL,
  mes CHAR(7) NOT NULL,                -- YYYY-MM (zona horaria del tenant)
  origen VARCHAR(20) NOT NULL,         -- agente | bot
  modelo VARCHAR(60) NOT NULL,
  llamadas INT NOT NULL DEFAULT 0,
  tokens_entrada BIGINT NOT NULL DEFAULT 0,
  tokens_salida BIGINT NOT NULL DEFAULT 0,
  costo_usd DECIMAL(12,6) NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, mes, origen, modelo),
  CONSTRAINT fk_uso_ia_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================================
-- Control de IA (cupos por plan, paquetes extra, avisos y ajustes globales)
-- ============================================

-- Planes: precio que paga el cliente y cupo de respuestas de IA por mes.
-- Las claves son las de tenants.plan. Se editan desde el panel superadmin.
CREATE TABLE IF NOT EXISTS planes (
  plan VARCHAR(20) NOT NULL PRIMARY KEY,
  nombre VARCHAR(60) NOT NULL,
  precio_mensual DECIMAL(14,2) NOT NULL DEFAULT 0,   -- en la moneda de facturación (ajustes.moneda)
  ia_respuestas_mes INT NOT NULL DEFAULT 1000,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT IGNORE INTO planes (plan, nombre) VALUES ('esencial', 'Esencial'), ('pro', 'Pro'), ('arm', 'A medida');

-- Planes que se venden (landing): Bot, CRM y Pack. Usuario extra del CRM con precio aparte.
-- tenants.plan suma 'bot','crm','pack' (los viejos quedan). Idempotente.
SET @tipo := (SELECT COLUMN_TYPE FROM information_schema.COLUMNS
               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenants' AND COLUMN_NAME = 'plan');
SET @sql := IF(@tipo NOT LIKE '%pack%',
  "ALTER TABLE tenants MODIFY COLUMN plan ENUM('esencial','pro','arm','bot','crm','pack') NOT NULL DEFAULT 'esencial'",
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planes' AND COLUMN_NAME = 'usuarios_incluidos');
SET @sql := IF(@c = 0,
  'ALTER TABLE planes ADD COLUMN usuarios_incluidos INT NULL AFTER ia_respuestas_mes, ADD COLUMN precio_usuario_extra DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER usuarios_incluidos',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
-- Cambio de contraseña del superadmin desde el panel: los tokens emitidos antes dejan de valer.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'superadmins' AND COLUMN_NAME = 'clave_cambiada_at');
SET @sql := IF(@c = 0, 'ALTER TABLE superadmins ADD COLUMN clave_cambiada_at DATETIME NULL AFTER last_login_at', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
INSERT IGNORE INTO planes (plan, nombre, precio_mensual, ia_respuestas_mes, usuarios_incluidos, precio_usuario_extra) VALUES
  ('bot', 'Bot', 120000, 1500, 2, 20000),
  ('crm', 'CRM', 160000, 300, 5, 20000),
  ('pack', 'Pack', 220000, 1500, 5, 20000);

-- Ajustes globales clave/valor (tope global de IA, mensaje de derivación,
-- catálogo de paquetes extra, cotización del dólar para el reporte).
CREATE TABLE IF NOT EXISTS ajustes (
  clave VARCHAR(60) NOT NULL PRIMARY KEY,
  valor TEXT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Paquetes extra de respuestas de IA habilitados a mano (se cobran aparte).
-- Valen para el mes en que se habilitan (mes del tenant).
CREATE TABLE IF NOT EXISTS ia_paquetes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NOT NULL,
  mes CHAR(7) NOT NULL,
  respuestas INT NOT NULL,
  precio DECIMAL(14,2) NOT NULL DEFAULT 0,
  nota VARCHAR(300) NULL,
  aviso_id INT NULL,                     -- la solicitud que resolvió, si vino de "Pedir más respuestas"
  creado_por VARCHAR(120) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ia_paquetes_tenant (tenant_id, mes),
  CONSTRAINT fk_ia_paquetes_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Avisos para el superadmin (cupo de IA al 80/100 %, tope global, pedidos
-- de más respuestas). "clave" evita repetir el mismo aviso en el mes.
CREATE TABLE IF NOT EXISTS avisos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tenant_id INT NULL,
  tipo VARCHAR(40) NOT NULL,             -- ia_80 | ia_100 | ia_tope_global | ia_solicitud
  nivel ENUM('info','alerta','critico') NOT NULL DEFAULT 'info',
  titulo VARCHAR(200) NOT NULL,
  detalle JSON NULL,
  clave VARCHAR(120) NULL,
  estado ENUM('nuevo','resuelto') NOT NULL DEFAULT 'nuevo',
  resuelto_por VARCHAR(120) NULL,
  resuelto_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_avisos_clave (clave),
  INDEX idx_avisos_estado (estado, created_at),
  CONSTRAINT fk_avisos_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Registro de errores del backend y del front (panel superadmin > Errores).
-- Un mismo error repetido en poco tiempo suma "veces" en vez de otra fila.
CREATE TABLE IF NOT EXISTS errores (
  id INT AUTO_INCREMENT PRIMARY KEY,
  origen ENUM('back','front') NOT NULL,
  tenant_id INT NULL,
  tenant_slug VARCHAR(64) NULL,
  user_id INT NULL,
  user_email VARCHAR(190) NULL,
  metodo VARCHAR(10) NULL,
  ruta VARCHAR(500) NULL,
  status SMALLINT NULL,
  mensaje VARCHAR(1000) NOT NULL,
  stack TEXT NULL,
  user_agent VARCHAR(300) NULL,
  extra JSON NULL,
  veces INT NOT NULL DEFAULT 1,
  resuelto TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  ultimo_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_errores_fecha (created_at),
  INDEX idx_errores_tenant (tenant_id, created_at),
  INDEX idx_errores_resuelto (resuelto, ultimo_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================================
-- Atiendex (producto para negocios con turnos) — 2026-12
-- tenants.producto: qué contrató el cliente (crm, bot, pack o atiendex). Define qué ve en la app.
-- tenants.plan suma los planes de Atiendex (atx_solo, atx_equipo, atx_centro).
-- planes.producto / profesionales_incluidos / precio_profesional_extra / prueba_dias.
-- Para volver atrás: ALTER TABLE tenants DROP COLUMN producto;
--   ALTER TABLE planes DROP COLUMN producto, DROP COLUMN profesionales_incluidos, DROP COLUMN precio_profesional_extra, DROP COLUMN prueba_dias;
--   DELETE FROM planes WHERE plan LIKE 'atx\_%';  (y el ENUM de tenants.plan vuelve a la lista anterior)
-- ============================================
SET @tipo := (SELECT COLUMN_TYPE FROM information_schema.COLUMNS
               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenants' AND COLUMN_NAME = 'plan');
SET @sql := IF(@tipo NOT LIKE '%atx_centro%',
  "ALTER TABLE tenants MODIFY COLUMN plan ENUM('esencial','pro','arm','bot','crm','pack','atx_solo','atx_equipo','atx_centro') NOT NULL DEFAULT 'esencial'",
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenants' AND COLUMN_NAME = 'producto');
SET @sql := IF(@c = 0,
  "ALTER TABLE tenants ADD COLUMN producto ENUM('crm','bot','pack','atiendex') NOT NULL DEFAULT 'crm' AFTER plan",
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
-- La primera vez: el producto sale del plan que ya tenían (bot y pack; el resto, CRM)
SET @sql := IF(@c = 0, "UPDATE tenants SET producto = IF(plan IN ('bot','pack'), plan, 'crm')", 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planes' AND COLUMN_NAME = 'profesionales_incluidos');
SET @sql := IF(@c = 0,
  "ALTER TABLE planes ADD COLUMN producto VARCHAR(20) NOT NULL DEFAULT 'crm' AFTER nombre, ADD COLUMN profesionales_incluidos INT NULL, ADD COLUMN precio_profesional_extra DECIMAL(14,2) NOT NULL DEFAULT 0, ADD COLUMN prueba_dias INT NOT NULL DEFAULT 0",
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
UPDATE planes SET producto = 'bot' WHERE plan = 'bot' AND producto = 'crm';
UPDATE planes SET producto = 'pack' WHERE plan = 'pack' AND producto = 'crm';
-- Planes de Atiendex: precio 0 hasta que Sando Call los defina en el panel (Planes)
INSERT IGNORE INTO planes (plan, nombre, producto, precio_mensual, ia_respuestas_mes, usuarios_incluidos, precio_usuario_extra, profesionales_incluidos, precio_profesional_extra, prueba_dias) VALUES
  ('atx_solo', 'Atiendex Solo', 'atiendex', 0, 300, 2, 0, 1, 0, 14),
  ('atx_equipo', 'Atiendex Equipo', 'atiendex', 0, 800, 5, 0, 5, 0, 14),
  ('atx_centro', 'Atiendex Centro', 'atiendex', 0, 2000, 15, 0, 15, 0, 14);

-- Abono POR USUARIO (CRM de Sando Call): precio_mensual = precio por usuario activo por mes; desde
-- usuarios_volumen_desde usuarios activos, todos pasan a precio_usuario_volumen. Editable en Superadmin -> IA -> Planes.
-- La primera vez el plan "crm" pasa a $30.000 por usuario ($25.000 desde 10 usuarios); el setup no cambia.
-- Para volver atras: ALTER TABLE planes DROP COLUMN por_usuario, DROP COLUMN precio_usuario_volumen, DROP COLUMN usuarios_volumen_desde;
--   UPDATE planes SET precio_mensual = 160000, usuarios_incluidos = 5, precio_usuario_extra = 20000 WHERE plan = 'crm';
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planes' AND COLUMN_NAME = 'por_usuario');
SET @sql := IF(@c = 0,
  "ALTER TABLE planes ADD COLUMN por_usuario TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN precio_usuario_volumen DECIMAL(14,2) NULL, ADD COLUMN usuarios_volumen_desde INT NULL",
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
SET @sql := IF(@c = 0,
  "UPDATE planes SET por_usuario = 1, precio_mensual = 30000, precio_usuario_volumen = 25000, usuarios_volumen_desde = 10, usuarios_incluidos = NULL, precio_usuario_extra = 0 WHERE plan = 'crm'",
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ============================================
-- Llamador IA: minutos y gasto por cuenta y por mes (para el tope de gasto y el costo real por minuto).
-- La configuración por cuenta (proveedor, número saliente, voces, tope, modo prueba) va en tenants.config.llamador.
-- Para volver atrás: DROP TABLE llamador_consumo;
-- ============================================
CREATE TABLE IF NOT EXISTS llamador_consumo (
  tenant_id INT NOT NULL,
  mes CHAR(7) NOT NULL,                  -- 'YYYY-MM' (hora de Argentina)
  llamadas INT NOT NULL DEFAULT 0,
  atendidas INT NOT NULL DEFAULT 0,
  segundos INT NOT NULL DEFAULT 0,
  costo_usd DECIMAL(12,4) NOT NULL DEFAULT 0,
  costo_real_usd DECIMAL(12,4) NOT NULL DEFAULT 0,   -- parte informada por el proveedor
  segundos_costo_real INT NOT NULL DEFAULT 0,        -- segundos de las llamadas con costo informado
  corte_at DATETIME NULL,                            -- cuándo se cortó por llegar al tope
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, mes)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================================
-- Pase de equipos de los CRMs viejos (panel superadmin > Pase de equipos)
--   origenes_crm  conexión a cada CRM viejo, cifrada con TENANT_DB_KEY como la de los tenants.
--                 Se abre siempre en una transacción de solo lectura (services/pase/origen.js).
--   pases         cada equipo a pasar: de dónde, a dónde, de quién depende y con qué filtros.
-- Para volver atrás: DROP TABLE pases; DROP TABLE origenes_crm;
-- ============================================
CREATE TABLE IF NOT EXISTS origenes_crm (
  clave VARCHAR(40) NOT NULL PRIMARY KEY,
  db_url_cifrada TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS pases (
  id INT AUTO_INCREMENT PRIMARY KEY,
  origen VARCHAR(40) NOT NULL,
  cabeza_id INT NOT NULL,                -- quién encabeza el equipo en el CRM viejo
  nombre VARCHAR(200) NOT NULL,
  destino_slug VARCHAR(60) NOT NULL,
  depende_de JSON NOT NULL,              -- {tipo:'dueno'} | {tipo:'destino', id} | {tipo:'origen', origen, id}
  usuarios JSON NOT NULL,                -- ids del CRM viejo que pasan
  nombres JSON NULL,                     -- { "507": "Sebastián Bavoleo" }: nombre a mostrar (el usuario para entrar no cambia)
  opciones JSON NOT NULL,                -- { desde, estados, dudosas, inactivos, repetidos }
  nota VARCHAR(500) NULL,
  estado ENUM('borrador','corriendo','pasado','error','deshecho') NOT NULL DEFAULT 'borrador',
  progreso VARCHAR(200) NULL,
  latido DATETIME NULL,
  vista JSON NULL,
  vista_at DATETIME NULL,
  resultado JSON NULL,
  pasado_at DATETIME NULL,
  creado_por VARCHAR(120) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pases_destino (destino_slug, estado),
  INDEX idx_pases_origen (origen, cabeza_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
