-- ============================================
-- MIGRACIÓN 008 — Lead "para atender" por una persona
--   leads.atender_humano  1 = el bot o la IA lo derivó a una persona (cupo de
--                         IA agotado, IA apagada o el bot pidió un humano)
--   leads.atender_motivo  por qué (texto corto para el CRM)
--   leads.atender_desde   cuándo se marcó
-- Se limpia cuando alguien lo marca como atendido o le cambia la etapa.
-- Solo agrega lo que falta (idempotente). No toca datos existentes.
-- ============================================

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'atender_humano');
SET @sql := IF(@existe = 0,
  'ALTER TABLE leads ADD COLUMN atender_humano TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN atender_motivo VARCHAR(200) NULL, ADD COLUMN atender_desde DATETIME NULL, ADD INDEX idx_leads_atender (atender_humano)',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
