-- ============================================
-- MIGRACIÓN 006 — Multi-rubro: campos personalizados y etiqueta del lead
--   leads.campos   JSON con los campos personalizados del rubro que no tienen
--                  columna propia ({"operacion": "Alquiler", "zona": "Palermo"})
--   leads.etiqueta caliente / tibio / frío (o las que defina el tenant)
-- Solo agrega lo que falta (idempotente). No toca datos existentes.
-- ============================================

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'campos');
SET @sql := IF(@existe = 0,
  'ALTER TABLE leads ADD COLUMN campos JSON NULL AFTER notas',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'etiqueta');
SET @sql := IF(@existe = 0,
  'ALTER TABLE leads ADD COLUMN etiqueta VARCHAR(40) NULL AFTER estado, ADD INDEX idx_leads_etiqueta (etiqueta)',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
