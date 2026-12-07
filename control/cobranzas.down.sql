-- Revierte control/cobranzas.sql. Borra los datos de cobranzas: hacer un backup antes.
-- Uso: npm run cobranzas:down -- --confirmo
DROP TABLE IF EXISTS ajustes_ipc;
DROP TABLE IF EXISTS precios_cliente_historial;
DROP TABLE IF EXISTS facturas;
DROP TABLE IF EXISTS comprobantes_transferencia;
DROP TABLE IF EXISTS mp_eventos;
DROP TABLE IF EXISTS pagos;
DROP TABLE IF EXISTS cobros;
DROP TABLE IF EXISTS facturacion_clientes;
DROP TABLE IF EXISTS bloques_conversaciones;
DROP TABLE IF EXISTS conversaciones_mes;
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'planes' AND COLUMN_NAME = 'conversaciones_mes');
SET @sql := IF(@c = 1, 'ALTER TABLE planes DROP COLUMN conversaciones_mes', 'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
