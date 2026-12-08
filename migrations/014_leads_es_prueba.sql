-- ============================================
-- MIGRACIÓN 014 — Leads de prueba
--   leads.es_prueba  1 = lo creó una prueba (teléfono con el prefijo de simulación
--                    549110000…, el mismo que acepta /simular del bot). Todo el
--                    sistema lo ignora: el Agente IA no propone ni ejecuta nada,
--                    el bot no crea tareas ni avisos, cobranzas no manda WhatsApp
--                    y no hay alertas ni notificaciones. Se borran al terminar la
--                    prueba (Panel → Bot de WhatsApp → Borrar pruebas).
-- Agrega una columna con índice y marca los leads de prueba que ya existen (por el
-- prefijo del teléfono o el nombre "[Prueba] …"). No toca otras columnas de leads.
-- Idempotente; patrón compatible MySQL 8 / MariaDB (information_schema + PREPARE).
-- Además: los leads que entraron por WhatsApp desde Google Ads quedaban con canal de
-- entrada "otro" (lead_origen.canal); pasan a "google_ads" (se ve "Google Ads" en la ficha).
-- Para volver atrás: ALTER TABLE leads DROP INDEX idx_leads_es_prueba, DROP COLUMN es_prueba;
--                    UPDATE lead_origen SET canal = 'otro' WHERE canal = 'google_ads';
--                    DELETE FROM schema_migrations WHERE version = '014_leads_es_prueba';
-- ============================================

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'es_prueba');
SET @sql := IF(@existe = 0,
  'ALTER TABLE leads ADD COLUMN es_prueba TINYINT(1) NOT NULL DEFAULT 0, ADD INDEX idx_leads_es_prueba (es_prueba)',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

UPDATE leads SET es_prueba = 1
 WHERE es_prueba = 0
   AND (REGEXP_REPLACE(COALESCE(telefono, ''), '[^0-9]', '') LIKE '549110000%' OR nombre LIKE '[Prueba] %');

UPDATE lead_origen SET canal = 'google_ads'
 WHERE canal = 'otro' AND titulo = 'Google Ads' AND LOWER(COALESCE(utm_source, '')) = 'google' AND LOWER(COALESCE(utm_medium, '')) = 'cpc';
