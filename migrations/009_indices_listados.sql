-- ============================================
-- MIGRACIÓN 009 — Índices para listados con miles de leads
-- Búsqueda por teléfono, filtros por fecha de cambio de etapa, listado por
-- vendedor/etapa ordenado por fecha y el contador de notas sin leer.
-- Solo agrega índices (no cambia datos). Idempotente.
-- ============================================

SET @existe := (SELECT COUNT(*) FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND INDEX_NAME = 'idx_leads_telefono');
SET @sql := IF(@existe = 0, 'ALTER TABLE leads ADD INDEX idx_leads_telefono (telefono)', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @existe := (SELECT COUNT(*) FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND INDEX_NAME = 'idx_leads_status_change');
SET @sql := IF(@existe = 0, 'ALTER TABLE leads ADD INDEX idx_leads_status_change (last_status_change)', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @existe := (SELECT COUNT(*) FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND INDEX_NAME = 'idx_leads_assigned_created');
SET @sql := IF(@existe = 0, 'ALTER TABLE leads ADD INDEX idx_leads_assigned_created (assigned_to, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @existe := (SELECT COUNT(*) FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND INDEX_NAME = 'idx_leads_estado_created');
SET @sql := IF(@existe = 0, 'ALTER TABLE leads ADD INDEX idx_leads_estado_created (estado, created_at)', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @existe := (SELECT COUNT(*) FROM information_schema.STATISTICS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notas_internas' AND INDEX_NAME = 'idx_notas_lead_user_ts');
SET @sql := IF(@existe = 0, 'ALTER TABLE notas_internas ADD INDEX idx_notas_lead_user_ts (lead_id, user_id, timestamp)', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
