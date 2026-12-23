-- ============================================
-- MIGRACIÓN 020 — Lo que usan hoy los CRMs que pasan a Alluma CRM y la plataforma no tenía
--   users.pausado_reparto     "Pausar leads" de un vendedor: no recibe nada del reparto automático
--                             (en Pergamino/GoldPlan era users.recibe_leads = 0).
--   vendedor_marcas           marcas por vendedor (GoldPlan): con fila, el vendedor solo recibe
--                             leads de esas marcas; sin fila, recibe todas.
--   entradas_leads            entradas de leads configurables (webhooks de Sheets, Zapier, bots,
--                             landing): clave propia, fuente, marca y a quién va (vendedor, equipo,
--                             lista con pesos o reparto general), con log en entradas_leads_log.
--   leads.campana / leads.observaciones / leads.wa_unread, presupuestos.marcaVehiculo,
--   distribucion_equipos.updated_at, wa_instances.video_208_path / video_2008_path:
--                             columnas de los CRMs viejos, para migrar sin perder datos.
--   vendedor_videos, integraciones_fuentes / _destinos / _envios: tablas de GoldPlan (mismo
--                             esquema) para que la copia sea 1:1.
-- Solo agrega; no borra ni cambia datos. Idempotente.
-- Para volver atrás:
--   ALTER TABLE users DROP COLUMN pausado_reparto;
--   ALTER TABLE leads DROP COLUMN campana, DROP COLUMN observaciones, DROP COLUMN wa_unread;
--   ALTER TABLE presupuestos DROP COLUMN marcaVehiculo;
--   ALTER TABLE distribucion_equipos DROP COLUMN updated_at;
--   ALTER TABLE wa_instances DROP COLUMN video_208_path, DROP COLUMN video_2008_path;
--   DROP TABLE vendedor_marcas, vendedor_videos, entradas_leads_log, entradas_leads,
--              integraciones_envios, integraciones_destinos, integraciones_fuentes;
--   DELETE FROM schema_migrations WHERE version = '020_reparto_crms';
-- ============================================

SET @db = DATABASE();

-- users.pausado_reparto
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'users' AND column_name = 'pausado_reparto');
SET @s = IF(@x = 0, 'ALTER TABLE users ADD COLUMN pausado_reparto TINYINT(1) NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;

-- leads.campana / observaciones / wa_unread
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'leads' AND column_name = 'campana');
SET @s = IF(@x = 0, 'ALTER TABLE leads ADD COLUMN campana VARCHAR(100) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'leads' AND column_name = 'observaciones');
SET @s = IF(@x = 0, 'ALTER TABLE leads ADD COLUMN observaciones TEXT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'leads' AND column_name = 'wa_unread');
SET @s = IF(@x = 0, 'ALTER TABLE leads ADD COLUMN wa_unread INT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;

-- presupuestos.marcaVehiculo
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'presupuestos' AND column_name = 'marcaVehiculo');
SET @s = IF(@x = 0, 'ALTER TABLE presupuestos ADD COLUMN marcaVehiculo VARCHAR(30) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;

-- distribucion_equipos.updated_at
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'distribucion_equipos' AND column_name = 'updated_at');
SET @s = IF(@x = 0, 'ALTER TABLE distribucion_equipos ADD COLUMN updated_at TIMESTAMP NULL DEFAULT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;

-- wa_instances.video_208_path / video_2008_path (bot de Peugeot)
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'wa_instances' AND column_name = 'video_208_path');
SET @s = IF(@x = 0, 'ALTER TABLE wa_instances ADD COLUMN video_208_path VARCHAR(255) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'wa_instances' AND column_name = 'video_2008_path');
SET @s = IF(@x = 0, 'ALTER TABLE wa_instances ADD COLUMN video_2008_path VARCHAR(255) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;

CREATE TABLE IF NOT EXISTS vendedor_marcas (
  usuario_id INT NOT NULL PRIMARY KEY,
  marcas JSON NOT NULL,
  updated_by INT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS vendedor_videos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  usuario_id INT NOT NULL,
  modelo VARCHAR(100) NULL,
  url VARCHAR(500) NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_vv_usuario (usuario_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Entradas de leads configurables
CREATE TABLE IF NOT EXISTS entradas_leads (
  id INT AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(60) NOT NULL,
  nombre VARCHAR(100) NOT NULL,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  clave_hash CHAR(64) NULL COMMENT 'sha256 de la clave; NULL = sin clave (landing pública)',
  clave_pista VARCHAR(8) NULL COMMENT 'últimos caracteres, para reconocerla',
  fuente VARCHAR(60) NOT NULL,
  marca VARCHAR(30) NULL COMMENT 'marca fija; NULL = la del pedido o la detectada por el modelo',
  forma_pago VARCHAR(60) NULL,
  destino_tipo ENUM('reparto','usuario','equipo','lista') NOT NULL DEFAULT 'reparto',
  destino_usuario_id INT NULL COMMENT 'usuario fijo, o líder del equipo',
  destino_lista JSON NULL COMMENT '[{"user_id":1,"peso":800}, ...]',
  respaldo_usuario_id INT NULL COMMENT 'si nadie del destino puede recibir (pausados, marcas)',
  permite_asignado TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'acepta assigned_to / equipoId en el pedido (bots)',
  dedupe_dias INT NOT NULL DEFAULT 0 COMMENT '0 = no deduplica; N = mismo teléfono en N días no se repite',
  notas_extra JSON NULL COMMENT 'campos del pedido que se agregan a las observaciones',
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_entradas_slug (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS entradas_leads_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  entrada_id INT NOT NULL,
  lead_id INT NULL,
  miembro_id INT NULL COMMENT 'en listas con pesos: el miembro elegido (vendedor o líder de equipo)',
  resultado VARCHAR(20) NOT NULL COMMENT 'creado | duplicado | actualizado | error',
  detalle VARCHAR(255) NULL,
  ip VARCHAR(45) NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_el_entrada (entrada_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Integraciones de GoldPlan (mismo esquema, para copiar 1:1; hoy vacías)
CREATE TABLE IF NOT EXISTS integraciones_fuentes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(60) NOT NULL,
  nombre VARCHAR(100) NOT NULL,
  api_key_hash CHAR(64) NULL,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  dedupe_dias INT NOT NULL DEFAULT 30,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_if_slug (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS integraciones_destinos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  fuente_id INT NOT NULL,
  codigo VARCHAR(60) NOT NULL,
  nombre VARCHAR(100) NULL,
  equipo_id INT NULL,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS integraciones_envios (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  fuente_id INT NULL,
  ref_id VARCHAR(100) NULL,
  lead_id INT NULL,
  resultado VARCHAR(30) NULL,
  detalle TEXT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
