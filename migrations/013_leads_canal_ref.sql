-- ============================================
-- MIGRACIÓN 013 — Canal de marketing de cada lead
--   leads.canal_ref  por qué canal llegó: google-ads, meta-ads, meta, google-organico,
--                    referido, directo, whatsapp-directo o el utm_source (instagram,
--                    email, ...). Lo manda la página (formulario o "(ref: canal)" al
--                    final del mensaje de WhatsApp) o se deduce de UTM / gclid / fbclid
--                    / anuncio de Meta. Es distinto de lead_origen.canal (por dónde
--                    entró: formulario web, WhatsApp, formulario de Meta...).
-- Agrega una columna con índice y la completa en los leads que ya tienen datos
-- claros en lead_origen (no toca ninguna otra columna). Idempotente; patrón
-- compatible MySQL 8 / MariaDB (chequeo en information_schema + PREPARE).
-- Para volver atrás: ALTER TABLE leads DROP INDEX idx_leads_canal_ref, DROP COLUMN canal_ref;
--                    DELETE FROM schema_migrations WHERE version = '013_leads_canal_ref';
-- ============================================

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'canal_ref');
SET @sql := IF(@existe = 0,
  'ALTER TABLE leads ADD COLUMN canal_ref VARCHAR(40) NULL AFTER fuente, ADD INDEX idx_leads_canal_ref (canal_ref)',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Leads que ya existían: mismas reglas que la página (services/origen.js → canalDeVisita)
UPDATE leads l JOIN lead_origen o ON o.lead_id = l.id
   SET l.canal_ref = CASE
     WHEN o.gclid IS NOT NULL OR (LOWER(o.utm_source) = 'google' AND LOWER(COALESCE(o.utm_medium, '')) REGEXP 'cpc|ppc|paid|ads') THEN 'google-ads'
     WHEN o.canal IN ('anuncio_whatsapp', 'formulario_meta') OR o.fbclid IS NOT NULL THEN 'meta-ads'
     WHEN LOWER(o.utm_source) REGEXP '^(facebook|instagram|meta|fb|ig)$' THEN
       IF(LOWER(COALESCE(o.utm_medium, '')) REGEXP 'cpc|paid|ads', 'meta-ads', 'meta')
     WHEN o.utm_source IS NOT NULL AND o.utm_source <> '' THEN LEFT(LOWER(REGEXP_REPLACE(o.utm_source, '[^A-Za-z0-9_-]', '')), 30)
     ELSE NULL
   END
 WHERE l.canal_ref IS NULL;
UPDATE leads SET canal_ref = NULL WHERE canal_ref = '';
