-- ============================================
-- MIGRACIÓN 021 — Tablas que leen o escriben los bots de WhatsApp de los CRMs que pasan,
-- con el mismo esquema que en origen (la 020 las creó con un esquema aproximado y vacías):
--   wa_ad_mapping      anuncio de Meta -> modelo (bots de Fiat y Peugeot)
--   vendedor_videos    videos por vendedor y modelo (GoldPlan)
--   integraciones_*    columnas que faltaban (GoldPlan; reemplazadas por entradas_leads, se copian igual)
-- Solo agrega columnas/tablas y afloja el NOT NULL de vendedor_videos.usuario_id; no borra ni cambia datos.
-- Para volver atrás:
--   DROP TABLE wa_ad_mapping;
--   ALTER TABLE vendedor_videos DROP INDEX uniq_vendedor_slot, DROP INDEX uniq_vendedor_modelo, DROP COLUMN vendedor_id, DROP COLUMN slot,
--     DROP COLUMN caption, DROP COLUMN bytes, DROP COLUMN duracion_seg, DROP COLUMN activo, DROP COLUMN creado_at, DROP COLUMN updated_at;
--   ALTER TABLE integraciones_fuentes DROP COLUMN api_key_prefix, DROP COLUMN destino_default_id, DROP COLUMN updated_at;
--   ALTER TABLE integraciones_destinos DROP COLUMN updated_at;
--   ALTER TABLE integraciones_envios DROP COLUMN destino_id, DROP COLUMN ref_externa, DROP COLUMN ref_ok, DROP COLUMN telefono,
--     DROP COLUMN nombre, DROP COLUMN estado, DROP COLUMN error, DROP COLUMN payload, DROP COLUMN updated_at;
--   DELETE FROM schema_migrations WHERE version = '021_tablas_bots_crms';
-- ============================================

SET @db = DATABASE();

CREATE TABLE IF NOT EXISTS wa_ad_mapping (
  id INT NOT NULL AUTO_INCREMENT,
  source_id VARCHAR(100) NOT NULL,
  modelo VARCHAR(30) NOT NULL,
  descripcion VARCHAR(255) DEFAULT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_wa_ad_source (source_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- vendedor_videos (GoldPlan)
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'vendedor_videos' AND column_name = 'vendedor_id');
SET @s = IF(@x = 0, 'ALTER TABLE `vendedor_videos` ADD COLUMN `vendedor_id` VARCHAR(50) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'vendedor_videos' AND column_name = 'slot');
SET @s = IF(@x = 0, 'ALTER TABLE `vendedor_videos` ADD COLUMN `slot` TINYINT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'vendedor_videos' AND column_name = 'caption');
SET @s = IF(@x = 0, 'ALTER TABLE `vendedor_videos` ADD COLUMN `caption` VARCHAR(255) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'vendedor_videos' AND column_name = 'bytes');
SET @s = IF(@x = 0, 'ALTER TABLE `vendedor_videos` ADD COLUMN `bytes` INT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'vendedor_videos' AND column_name = 'duracion_seg');
SET @s = IF(@x = 0, 'ALTER TABLE `vendedor_videos` ADD COLUMN `duracion_seg` INT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'vendedor_videos' AND column_name = 'activo');
SET @s = IF(@x = 0, 'ALTER TABLE `vendedor_videos` ADD COLUMN `activo` TINYINT(1) NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'vendedor_videos' AND column_name = 'creado_at');
SET @s = IF(@x = 0, 'ALTER TABLE `vendedor_videos` ADD COLUMN `creado_at` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'vendedor_videos' AND column_name = 'updated_at');
SET @s = IF(@x = 0, 'ALTER TABLE `vendedor_videos` ADD COLUMN `updated_at` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
ALTER TABLE vendedor_videos MODIFY usuario_id INT NULL;
SET @x = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = @db AND table_name = 'vendedor_videos' AND index_name = 'uniq_vendedor_slot');
SET @s = IF(@x = 0, 'ALTER TABLE vendedor_videos ADD UNIQUE KEY uniq_vendedor_slot (vendedor_id, slot), ADD UNIQUE KEY uniq_vendedor_modelo (vendedor_id, modelo), ADD KEY idx_lookup (vendedor_id, modelo, activo)', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;

-- integraciones_* (GoldPlan)
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_fuentes' AND column_name = 'api_key_prefix');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_fuentes` ADD COLUMN `api_key_prefix` VARCHAR(12) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_fuentes' AND column_name = 'destino_default_id');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_fuentes` ADD COLUMN `destino_default_id` INT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_fuentes' AND column_name = 'updated_at');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_fuentes` ADD COLUMN `updated_at` DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_destinos' AND column_name = 'updated_at');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_destinos` ADD COLUMN `updated_at` DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'destino_id');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `destino_id` INT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'ref_externa');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `ref_externa` VARCHAR(100) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'ref_ok');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `ref_ok` VARCHAR(100) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'telefono');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `telefono` VARCHAR(20) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'nombre');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `nombre` VARCHAR(150) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'estado');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `estado` VARCHAR(20) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'error');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `error` VARCHAR(255) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'payload');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `payload` JSON NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'integraciones_envios' AND column_name = 'updated_at');
SET @s = IF(@x = 0, 'ALTER TABLE `integraciones_envios` ADD COLUMN `updated_at` DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;


-- GoldPlan tiene nombres de lead de hasta 176 caracteres y modelos de hasta 111: se amplían (solo se agranda, no se pierde nada)
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'leads' AND column_name = 'nombre' AND character_maximum_length < 255);
SET @s = IF(@x = 1, 'ALTER TABLE `leads` MODIFY COLUMN `nombre` VARCHAR(255) NOT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'leads' AND column_name = 'modelo' AND character_maximum_length < 255);
SET @s = IF(@x = 1, 'ALTER TABLE `leads` MODIFY COLUMN `modelo` VARCHAR(255) NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;

-- GoldPlan tiene metas cargadas sin "creado por": la columna pasa a aceptar vacío (solo se relaja)
SET @x = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = @db AND table_name = 'metas' AND column_name = 'created_by' AND is_nullable = 'NO');
SET @s = IF(@x = 1, 'ALTER TABLE `metas` MODIFY COLUMN `created_by` INT NULL', 'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
