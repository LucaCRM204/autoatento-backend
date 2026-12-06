-- ============================================
-- MIGRACIÓN 012 — Bot de WhatsApp de PymeAtenta (pymeatenta-bot)
--   wa_conversations.baja          1 = el cliente pidió que no le escriban más (el bot no le responde)
--   wa_conversations.baja_at       cuándo lo pidió
--   wa_conversations.pausa_motivo  por qué el bot está callado en ese chat (vendedor, derivado)
--   wa_messages.wa_id              id del mensaje en WhatsApp (para no guardar dos veces el mismo)
--   wa_media                       copia de las fotos, audios y documentos del chat (se ven en el CRM con link)
-- Solo agrega columnas y una tabla nueva (no toca datos). Idempotente; patrón
-- compatible MySQL 8 / MariaDB (chequeo en information_schema + PREPARE).
-- Para volver atrás: DROP TABLE wa_media; y sacar las 4 columnas.
-- ============================================

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wa_conversations' AND COLUMN_NAME = 'baja');
SET @sql := IF(@existe = 0,
  'ALTER TABLE wa_conversations ADD COLUMN baja TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN baja_at DATETIME NULL, ADD COLUMN pausa_motivo VARCHAR(40) NULL',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wa_messages' AND COLUMN_NAME = 'wa_id');
SET @sql := IF(@existe = 0,
  'ALTER TABLE wa_messages ADD COLUMN wa_id VARCHAR(80) NULL, ADD INDEX idx_wa_msg_waid (wa_id)',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS wa_media (
  id INT AUTO_INCREMENT PRIMARY KEY,
  token CHAR(40) NOT NULL,
  phone VARCHAR(30) NULL,
  tipo VARCHAR(20) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  nombre VARCHAR(200) NULL,
  bytes INT NOT NULL,
  datos MEDIUMBLOB NOT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_wa_media_token (token),
  INDEX idx_wa_media_phone (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
