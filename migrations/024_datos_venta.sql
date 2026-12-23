-- ============================================
-- MIGRACIÓN 024 — Datos de la venta en el lead
-- vendido_at: cuándo se vendió. vendido_por: nombre de quien vendió (se conserva aunque el lead quede a cargo de otro).
-- Solo agrega dos columnas; no cambia datos. Idempotente.
-- Para volver atrás:
--   ALTER TABLE leads DROP COLUMN vendido_at, DROP COLUMN vendido_por;
--   DELETE FROM schema_migrations WHERE version = '024_datos_venta';
-- ============================================
SET @hay = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'vendido_at');
SET @sql = IF(@hay > 0, 'DO 0', 'ALTER TABLE leads ADD COLUMN vendido_at DATETIME NULL, ADD COLUMN vendido_por VARCHAR(120) NULL');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;
