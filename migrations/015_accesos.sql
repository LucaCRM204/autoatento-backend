-- ============================================
-- MIGRACIÓN 015 — Accesos de los usuarios y link para vincular WhatsApp
--   users.telefono             WhatsApp del usuario (para mandarle el link de contraseña desde
--                              el número de PymeAtenta y para "olvidé mi contraseña")
--   users.bloqueado            1 = no puede entrar (distinto de "dar de baja": no libera la licencia
--                              ni toca sus leads); se desbloquea desde el CRM o el panel
--   users.debe_cambiar_clave   1 = en el próximo ingreso tiene que elegir una contraseña nueva
--   users.sesiones_desde       las sesiones (tokens) emitidas antes de esta fecha no valen:
--                              "cerrar todas sus sesiones", bloqueo y cambio de contraseña
--   wa_vinculos                links de un solo uso (vencen en 1 h) para que el cliente escanee
--                              el QR de su WhatsApp sin entrar al panel. Solo se guarda el hash.
-- Solo agrega columnas y una tabla. Idempotente (information_schema + PREPARE).
-- Para volver atrás:
--   ALTER TABLE users DROP COLUMN telefono, DROP COLUMN bloqueado, DROP COLUMN debe_cambiar_clave, DROP COLUMN sesiones_desde;
--   DROP TABLE wa_vinculos;
--   DELETE FROM schema_migrations WHERE version = '015_accesos';
-- ============================================

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'bloqueado');
SET @sql := IF(@existe = 0,
  'ALTER TABLE users ADD COLUMN telefono VARCHAR(30) NULL, ADD COLUMN bloqueado TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN debe_cambiar_clave TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN sesiones_desde DATETIME NULL',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS wa_vinculos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  token_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  creado_por VARCHAR(160) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_wa_vinculos_hash (token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
